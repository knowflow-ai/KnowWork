"""定时任务的接口（service.py）：使用端「定时任务」页列出本人的任务，立即运行、暂停、恢复、删除。只给本人、要是空间成员。"""

from collections.abc import Awaitable, Callable
from dataclasses import asdict
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Response

from ..auth.principal import Principal
from .service import Busy, Forbidden, NotFound, Schedules, Unavailable

IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]
# 官方任务编号是 schedule-<uuid>
TaskId = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.:\-]{1,128}$")]

BUSY = {
    "schedule_execution_pending": "这个任务正在执行，等它跑完再操作",
    "schedule_conflict": "任务刚被改过，请刷新再试",
}


async def _call(awaitable):
    try:
        return await awaitable
    except Forbidden as error:
        raise HTTPException(status_code=403, detail="你不是这个空间的成员") from error
    except NotFound as error:
        raise HTTPException(status_code=404, detail="没有这个定时任务，可能已经删掉了") from error
    except Busy as error:
        raise HTTPException(status_code=409, detail=BUSY.get(error.code, "这个任务现在不能操作")) from error
    except Unavailable as error:
        raise HTTPException(status_code=503, detail="定时任务暂时取不到，请稍后再试") from error


def build_schedules_router(service: Schedules, current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/me/schedules", tags=["schedules"])
    Who = Annotated[Principal, Depends(current_principal)]

    @router.get("")
    async def mine(workspace_id: IdPath, who: Who) -> dict:
        """我的定时任务

        在对话里让智能体建的定时任务：名字、要做的事、时间规则（按种类带字段，见内核合同 ScheduleTask）、下次几点（UTC）、
        状态（active、paused、ended）、结果发到的对话（删了的 conversation_gone 为真）、最近一次投到对话的时刻、是不是正在执行。
        """
        return {"items": [asdict(item) for item in await _call(service.mine(who.user_id, workspace_id))]}

    @router.post("/{task_id}/run")
    async def run(workspace_id: IdPath, task_id: TaskId, who: Who) -> dict:
        """立即运行定时任务
        不等到点，现在就把要做的事发到它的对话里跑一次。正在执行、离上次太近时回 409。"""
        return asdict(await _call(service.run(who.user_id, workspace_id, task_id)))

    @router.post("/{task_id}/pause")
    async def pause(workspace_id: IdPath, task_id: TaskId, who: Who) -> dict:
        """暂停定时任务"""
        return asdict(await _call(service.set_active(who.user_id, workspace_id, task_id, False)))

    @router.post("/{task_id}/resume")
    async def resume(workspace_id: IdPath, task_id: TaskId, who: Who) -> dict:
        """恢复定时任务
        重复的任务从下一次到点接着跑。"""
        return asdict(await _call(service.set_active(who.user_id, workspace_id, task_id, True)))

    @router.delete("/{task_id}", status_code=204)
    async def delete(workspace_id: IdPath, task_id: TaskId, who: Who) -> Response:
        """删除定时任务
        任务和它的投递记录一起删；已经发到对话里的消息和对话本身留着。"""
        await _call(service.delete(who.user_id, workspace_id, task_id))
        return Response(status_code=204)

    return router
