"""同一请求只准一个 API 投递。宿主调用期间不持锁，超时或进程退出后不擅自重发。"""

import hashlib
import json
from collections.abc import Awaitable, Callable

from sqlalchemy import delete, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..kernel.contract import HostDraining
from .models import Conversation, ConversationRequest


class RequestConflict(Exception):
    pass


class Requests:
    def __init__(self, sessions: async_sessionmaker):
        self._sessions = sessions

    async def run(
        self,
        conversation: Conversation,
        key: str | None,
        operation: str,
        payload: object,
        execute: Callable[[], Awaitable[dict]],
    ) -> dict:
        if key is None:
            return await execute()
        encoded = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        digest = hashlib.sha256(encoded.encode()).hexdigest()
        wid, cid = conversation.workspace_id, conversation.id
        claim = insert(ConversationRequest).values(
            workspace_id=wid, conversation_id=cid, request_key=key, operation=operation, digest=digest
        )
        async with self._sessions.begin() as db:
            won = await db.scalar(claim.on_conflict_do_nothing().returning(ConversationRequest.request_key))
            if won is None:
                row = await db.get(ConversationRequest, (wid, cid, key))
                if row is None or row.operation != operation or row.digest != digest:
                    raise RequestConflict("该请求号已用于其他操作或内容")
                if row.response is None:
                    raise RequestConflict("操作正在处理或结果尚未确认，请先查看会话记录，系统不会重复执行")
                return row.response

        # 占位无自动超时。调用可能已经引发工具副作用，超时不能推断宿主没收到。
        try:
            response = await execute()
        except HostDraining:
            # 只有本地明确未派发的维护拒绝可以撤销占位。网络超时和远端报错仍按结果未知处理。
            async with self._sessions.begin() as db:
                await db.execute(
                    delete(ConversationRequest).where(
                        ConversationRequest.workspace_id == wid,
                        ConversationRequest.conversation_id == cid,
                        ConversationRequest.request_key == key,
                        ConversationRequest.response.is_(None),
                    )
                )
            raise
        async with self._sessions.begin() as db:
            await db.execute(
                update(ConversationRequest)
                .where(
                    ConversationRequest.workspace_id == wid,
                    ConversationRequest.conversation_id == cid,
                    ConversationRequest.request_key == key,
                    ConversationRequest.digest == digest,
                    ConversationRequest.operation == operation,
                )
                .values(response=response)
            )
        return response
