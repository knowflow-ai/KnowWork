"""定时任务（使用端「定时任务」页，2026-12-11 起）：本人在对话里让智能体建的定时任务，看下次几点跑、上次投到了没有、
结果发到哪段对话，能立即运行一次、暂停、恢复、删除。新建、改规则在对话里让智能体做，页面上没有规则编辑器。

任务在宿主上（官方 dsh-schedule 加我们的多用户适配，runtime-host 的 multi-user/schedule.mjs），宿主以这个人为调用者调
官方服务（multi-user/schedule-admin.mjs），归属规则和模型调的一样：别人的照官方「找不到」。只给本人看、要是空间成员，
由这里判。官方的任务记录格式业务服务不解析（那是官方领域的私有格式、有版本兼容），一律经宿主取。

投递目标在 KnowWork 里只有「发起它的那段对话」（多用户适配拦住了新开对话）：这里补上对话标题；对话删了的标出来，
那样的任务到点也投不出去，页面上请人删掉。
"""

import logging
from dataclasses import dataclass
from typing import Protocol

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..conversations.models import Conversation
from ..db.base import in_workspace
from ..kernel.contract import AgentKernel, ImOwner, KernelError, ScheduleBusy, ScheduleNotFound, ScheduleTask

log = logging.getLogger(__name__)

WORKSPACE, USE = "workspace", "use"


class Access(Protocol):
    def check(self, user_id: str, workspace_id: str, resource: str, action: str) -> bool: ...


class Forbidden(Exception):
    pass


class NotFound(Exception):
    pass


class Busy(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class Unavailable(Exception):
    pass


@dataclass(frozen=True)
class ScheduleView:
    id: str
    title: str
    prompt: str
    kind: str
    status: str
    scheduled_at: str | None
    every_seconds: int | None
    time: str | None
    time_zone: str | None
    weekdays: tuple[int, ...]
    expression: str | None
    rrule: str | None
    conversation_id: str | None
    conversation_title: str | None  # 结果发到的那段对话的标题（没起标题是空串）
    conversation_gone: bool         # 那段对话删了：到点也投不出去
    last_delivered_at: str | None
    running: bool
    run_blocked_until: str | None


def _view(task: ScheduleTask, titles: dict[str, str]) -> ScheduleView:
    target = task.target_session_id
    return ScheduleView(id=task.id, title=task.title, prompt=task.prompt, kind=task.kind, status=task.status,
                        scheduled_at=task.scheduled_at, every_seconds=task.every_seconds, time=task.time,
                        time_zone=task.time_zone, weekdays=task.weekdays, expression=task.expression, rrule=task.rrule,
                        conversation_id=target, conversation_title=titles.get(target) if target else None,
                        conversation_gone=target is not None and target not in titles,
                        last_delivered_at=task.last_delivered_at, running=task.running,
                        run_blocked_until=task.run_blocked_until)


class Schedules:
    def __init__(self, sessionmaker: async_sessionmaker, access: Access, kernel: AgentKernel) -> None:
        self._sessions = sessionmaker
        self._access = access
        self._kernel = kernel

    def _owner(self, actor: str, workspace_id: str) -> ImOwner:
        if not self._access.check(actor, workspace_id, WORKSPACE, USE):
            raise Forbidden()
        return ImOwner(workspace_id=workspace_id, user_id=actor)

    async def _host(self, call):
        try:
            return await call
        except ScheduleNotFound as error:
            raise NotFound() from error
        except ScheduleBusy as error:
            raise Busy(error.code) from error
        except KernelError as error:
            log.warning("schedule host call failed: %s %s", error.code, error)
            raise Unavailable() from error
        except httpx.HTTPError as error:
            log.warning("schedule host unreachable: %s", type(error).__name__)
            raise Unavailable() from error

    async def _titles(self, workspace_id: str, actor: str, ids: set[str]) -> dict[str, str]:
        if not ids:
            return {}
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = await session.execute(select(Conversation.id, Conversation.title).where(
                    Conversation.id.in_(ids), Conversation.workspace_id == workspace_id,
                    Conversation.user_id == actor))
        return {row_id: title for row_id, title in rows.all()}

    async def mine(self, actor: str, workspace_id: str) -> tuple[ScheduleView, ...]:
        tasks = await self._host(self._kernel.schedules(self._owner(actor, workspace_id)))
        titles = await self._titles(workspace_id, actor, {t.target_session_id for t in tasks if t.target_session_id})
        return tuple(_view(task, titles) for task in tasks)

    async def _one(self, actor: str, workspace_id: str, task: ScheduleTask) -> ScheduleView:
        target = task.target_session_id
        titles = await self._titles(workspace_id, actor, {target} if target else set())
        return _view(task, titles)

    async def run(self, actor: str, workspace_id: str, task_id: str) -> ScheduleView:
        owner = self._owner(actor, workspace_id)
        return await self._one(actor, workspace_id, await self._host(self._kernel.schedule_run(owner, task_id)))

    async def set_active(self, actor: str, workspace_id: str, task_id: str, active: bool) -> ScheduleView:
        owner = self._owner(actor, workspace_id)
        task = await self._host(self._kernel.schedule_set_active(owner, task_id, active))
        return await self._one(actor, workspace_id, task)

    async def delete(self, actor: str, workspace_id: str, task_id: str) -> None:
        await self._host(self._kernel.schedule_delete(self._owner(actor, workspace_id), task_id))
