"""宿主请业务服务激活对话（conversations/activation.py）：定时任务这类宿主插件自己发起一轮之前先来这里。
- 宿主令牌要对，插件种类要登记过，人要是空间成员，对话要在且归他；
- 宿主上已经没有这段对话时以恢复方式打开，带上对话的属主与新令牌；还开着的不重开（可能正跑着一轮）；
- 宿主打不开时回 503，宿主那边按官方的失败处理走；
- 只认共享宿主的宿主令牌，别的令牌（模型令牌、按人签的）不认。"""

from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.conversations.activation import build_activation_router
from knowwork_server.conversations.listeners import Broadcaster
from knowwork_server.conversations.pump import EventPump, PumpTimings
from knowwork_server.conversations.replay import EventFeed
from knowwork_server.conversations.service import ConversationService
from knowwork_server.conversations.writer import BatchWriter
from knowwork_server.db.base import in_workspace, make_engine, make_workspace_sessionmaker
from knowwork_server.db.migrate import MAIN_LINE, upgrade_to_head
from knowwork_server.kernel.contract import KernelError, SessionBusy, SessionNotFound, SessionOwner
from knowwork_server.kernel.tokens import TokenOwner, TokenSigner, derive_key

from .fakes import FakeKernel

pytestmark = pytest.mark.anyio
HOST_TOKEN = "h" * 40
SIGNER = TokenSigner(derive_key("s" * 40, "host-callback"))
MEMBERS = {("u1", "ws_a"), ("u2", "ws_a")}


@pytest.fixture
async def world(app_db):
    """和生产一样：应用账号不是超级用户、表开了行级安全，接口按宿主给的属主声明当前空间才查得到对话。"""
    await upgrade_to_head(app_db.owner_url, app_role=app_db.role, branches=MAIN_LINE)
    engine = make_engine(app_db.app_url)
    sessionmaker = make_workspace_sessionmaker(engine)
    kernel = FakeKernel()
    writer = BatchWriter(sessionmaker)
    broadcaster = Broadcaster()
    pump = EventPump(kernel, sessionmaker, writer, broadcaster, timings=PumpTimings(idle_timeout=0.2))
    service = ConversationService(kernel, sessionmaker, pump, EventFeed(sessionmaker, writer, broadcaster,
                                                                         pump.produced_upto))
    app = FastAPI()
    activated: list[tuple[str, str, str]] = []  # 激活成功后的通知（渠道据此把结果推回 IM）
    app.include_router(build_activation_router(service, HOST_TOKEN, member=lambda user, ws: (user, ws) in MEMBERS,
                                               on_activated=lambda *args: activated.append(args)))
    http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://internal")
    with in_workspace("ws_a"):
        conversation = await service.create(workspace_id="ws_a", user_id="u1")

    async def activate(body, token=HOST_TOKEN):
        return await http.post("/internal/host/v1/activations", json=body,
                               headers={"Authorization": f"Bearer {token}"})

    yield SimpleNamespace(kernel=kernel, conversation=conversation, activate=activate, service=service,
                          activated=activated)
    await http.aclose()
    await pump.close()
    await engine.dispose()


def _body(conversation_id, user_id="u1", workspace_id="ws_a", kind="schedule"):
    return {"kind": kind, "sessionId": conversation_id, "owner": {"workspaceId": workspace_id, "userId": user_id}}


async def test_reopens_a_released_conversation_with_its_owner(world):
    kernel, conversation = world.kernel, world.conversation
    response = await world.activate(_body(conversation.id))
    assert response.status_code == 200, response.text
    reopened = kernel.opened[-1]
    assert (reopened.session_id, reopened.resume) == (conversation.id, True)
    assert reopened.owner == SessionOwner(workspace_id="ws_a", user_id="u1")
    assert world.activated == [("ws_a", conversation.id, "schedule")]


async def test_an_open_conversation_is_not_reopened(world):
    kernel, conversation = world.kernel, world.conversation
    kernel.open_effects = [SessionBusy("session_busy", "已经开着", 409)]
    response = await world.activate(_body(conversation.id))
    assert response.status_code == 200, response.text
    assert len(kernel.opened) == 1 and kernel.disposed == [], "开着的对话不重开，只有建对话时打开过一次"


async def test_im_assistant_creates_the_owners_conversation(world):
    """个人助理：消息到了，按官方分派会话的 ID 在主人名下新建对话（会话预设 im-assistant）并打开，默认置顶（侧栏不再单列一组，
    用户能取消置顶）；再来同一个 ID 只激活，不再动置顶。"""
    session_id = "im-" + "a" * 32
    first = await world.activate(_body(session_id, kind="im"))
    assert first.status_code == 200, first.text
    with in_workspace("ws_a"):
        conversation = await world.service.get(conversation_id=session_id, workspace_id="ws_a", user_id="u1")
    assert (conversation.title, conversation.source, conversation.preset) == ("个人助理（飞书）", "feishu", "im-assistant")
    assert world.kernel.opened[-1].session_id == session_id
    assert conversation.pinned_at is not None, "个人助理的对话默认置顶"
    opened = len(world.kernel.opened)
    with in_workspace("ws_a"):
        await world.service.set_pinned(conversation, False)
    assert (await world.activate(_body(session_id, kind="im"))).status_code == 200
    with in_workspace("ws_a"):
        again = await world.service.get(conversation_id=session_id, workspace_id="ws_a", user_id="u1")
    assert again.pinned_at is None, "用户取消了置顶，再来消息不重新置顶"
    assert (await world.activate(_body(session_id, kind="im", user_id="u2"))).status_code == 404, "ID 归别人的不认"
    assert len(world.kernel.opened) >= opened


async def test_refusals(world):
    conversation_id = world.conversation.id
    assert (await world.activate(_body(conversation_id), token="x" * 40)).status_code == 401
    assert (await world.activate(_body(conversation_id, kind="webhook"))).status_code == 422, "没登记的插件不放行"
    assert (await world.activate(_body(conversation_id, user_id="outsider"))).status_code == 403
    assert (await world.activate(_body(conversation_id, user_id="u2"))).status_code == 404, "对话不归这个人"
    assert (await world.activate(_body(conversation_id, workspace_id="ws_b"))).status_code == 403
    assert (await world.activate(_body("c_missing"))).status_code == 404
    assert (await world.activate({"kind": "schedule", "sessionId": conversation_id})).status_code == 422
    assert len(world.kernel.opened) == 1, "拒绝时不碰宿主"
    assert world.activated == [], "没激活的不通知"


async def test_host_failure_is_reported(world):
    world.kernel.open_effects = [KernelError("internal_error", "宿主出错了", 500)]
    response = await world.activate(_body(world.conversation.id))
    assert response.status_code == 503 and "internal_error" in response.json()["detail"]


async def test_only_the_shared_host_token_activates(world):
    """只有一个共享宿主：只认它的宿主令牌，按人签的令牌（以前的个人专属宿主）一律不认。"""
    conversation_id = world.conversation.id
    personal = SIGNER.issue(audience="host-activation", workspace_id="ws_a", ttl_seconds=60,
                            owner=TokenOwner("ws_a", "u1"))
    assert (await world.activate(_body(conversation_id, kind="goal"), token=personal)).status_code == 401


async def test_rename_writes_the_title_into_the_official_title_on_the_host(world):
    """对话标题以官方为准：用户改名同时写进宿主的官方标题（来源是用户，之后官方不再自动改）；宿主上没有这段会话时只改这里。"""
    kernel, conversation = world.kernel, world.conversation
    with in_workspace("ws_a"):
        renamed = await world.service.rename(conversation, "  差旅   报销 ")
    assert renamed.title == "差旅 报销"
    assert kernel.retitled[-1] == (conversation.id, "差旅 报销")

    async def gone(session_id, title):
        raise SessionNotFound("session_not_found", "宿主上没有这段会话", 404)

    kernel.retitle = gone
    with in_workspace("ws_a"):
        assert (await world.service.rename(conversation, "新标题")).title == "新标题"
