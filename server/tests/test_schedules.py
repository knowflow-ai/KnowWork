"""使用端「定时任务」页（schedules/）：只列本人的（宿主按属主过滤），结果发到的对话写标题、删了的标出来；立即运行、暂停恢复、
删除交给宿主的官方服务，宿主的「找不到」「正在执行」翻成人话；不是空间成员的拒绝，宿主连不上回 503。"""

import uuid

import httpx
import pytest
from fastapi import FastAPI, Request

from knowwork_server.auth.principal import Principal
from knowwork_server.conversations.models import Conversation
from knowwork_server.kernel.contract import KernelError, ScheduleBusy, ScheduleNotFound, ScheduleTask
from knowwork_server.schedules import Schedules, build_schedules_router

pytestmark = pytest.mark.anyio

URL = "/api/workspaces/ws1/me/schedules"


class Access:
    def check(self, user_id, workspace_id, resource, action):
        return user_id in {"alice", "bob"} and workspace_id == "ws1"


class Kernel:
    def __init__(self, tasks):
        self.tasks = {task.id: task for task in tasks}
        self.calls = []
        self.error = None

    async def schedules(self, owner):
        self.calls.append(("list", owner.workspace_id, owner.user_id))
        if self.error:
            raise self.error
        return tuple(self.tasks.values()) if owner.user_id == "alice" else ()

    def _mine(self, owner, task_id):
        if owner.user_id != "alice" or task_id not in self.tasks:
            raise ScheduleNotFound("schedule_not_found", "任务不存在", 404)
        return self.tasks[task_id]

    async def schedule_run(self, owner, task_id):
        self.calls.append(("run", owner.user_id, task_id))
        if task_id == "busy":
            raise ScheduleBusy("schedule_execution_pending", "正在执行", 409)
        return self._mine(owner, task_id)

    async def schedule_set_active(self, owner, task_id, active):
        self.calls.append(("active", owner.user_id, task_id, active))
        task = self._mine(owner, task_id)
        return task.model_copy(update={"status": "active" if active else "paused"})

    async def schedule_delete(self, owner, task_id):
        self.calls.append(("delete", owner.user_id, task_id))
        self._mine(owner, task_id)


def task(task_id, session, **extra):
    return ScheduleTask(id=task_id, title="部门周报", prompt="把各组周报合成部门周报", kind="rrule", status="active",
                        scheduled_at="2026-12-14T01:00:00.000Z",
                        rrule="DTSTART;TZID=Asia/Shanghai:20261214T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO",
                        target_session_id=session, **extra)


@pytest.fixture
async def world(sessionmaker):
    live = f"c_{uuid.uuid4().hex}"
    async with sessionmaker() as session, session.begin():
        session.add(Conversation(id=live, workspace_id="ws1", user_id="alice", title="部门周报"))
    kernel = Kernel([task("t1", live, last_delivered_at="2026-12-07T01:00:05.000Z"), task("t2", "c_gone"),
                     task("busy", live)])

    async def principal(request: Request) -> Principal:
        return Principal(user_id=request.headers.get("x-user", "nobody"), auth_method="session")

    app = FastAPI()
    app.include_router(build_schedules_router(Schedules(sessionmaker, Access(), kernel), principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield http, kernel, live


async def test_lists_my_tasks_with_where_results_go(world):
    http, kernel, live = world
    body = (await http.get(URL, headers={"x-user": "alice"})).json()
    first = next(item for item in body["items"] if item["id"] == "t1")
    assert (first["title"], first["status"], first["conversation_id"], first["conversation_title"],
            first["conversation_gone"], first["last_delivered_at"]) == (
        "部门周报", "active", live, "部门周报", False, "2026-12-07T01:00:05.000Z")
    gone = next(item for item in body["items"] if item["id"] == "t2")
    assert (gone["conversation_title"], gone["conversation_gone"]) == (None, True)
    assert first["rrule"].startswith("DTSTART;TZID=Asia/Shanghai")
    assert (await http.get(URL, headers={"x-user": "bob"})).json()["items"] == []
    assert kernel.calls[:2] == [("list", "ws1", "alice"), ("list", "ws1", "bob")]
    assert (await http.get(URL, headers={"x-user": "carol"})).status_code == 403


async def test_run_pause_resume_and_delete_go_to_the_host(world):
    http, kernel, _ = world
    alice = {"x-user": "alice"}
    assert (await http.post(f"{URL}/t1/run", headers=alice)).status_code == 200
    paused = await http.post(f"{URL}/t1/pause", headers=alice)
    assert (paused.status_code, paused.json()["status"]) == (200, "paused")
    assert (await http.post(f"{URL}/t1/resume", headers=alice)).json()["status"] == "active"
    assert (await http.delete(f"{URL}/t1", headers=alice)).status_code == 204
    assert kernel.calls == [("run", "alice", "t1"), ("active", "alice", "t1", False), ("active", "alice", "t1", True),
                            ("delete", "alice", "t1")]
    stolen = await http.post(f"{URL}/t1/pause", headers={"x-user": "bob"})
    assert (stolen.status_code, stolen.json()["detail"]) == (404, "没有这个定时任务，可能已经删掉了")
    busy = await http.post(f"{URL}/busy/run", headers=alice)
    assert (busy.status_code, busy.json()["detail"]) == (409, "这个任务正在执行，等它跑完再操作")
    assert (await http.post(f"{URL}/bad%20id/run", headers=alice)).status_code == 422


async def test_host_unavailable_is_503(world):
    http, kernel, _ = world
    kernel.error = KernelError("internal", "宿主内部 /var/lib/x", 500)
    response = await http.get(URL, headers={"x-user": "alice"})
    assert (response.status_code, response.json()["detail"]) == (503, "定时任务暂时取不到，请稍后再试")
    kernel.error = httpx.ConnectError("connect to 10.0.0.4 failed")
    assert (await http.get(URL, headers={"x-user": "alice"})).status_code == 503
