"""会话列表、改名与删除：只看得到自己的；删除会释放宿主会话、停泵、清掉事件与关联数据，且之后再也访问不到。"""

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import func, select

from knowwork_server.conversations.api import build_router
from knowwork_server.conversations.listeners import Broadcaster
from knowwork_server.conversations.models import RunEvent
from knowwork_server.conversations.pump import EventPump
from knowwork_server.conversations.replay import EventFeed
from knowwork_server.conversations.service import ConversationService
from knowwork_server.conversations.writer import BatchWriter
from knowwork_server.kernel.contract import SessionNotFound

from .fakes import FakeKernel, session_event, token_actor

CONV = "/api/workspaces/default/conversations"

pytestmark = pytest.mark.anyio

ALICE, BOB = "a" * 48, "b" * 48


def stack(kernel, sessionmaker, erased):
    writer, broadcaster = BatchWriter(sessionmaker), Broadcaster()
    writer.start()
    pump = EventPump(kernel, sessionmaker, writer, broadcaster)
    feed = EventFeed(sessionmaker, writer, broadcaster, pump.produced_upto)

    async def eraser(conversation):
        erased.append(conversation.id)

    service = ConversationService(kernel, sessionmaker, pump, feed, erasers=(eraser,))
    app = FastAPI()
    app.include_router(build_router(service, token_actor(ALICE, user_id="alice")), prefix="")
    other = FastAPI()
    other.include_router(build_router(service, token_actor(BOB, user_id="bob")))
    alice = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw",
                              headers={"authorization": f"Bearer {ALICE}"})
    bob = httpx.AsyncClient(transport=httpx.ASGITransport(app=other), base_url="http://kw",
                            headers={"authorization": f"Bearer {BOB}"})
    return alice, bob, pump, writer


async def test_list_rename_and_isolation(sessionmaker):
    kernel, erased = FakeKernel(), []
    alice, bob, pump, writer = stack(kernel, sessionmaker, erased)
    async with alice, bob:
        first = (await alice.post(CONV, json={"title": "第一个"})).json()
        second = (await alice.post(CONV, json={"title": "第二个"})).json()
        await bob.post(CONV, json={"title": "别人的"})
        await alice.post(f"{CONV}/{first['id']}/messages", json={"text": "hi"})

        listed = (await alice.get(CONV)).json()
        assert [c["id"] for c in listed["items"]] == [first["id"], second["id"]], "最近有动静的排前面"
        assert all(c["title"] != "别人的" for c in listed["items"])

        page = (await alice.get(CONV, params={"limit": 1})).json()
        assert len(page["items"]) == 1 and page["next"]
        rest = (await alice.get(CONV, params={"limit": 1, "before": page["next"]})).json()
        assert [c["id"] for c in rest["items"]] == [second["id"]]

        renamed = await alice.patch(f"{CONV}/{second['id']}", json={"title": "  改过的名字  "})
        assert renamed.status_code == 200 and renamed.json()["title"] == "改过的名字"
        assert (await bob.patch(f"{CONV}/{second['id']}", json={"title": "x"})).status_code == 404
        assert (await alice.get(CONV, params={"limit": 0})).status_code == 422
    await pump.close()
    await writer.close()


async def test_listing_by_ids_fetches_only_my_own_in_one_request(sessionmaker):
    """侧栏按本机工作区分组时，列表里还没翻到的对话按编号一次取齐：只有本人的，最近有动静的在前，不分页；太多拒绝。"""
    kernel, erased = FakeKernel(), []
    alice, bob, pump, writer = stack(kernel, sessionmaker, erased)
    async with alice, bob:
        first = (await alice.post(CONV, json={"title": "第一个"})).json()["id"]
        second = (await alice.post(CONV, json={"title": "第二个"})).json()["id"]
        others = (await bob.post(CONV, json={"title": "别人的"})).json()["id"]
        await alice.post(f"{CONV}/{first}/messages", json={"text": "hi"})
        got = (await alice.get(CONV, params={"ids": f"{second},{others},c_missing,{first},{first}"})).json()
        assert [c["id"] for c in got["items"]] == [first, second] and got["next"] is None
        assert (await alice.get(CONV, params={"ids": ",".join(f"c_{n}" for n in range(51))})).status_code == 422
    await pump.close()
    await writer.close()


async def test_listing_by_preset_lists_my_assistant_conversations_for_pinning(sessionmaker):
    """侧栏把个人助理的对话置顶：按会话预设取本人的，不论多久没动都在，不分页；预设格式不对拒绝。
    个人助理的对话只由激活接口建，页面上带这个预设新建一律拒绝（这里的列出用别的预设测）。"""
    kernel, erased = FakeKernel(), []
    alice, bob, pump, writer = stack(kernel, sessionmaker, erased)
    async with alice, bob:
        refused = await alice.post(CONV, json={"title": "个人助理（飞书）", "preset": "im-assistant"})
        assert refused.status_code == 403
        mine = (await alice.post(CONV, json={"title": "造插件", "preset": "creator"})).json()["id"]
        await alice.post(CONV, json={"title": "普通的"})
        await bob.post(CONV, json={"title": "造插件", "preset": "creator"})
        got = (await alice.get(CONV, params={"preset": "creator"})).json()
        assert [c["id"] for c in got["items"]] == [mine] and got["next"] is None
        assert got["items"][0]["preset"] == "creator"
        assert (await alice.get(CONV, params={"preset": "im-assistant"})).json()["items"] == []
        assert (await alice.get(CONV, params={"preset": "Not Valid"})).status_code == 422
    await pump.close()
    await writer.close()


async def test_delete_releases_host_session_and_erases_everything(sessionmaker):
    kernel, erased = FakeKernel([[session_event(1, "turn/start", {"turn": 1})]]), []
    alice, bob, pump, writer = stack(kernel, sessionmaker, erased)
    async with alice, bob:
        cid = (await alice.post(CONV, json={})).json()["id"]
        await alice.post(f"{CONV}/{cid}/messages", json={"text": "hi"})
        assert (await bob.delete(f"{CONV}/{cid}")).status_code == 404, "不能删别人的"

        kernel.dispose_effects = [SessionNotFound("session_not_found", "gone", 404)]  # 宿主上已不在也照删
        assert (await alice.delete(f"{CONV}/{cid}")).status_code == 204
        assert kernel.disposed == [cid]
        assert erased == [cid]
        assert not pump.is_active(cid)
        await writer.flush()
        async with sessionmaker() as session:
            left = await session.scalar(select(func.count()).select_from(RunEvent).where(RunEvent.conversation_id == cid))
        assert left == 0
        assert (await alice.get(f"{CONV}/{cid}/events")).status_code == 404
        assert (await alice.delete(f"{CONV}/{cid}")).status_code == 404
    await pump.close()
    await writer.close()


async def test_event_stream_starts_with_a_comment_so_proxies_forward_headers_at_once():
    """事件流一开头先发一行注释：还没有任何事件的对话（扩展先建好、还没问过的），经开发服务器这类 Node 代理时，
    响应头要等第一段内容才转给浏览器，不先发一行就要干等到 15 秒后的第一个心跳，页面一直写「正在连接…」。"""
    from knowwork_server.conversations.api import event_stream
    from knowwork_server.conversations.replay import Outgoing

    async def feed():
        yield Outgoing(sse_id="1", type="run.started", payload={"seq": 1})
        yield Outgoing(sse_id=None, type="live", payload={"text": "你"})

    items = [item async for item in event_stream(feed())]
    assert items[0].comment == "connected" and items[0].encode() == b": connected\r\n\r\n"
    assert items[1:] == [{"id": "1", "event": "run.started", "data": '{"seq": 1}'},
                         {"event": "live", "data": '{"text": "你"}'}]
