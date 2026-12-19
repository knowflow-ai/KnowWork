"""对话的置顶、归档（左栏照官方，按人存在对话上），以及删对话时宿主忘掉会话。

规则照官方 dsh-workspace（0.2.3-alpha.4）：归档时取消置顶、已归档的不能置顶、置顶最近的在前；还有工作在跑的不归档、列出来，
说了停就先记归档再请宿主停（不再问）。在跑的工作由宿主问官方各家（workspace/session-activity），这里用替身内核给。
"""

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.conversations.api import build_router
from knowwork_server.conversations.listeners import Broadcaster
from knowwork_server.conversations.models import Conversation
from knowwork_server.conversations.pump import EventPump
from knowwork_server.conversations.replay import EventFeed
from knowwork_server.conversations.service import ConversationService
from knowwork_server.conversations.writer import BatchWriter
from knowwork_server.kernel.contract import ActivityItem, KernelError, SessionActivity

from .fakes import FakeKernel, token_actor

pytestmark = pytest.mark.anyio

CONV = "/api/workspaces/default/conversations"
TOKEN = "o" * 48


@dataclass
class World:
    """测试库是各测试共用的：每个测试一个人、对话编号带后缀，列表里只有这个测试建的。"""

    kernel: FakeKernel
    http: httpx.AsyncClient
    sessionmaker: Any
    me: str
    tag: str

    def cid(self, name: str) -> str:
        return f"{name}_{self.tag}"

    async def add(self, *names: str, user_id: str | None = None) -> None:
        """直接进库建对话（不开宿主会话）；越往后的「最近有动静」越早，列表里排得越靠后。"""
        now = datetime.now(UTC)
        async with self.sessionmaker() as session:
            session.add_all([Conversation(id=self.cid(name), workspace_id="default", user_id=user_id or self.me,
                                          title=name, updated_at=now - timedelta(minutes=index))
                             for index, name in enumerate(names)])
            await session.commit()

    async def listed(self, **params) -> list[str]:
        response = await self.http.get(CONV, params=params)
        assert response.status_code == 200, response.text
        return [item["title"] for item in response.json()["items"]]

    def path(self, name: str, action: str = "") -> str:
        return f"{CONV}/{self.cid(name)}" + (f"/{action}" if action else "")


@pytest.fixture
async def world(sessionmaker):
    kernel = FakeKernel()
    writer, broadcaster = BatchWriter(sessionmaker), Broadcaster()
    pump = EventPump(kernel, sessionmaker, writer, broadcaster)
    service = ConversationService(kernel, sessionmaker, pump, EventFeed(sessionmaker, writer, broadcaster,
                                                                        pump.produced_upto))
    me, tag = f"u_{uuid.uuid4().hex[:12]}", uuid.uuid4().hex[:12]
    app = FastAPI()
    app.include_router(build_router(service, token_actor(TOKEN, user_id=me)))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw",
                                 headers={"authorization": f"Bearer {TOKEN}"}) as http:
        yield World(kernel, http, sessionmaker, me, tag)
    await pump.close()


async def test_pin_and_unpin(world):
    """置顶的对话列表里带 pinnedAt，pinned=true 只列置顶的、最近置顶的在前；重复置顶不动原来的时间。"""
    http = world.http
    await world.add("c_a", "c_b", "c_c")
    first = (await http.put(world.path("c_c", "pin"))).json()
    await http.put(world.path("c_a", "pin"))
    assert first["pinnedAt"] is not None and first["archivedAt"] is None
    assert await world.listed(pinned="true") == ["c_a", "c_c"], "最近置顶的在前"
    assert (await http.put(world.path("c_c", "pin"))).json()["pinnedAt"] == first["pinnedAt"], "已经置顶的不动"
    assert await world.listed() == ["c_a", "c_b", "c_c"], "平常的列表照旧按最近有动静排，置顶的也在里面"
    unpinned = (await http.delete(world.path("c_c", "pin"))).json()
    assert unpinned["pinnedAt"] is None
    assert await world.listed(pinned="true") == ["c_a"]


async def test_archive_unpins_and_leaves_the_default_list(world):
    http = world.http
    await world.add("c_a", "c_b")
    await http.put(world.path("c_a", "pin"))
    archived = (await http.put(world.path("c_a", "archive"))).json()
    assert archived["archivedAt"] is not None and archived["pinnedAt"] is None, "归档时取消置顶"
    assert await world.listed() == ["c_b"], "默认不列已归档的"
    assert await world.listed(archived="only") == ["c_a"]
    assert await world.listed(archived="all") == ["c_a", "c_b"]
    assert await world.listed(pinned="true") == []
    again = (await http.put(world.path("c_a", "archive"))).json()
    assert again["archivedAt"] == archived["archivedAt"], "已经归档的不动，归档时间留最初的"
    restored = (await http.delete(world.path("c_a", "archive"))).json()
    assert restored["archivedAt"] is None and restored["pinnedAt"] is None, "取消归档不恢复置顶（同官方）"
    assert await world.listed() == ["c_a", "c_b"]


async def test_an_archived_conversation_cannot_be_pinned(world):
    http = world.http
    await world.add("c_a")
    await http.put(world.path("c_a", "archive"))
    refused = await http.put(world.path("c_a", "pin"))
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "conversation_archived"
    assert await world.listed(pinned="true") == []


async def test_organizing_does_not_count_as_activity(world):
    """置顶、归档不算「最近有动静」：列表的顺序不因整理而变。"""
    http = world.http
    await world.add("c_a", "c_b")
    before = (await http.get(CONV)).json()["items"][1]["updatedAt"]
    await http.put(world.path("c_b", "pin"))
    await http.put(world.path("c_b", "archive"))
    await http.delete(world.path("c_b", "archive"))
    await http.delete(world.path("c_b", "pin"))
    items = (await http.get(CONV)).json()["items"]
    assert [item["title"] for item in items] == ["c_a", "c_b"]
    assert items[1]["updatedAt"] == before


async def test_archive_is_refused_while_work_is_running(world):
    """宿主报了在跑的工作就不归档，409 原样列出（官方 SessionActivity 的样子，没有逐项的不带 items），什么都不停。"""
    kernel, http = world.kernel, world.http
    await world.add("c_a")
    kernel.activities[world.cid("c_a")] = (SessionActivity(kind="turn"),
                                SessionActivity(kind="job", items=(ActivityItem(id="j1", label="跑测试"),)))
    refused = await http.put(world.path("c_a", "archive"))
    assert refused.status_code == 409
    detail = refused.json()["detail"]
    assert detail["code"] == "conversation_active"
    assert detail["activity"] == [{"kind": "turn"}, {"kind": "job", "items": [{"id": "j1", "label": "跑测试"}]}]
    assert kernel.stopped_activity == []
    assert await world.listed() == ["c_a"], "没有归档"


async def test_stop_and_archive_records_the_archive_then_stops(world):
    """说了停：不再问，先记归档再请宿主停（同官方 stopActivity）；停失败只记日志，归档不撤回。"""
    kernel, http = world.kernel, world.http
    await world.add("c_a", "c_b")
    kernel.activities[world.cid("c_a")] = (SessionActivity(kind="turn"),)
    stopped = await http.put(world.path("c_a", "archive"), params={"stop": "true"})
    assert stopped.status_code == 200 and stopped.json()["archivedAt"] is not None
    assert kernel.stopped_activity == [world.cid("c_a")]
    assert kernel.activity_asked == [], "说了停就不再问"
    kernel.stop_activity_effects = [KernelError("internal_error", "宿主出错了", 500)]
    failed = await http.put(world.path("c_b", "archive"), params={"stop": "true"})
    assert failed.status_code == 200 and failed.json()["archivedAt"] is not None
    assert await world.listed(archived="only") == ["c_a", "c_b"]


async def test_archive_is_not_written_when_the_host_cannot_be_asked(world):
    kernel, http = world.kernel, world.http
    await world.add("c_a")
    kernel.activity_effects = [httpx.ConnectError("down")]
    response = await http.put(world.path("c_a", "archive"))
    assert response.status_code == 502 and response.json()["detail"]["code"] == "runtime_unavailable"
    assert await world.listed() == ["c_a"]


async def test_only_my_own_conversations_can_be_organized(world):
    http = world.http
    await world.add("c_other", user_id="someone-else")
    for method, path in (("PUT", "pin"), ("DELETE", "pin"), ("PUT", "archive"), ("DELETE", "archive")):
        assert (await http.request(method, world.path("c_other", path))).status_code == 404


async def test_search_shows_archived_results_marked(world):
    """侧栏搜索照官方也搜得到已归档的，带 archivedAt 让页面给「取消归档」。"""
    http = world.http
    await world.add("c_a", "c_b")
    await http.put(world.path("c_a", "archive"))
    found = {item["title"]: item for item in (await http.get(f"{CONV}/search", params={"q": "c_"})).json()["items"]}
    assert found["c_a"]["archivedAt"] is not None and found["c_b"]["archivedAt"] is None


async def test_delete_has_the_host_forget_the_session(world):
    """删对话：宿主忘掉会话（开着就收掉、从属主账本里去掉，不等智能体拆完），不再只是释放。"""
    kernel, http = world.kernel, world.http
    await world.add("c_a")
    assert (await http.delete(world.path("c_a"))).status_code == 204
    assert kernel.forgotten == [world.cid("c_a")] and kernel.disposed == []
    assert await world.listed(archived="all") == []
