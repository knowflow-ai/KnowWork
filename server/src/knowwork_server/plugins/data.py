"""插件数据：插件留下来的数据（插件代码里的 ctx.pluginData）存在业务服务，按「空间 + 人 + 插件 + 键」分开。

为什么不放宿主里（官方插件存储）：云端对话跑在共享宿主（多人共用），本机对话跑在他电脑上的本机宿主，两边各存一份的话，
同一个插件在网页上和桌面端看到的数据不一样（方案 tech-design-user-plugins §5.4、§5.5）。存在这里两边就是同一份。

桌面端本机宿主带按人签的插件数据令牌来存取（受众 plugin-data，带归属，经令牌交换换来）。存的、读的都是令牌归属那个人的；
插件名由宿主从调用方插件的配置条目认出来，插件不自报。
插件要对这个人生效（云端或本机任一种对话），不生效的（删了、关了、被禁用）读写都拒绝。

上限：单个值（JSON 序列化后）256KB，键 1～200 个字符，每人每个插件 1 万条、合计 50MB；超了说明原因，插件把原因交给用户。
"""

import json
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import and_, delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..db.base import in_workspace
from ..kernel.tokens import TokenError, TokenSigner
from ..tools.service import ToolAccessError
from .models import TARGETS, PluginDatum
from .records import Records
from .records_api import add_record_routes
from .refusals import DataRefused

PLUGIN_DATA_AUDIENCE = "plugin-data"
_PLUGIN = re.compile(r"^(?:@[a-z0-9][a-z0-9._-]{0,48}/)?[a-z0-9][a-z0-9._-]{0,63}$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")

# (空间, 人) → 此刻对他生效的上传插件的包名（云端、本机任一种对话）
Effective = Callable[[str, str], Awaitable[frozenset[str]]]


@dataclass(frozen=True)
class Limits:
    value_bytes: int = 256 * 1024
    keys: int = 10_000
    total_bytes: int = 50 * 1024 * 1024
    page: int = 200  # 按前缀列一次最多给几条


def _size(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _human(size: int) -> str:
    return f"{size // (1024 * 1024)}MB" if size >= 1024 * 1024 else f"{size // 1024}KB"


def _escape_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def effective_names(uploads: Any) -> Effective:
    """按上传插件服务算：云端、本机任一种对话里对这个人生效的上传插件的包名。"""

    async def names(workspace_id: str, user_id: str) -> frozenset[str]:
        found: set[str] = set()
        for target in TARGETS:
            found.update(item.name for item in await uploads.effective(workspace_id, user_id, target))
        return frozenset(found)

    return names


class PluginData:
    def __init__(self, sessionmaker: async_sessionmaker, effective: Effective, *, limits: Limits | None = None) -> None:
        """sessionmaker 用按空间的那个（行级安全，表不对应用账号开放跨空间读写）。"""
        self._sessions = sessionmaker
        self._effective = effective
        self._limits = limits or Limits()

    async def _require(self, workspace_id: str, user_id: str, plugin: str) -> None:
        if plugin not in await self._effective(workspace_id, user_id):
            raise DataRefused(403, f"插件 {plugin} 对这个人不生效，不能读写它的数据")

    @staticmethod
    def _where(workspace_id: str, user_id: str, plugin: str) -> Any:
        return and_(PluginDatum.workspace_id == workspace_id, PluginDatum.user_id == user_id,
                    PluginDatum.plugin == plugin)

    async def get(self, workspace_id: str, user_id: str, plugin: str, key: str) -> tuple[bool, Any]:
        await self._require(workspace_id, user_id, plugin)
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                row = await session.get(PluginDatum, (workspace_id, user_id, plugin, key))
        return (row is not None, row.value if row is not None else None)

    async def set(self, workspace_id: str, user_id: str, plugin: str, key: str, value: Any) -> None:
        await self._require(workspace_id, user_id, plugin)
        size, limits = _size(value), self._limits
        if size > limits.value_bytes:
            raise DataRefused(413, f"单个值不能超过 {_human(limits.value_bytes)}（这个有 {_human(size)}）")
        where = self._where(workspace_id, user_id, plugin)
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                count, total = (await session.execute(
                    select(func.count(), func.coalesce(func.sum(PluginDatum.size), 0))
                    .where(where, PluginDatum.key != key))).one()
                exists = await session.get(PluginDatum, (workspace_id, user_id, plugin, key)) is not None
                if not exists and count + 1 > limits.keys:
                    raise DataRefused(413, f"这个插件最多存 {limits.keys} 条数据，删掉一些再存")
                if total + size > limits.total_bytes:
                    raise DataRefused(413, f"这个插件的数据合计不能超过 {_human(limits.total_bytes)}，删掉一些再存")
                await session.execute(
                    insert(PluginDatum)
                    .values(workspace_id=workspace_id, user_id=user_id, plugin=plugin, key=key, value=value, size=size)
                    .on_conflict_do_update(index_elements=["workspace_id", "user_id", "plugin", "key"],
                                           set_={"value": value, "size": size, "updated_at": func.now()}))

    async def delete(self, workspace_id: str, user_id: str, plugin: str, key: str) -> bool:
        await self._require(workspace_id, user_id, plugin)
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                result = await session.execute(
                    delete(PluginDatum).where(self._where(workspace_id, user_id, plugin), PluginDatum.key == key))
        return bool(result.rowcount)

    async def list(self, workspace_id: str, user_id: str, plugin: str, prefix: str,
                   after: str | None) -> tuple[list[dict[str, Any]], str | None]:
        """按键排序，键以 prefix 开头；after 给上一页的 next 接着往下。返回（这一页，下一页从哪接；没有了是 None）。"""
        await self._require(workspace_id, user_id, plugin)
        page = self._limits.page
        query = select(PluginDatum.key, PluginDatum.value).where(self._where(workspace_id, user_id, plugin))
        if prefix:
            query = query.where(PluginDatum.key.like(_escape_like(prefix) + "%", escape="\\"))
        if after:
            query = query.where(PluginDatum.key > after)
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = (await session.execute(query.order_by(PluginDatum.key).limit(page + 1))).all()
        entries = [{"key": key, "value": value} for key, value in rows[:page]]
        return entries, (entries[-1]["key"] if len(rows) > page else None)


_KEY = Field(min_length=1, max_length=200)


class _Target(BaseModel):
    plugin: str = Field(min_length=1, max_length=128)


class _Keyed(_Target):
    key: str = _KEY


class _Set(_Keyed):
    value: Any


class _List(_Target):
    prefix: str = Field(default="", max_length=200)
    after: str | None = Field(default=None, max_length=200)


INTERNAL_PREFIX = "/internal/extensions/plugin-data"
# 桌面端的本机宿主在用户电脑上，到不了内部端口，经公开入口回调（同工具、技能，登记了原生应用才挂）
PUBLIC_PREFIX = "/api/extensions/plugin-data"


def build_plugin_data_router(service: PluginData, signer: TokenSigner, *, path_prefix: str = INTERNAL_PREFIX,
                             tool_tokens: Callable[[str], Any] | None = None,
                             records: Records | None = None) -> APIRouter:
    """默认挂在内部端口（只给宿主回调，网关不转发）；本机宿主用的挂在公开入口，同一套接口与令牌。
    tool_tokens 只在内部端口给：共享宿主里一个插件很多人用，存取时带这次调用所在会话的工具令牌（宿主按调用者取），
    按令牌里的空间和人存（同插件数据令牌的归属）。records 给了就一起挂数据表的入口（records_api.py）。"""
    router = APIRouter(prefix=path_prefix, tags=["插件"])

    def owner(authorization: Annotated[str, Header()] = "") -> tuple[str, str]:
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise HTTPException(status_code=401, detail="插件数据令牌无效")
        try:
            claims = signer.verify(token, audience=PLUGIN_DATA_AUDIENCE)
        except TokenError:
            claims = None
        if claims is not None and claims.owner is not None:
            return claims.owner.workspace_id, claims.owner.user_id
        if claims is None and tool_tokens is not None:
            try:
                session = tool_tokens(token)
            except (ToolAccessError, TokenError, ValueError):
                session = None
            if session is not None:
                return session.workspace_id, session.user_id
        raise HTTPException(status_code=401, detail="插件数据令牌无效")

    def check(body: _Target, key: str | None = None) -> None:
        if not _PLUGIN.fullmatch(body.plugin):
            raise HTTPException(status_code=422, detail="插件名不合法")
        if key is not None and _CONTROL.search(key):
            raise HTTPException(status_code=422, detail="键里不能有控制字符")

    async def run(call: Awaitable[Any]) -> Any:
        try:
            return await call
        except DataRefused as error:
            raise HTTPException(status_code=error.status, detail=str(error)) from error

    Owner = Annotated[tuple[str, str], Depends(owner)]

    @router.post("/get")
    async def get_value(body: _Keyed, who: Owner) -> dict[str, Any]:
        """取插件数据里的一个值"""
        check(body, body.key)
        found, value = await run(service.get(*who, body.plugin, body.key))
        return {"found": found, "value": value}

    @router.post("/set")
    async def set_value(body: _Set, who: Owner) -> dict[str, bool]:
        """存插件数据里的一个值（整体覆盖）"""
        check(body, body.key)
        await run(service.set(*who, body.plugin, body.key, body.value))
        return {"saved": True}

    @router.post("/delete")
    async def delete_value(body: _Keyed, who: Owner) -> dict[str, bool]:
        """删插件数据里的一个值"""
        check(body, body.key)
        return {"deleted": await run(service.delete(*who, body.plugin, body.key))}

    @router.post("/list")
    async def list_values(body: _List, who: Owner) -> dict[str, Any]:
        """按前缀列插件数据"""
        check(body)
        entries, after = await run(service.list(*who, body.plugin, body.prefix, body.after))
        return {"entries": entries, "next": after}

    if records is not None:
        add_record_routes(router, records, Owner, check, run)
    return router
