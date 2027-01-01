"""会话公开接口：令牌比较不因非 ASCII 崩溃、宿主错误统一映射且不外泄、审批与提问 id 校验。"""

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.conversations.api import bearer_matches, build_router
from knowwork_server.conversations.feedback import FeedbackStore
from knowwork_server.conversations.listeners import Broadcaster
from knowwork_server.conversations.pump import EventPump
from knowwork_server.conversations.replay import EventFeed
from knowwork_server.conversations.service import ConversationService
from knowwork_server.conversations.writer import BatchWriter
from knowwork_server.kernel.contract import KernelError, SessionBusy, SessionNotFound

from .fakes import FakeKernel, token_actor

CONV = "/api/workspaces/default/conversations"

pytestmark = pytest.mark.anyio

TOKEN = "d" * 48
AUTH = {"authorization": f"Bearer {TOKEN}"}


class Failing(FakeKernel):
    def __init__(self, error):
        super().__init__()
        self.error = error

    async def cancel(self, session_id, *, keep_queue=False):
        raise self.error

    async def pending_approvals(self, session_id):
        raise self.error

    async def decide_approval(self, session_id, approval_id, allow):
        raise self.error

    async def pending_questions(self, session_id):
        raise self.error

    async def answer_question(self, session_id, question_id, answer):
        raise self.error

    async def hold_question(self, session_id, question_id):
        raise self.error

    async def list_queue(self, session_id):
        raise self.error

    async def update_queue(self, session_id, item_id, action, text=None):
        raise self.error

    async def resume_queue(self, session_id):
        raise self.error

    async def time_out_question(self, session_id, question_id):
        raise self.error

    async def list_work(self, session_id):
        raise self.error

    async def stop_work(self, session_id, work_id):
        raise self.error

    async def work_output(self, session_id, work_id):
        raise self.error


def api(kernel, sessionmaker, **options):
    writer, broadcaster = BatchWriter(sessionmaker), Broadcaster()
    pump = EventPump(kernel, sessionmaker, writer, broadcaster)
    service = ConversationService(kernel, sessionmaker, pump, EventFeed(sessionmaker, writer, broadcaster,
                                                                        pump.produced_upto), **options)
    app = FastAPI()
    app.include_router(build_router(service, token_actor(TOKEN), FeedbackStore(sessionmaker)))
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://public"), pump


@pytest.mark.parametrize(("header", "ok"), [
    (f"Bearer {TOKEN}", True), (None, False), ("", False), (TOKEN, False), (f"bearer {TOKEN}", False),
    (f"Bearer {TOKEN}x", False), ("Bearer éé", False), ("Bearer 令牌", False), ("Bearer \udcff", False),
])
def test_bearer_matches_never_raises(header, ok):
    assert bearer_matches(header, TOKEN) is ok


async def test_non_ascii_token_is_401_not_500(sessionmaker):
    client, pump = api(FakeKernel(), sessionmaker)
    async with client:
        response = await client.post(CONV, json={},
                                     headers={"authorization": "Bearer été".encode("latin-1")})
    assert response.status_code == 401
    await pump.close()


@pytest.mark.parametrize(("error", "status"), [
    (SessionNotFound("session_not_found", "宿主内部细节 /var/lib/x", 404), 404),
    (KernelError("internal", "宿主内部细节 /var/lib/x", 500), 502),
    (httpx.ConnectError("connect to 10.0.0.4 failed"), 502),
])
@pytest.mark.parametrize(("method", "path"), [("POST", "cancel"), ("GET", "approvals")])
async def test_cancel_and_approvals_map_errors(sessionmaker, conversation_id, error, status, method, path):
    client, pump = api(Failing(error), sessionmaker)
    async with client:
        response = await client.request(method, f"{CONV}/{conversation_id}/{path}", headers=AUTH)
    assert response.status_code == status
    assert "/var/lib" not in response.text and "10.0.0.4" not in response.text
    await pump.close()


async def test_warm_is_best_effort_and_only_for_the_owner(sessionmaker, conversation_id):
    """预热对话：宿主打不开也回 204（发送时照常会再开）；别人的对话、没有的对话照常 404。"""
    kernel = FakeKernel()
    kernel.open_effects = [KernelError("internal", "x", 500)]
    client, pump = api(kernel, sessionmaker)
    async with client:
        response = await client.post(f"{CONV}/{conversation_id}/warm", headers=AUTH)
        missing = await client.post(f"{CONV}/c_missing/warm", headers=AUTH)
    assert (response.status_code, missing.status_code) == (204, 404)
    await pump.close()


async def test_ptc_is_selected_once_for_ordinary_cloud_agents(sessionmaker):
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker, ptc_enabled=True, streaming_available=True)
    agent = {"first_turn": {"answer_mode": "agent"}}
    async with client:
        for body, expected in [
            (agent, "kw-ptc"),
            ({"first_turn": {"answer_mode": "quick"}}, ""),
            ({**agent, "preset": "knowwork-create-plugin"}, "knowwork-create-plugin"),
            ({}, ""),
        ]:
            new = await client.post(CONV, json=body, headers=AUTH)
            assert new.status_code == 201, new.text
            assert new.json()["preset"] == expected
            assert kernel.opened[-1].preset == (expected or None)
        cid = kernel.opened[0].session_id
        blocked = await client.post(f"{CONV}/{cid}/messages", headers=AUTH, json={"text": "切换", "answer_mode": "quick"})
        assert blocked.status_code == 409
    await pump.close()

    # 新会话配置变了也不能把原会话降级为原生工具。缺 SSH 时明确拒绝。
    client, pump = api(kernel, sessionmaker)
    async with client:
        old = await client.get(f"{CONV}/{cid}", headers=AUTH)
        assert old.json()["preset"] == "kw-ptc"
        refused = await client.post(f"{CONV}/{cid}/messages", headers=AUTH, json={"text": "继续"})
        assert refused.status_code == 409 and "SSH" in refused.text
        new = await client.post(CONV, json=agent, headers=AUTH)
        assert new.json()["preset"] == ""
        forged = await client.post(CONV, json={**agent, "preset": "kw-ptc"}, headers=AUTH)
        assert forged.status_code == 409
    await pump.close()


async def test_a_conversation_can_be_created_with_a_session_preset(sessionmaker):
    """新建时可以带会话预设（例如造插件的创造模式）：记在对话上、带进开会话的合同，详情里能看到；名字不合规的拒绝。"""
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker)
    async with client:
        created = await client.post(CONV, json={"preset": "knowwork-create-plugin"}, headers=AUTH)
        plain = await client.post(CONV, json={}, headers=AUTH)
        bad = await client.post(CONV, json={"preset": "Create Plugin"}, headers=AUTH)
        detail = await client.get(f"{CONV}/{created.json()['id']}", headers=AUTH)
    assert (created.status_code, plain.status_code, bad.status_code) == (201, 201, 422)
    assert created.json()["preset"] == "knowwork-create-plugin" and detail.json()["preset"] == "knowwork-create-plugin"
    assert [spec.preset for spec in kernel.opened] == ["knowwork-create-plugin", None]
    await pump.close()


@pytest.mark.parametrize(("error", "status"), [
    (SessionBusy("session_busy", "x", 409), 409),
    (KernelError("internal", "x", 500), 502),
    (httpx.ReadTimeout("slow"), 502),
])
async def test_create_maps_errors(sessionmaker, error, status):
    kernel = FakeKernel()
    kernel.open_effects = [error]
    client, pump = api(kernel, sessionmaker)
    async with client:
        response = await client.post(CONV, json={}, headers=AUTH)
    assert response.status_code == status
    await pump.close()


async def test_decide_maps_errors_and_validates_id(sessionmaker, conversation_id):
    client, pump = api(Failing(KernelError("approval_not_found", "x", 404)), sessionmaker)
    async with client:
        missing = await client.post(f"{CONV}/{conversation_id}/approvals/a-1", json={"allow": True},
                                    headers=AUTH)
        bad_id = await client.post(f"{CONV}/{conversation_id}/approvals/a%3Fb", json={"allow": True},
                                   headers=AUTH)
    assert missing.status_code == 404
    assert bad_id.status_code == 422
    await pump.close()


async def test_approvals_listing_hides_contract_version(sessionmaker, conversation_id):
    client, pump = api(FakeKernel(), sessionmaker)
    async with client:
        response = await client.get(f"{CONV}/{conversation_id}/approvals", headers=AUTH)
    assert response.json() == [{"id": "a1", "tool_name": "t", "call_id": None, "reason": None}]
    await pump.close()


ANSWER = {"answers": [{"id": "fmt", "selected": ["PDF"]}]}


async def test_answer_reaches_the_host(sessionmaker, conversation_id):
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker)
    async with client:
        response = await client.post(f"{CONV}/{conversation_id}/questions/call_1",
                                     json={"answers": [{"id": "fmt", "selected": ["PDF"], "custom": "按月"}]},
                                     headers=AUTH)
    assert response.json() == {"questionId": "call_1"}
    [(session_id, question_id, answer)] = kernel.answered
    assert (session_id, question_id) == (conversation_id, "call_1")
    assert [(a.id, a.selected, a.custom) for a in answer.answers] == [("fmt", ("PDF",), "按月")]
    await pump.close()


@pytest.mark.parametrize(("error", "status", "code"), [
    (KernelError("question_not_found", "宿主内部细节 /var/lib/x", 404), 404, "question_not_found"),
    (KernelError("invalid_answer", "没有选项「Word」", 400), 400, "invalid_answer"),
    (KernelError("reply_queued", "x", 409), 409, "reply_queued"),
    (SessionNotFound("session_not_found", "宿主内部细节 /var/lib/x", 404), 404, "session_not_running"),
    (KernelError("internal", "宿主内部细节 /var/lib/x", 500), 502, "runtime_unavailable"),
    (httpx.ConnectError("connect to 10.0.0.4 failed"), 502, "runtime_unavailable"),
])
async def test_answer_maps_host_errors(sessionmaker, conversation_id, error, status, code):
    client, pump = api(Failing(error), sessionmaker)
    async with client:
        response = await client.post(f"{CONV}/{conversation_id}/questions/call_1", json=ANSWER,
                                     headers=AUTH)
    assert response.status_code == status
    assert response.json()["detail"]["code"] == code
    assert "/var/lib" not in response.text and "10.0.0.4" not in response.text and "Word" not in response.text
    await pump.close()


@pytest.mark.parametrize(("path", "body"), [
    ("call%3F1", ANSWER),
    ("call_1", {"answers": []}),
    ("call_1", {"answers": [{"id": "", "selected": []}]}),
    ("call_1", {"answers": [{"id": "fmt", "selected": [""]}]}),
    ("call_1", {"answers": [{"id": "fmt", "custom": "x" * 4001}]}),
    ("call_1", {}),
])
async def test_answer_validates_input(sessionmaker, conversation_id, path, body):
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker)
    async with client:
        response = await client.post(f"{CONV}/{conversation_id}/questions/{path}", json=body, headers=AUTH)
    assert response.status_code == 422
    assert kernel.answered == []
    await pump.close()


async def test_answer_to_someone_elses_conversation_is_404(sessionmaker, conversation_id):
    kernel = FakeKernel()
    writer, broadcaster = BatchWriter(sessionmaker), Broadcaster()
    pump = EventPump(kernel, sessionmaker, writer, broadcaster)
    service = ConversationService(kernel, sessionmaker, pump, EventFeed(sessionmaker, writer, broadcaster,
                                                                        pump.produced_upto))
    app = FastAPI()
    app.include_router(build_router(service, token_actor(TOKEN, user_id="someone-else")))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://public") as client:
        response = await client.post(f"{CONV}/{conversation_id}/questions/call_1", json=ANSWER,
                                     headers=AUTH)
    assert response.status_code == 404
    assert kernel.answered == [], "只有会话发起人能回答"
    await pump.close()


async def test_questions_listing_hides_contract_version(sessionmaker, conversation_id):
    client, pump = api(FakeKernel(), sessionmaker)
    async with client:
        response = await client.get(f"{CONV}/{conversation_id}/questions", headers=AUTH)
    assert response.json() == [{"id": "call_1", "state": "open", "questions": [{
        "id": "fmt", "question": "格式？", "header": None, "detail": None, "multi_select": False,
        "options": [{"label": "PDF", "description": None}]}], "remaining_ms": None}]
    await pump.close()


async def test_question_hold_and_timeout_reach_the_host(sessionmaker, conversation_id):
    """限时提问的倒计时：页面开着时续约认领、倒数到零时报到时，都交给宿主（官方客户端的认领与到时）"""
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker)
    async with client:
        held = await client.post(f"{CONV}/{conversation_id}/questions/call_1/hold", headers=AUTH)
        timed_out = await client.post(f"{CONV}/{conversation_id}/questions/call_1/timeout", headers=AUTH)
    assert (held.json(), timed_out.json()) == ({"questionId": "call_1", "state": "open"},
                                               {"questionId": "call_1", "state": "continued"})
    assert kernel.question_steps == [("hold", conversation_id, "call_1"), ("timeout", conversation_id, "call_1")]
    await pump.close()


@pytest.mark.parametrize("step", ["hold", "timeout"])
@pytest.mark.parametrize("error", [KernelError("question_not_found", "宿主内部细节", 404),
                                   SessionNotFound("session_not_found", "宿主内部细节", 404)])
async def test_question_steps_on_a_question_that_ended_are_404(sessionmaker, conversation_id, step, error):
    """题已经不在前台等了（答了、到期、宿主上没开着这段会话）：404，页面按对话状态收起；不为续约把会话恢复起来"""
    client, pump = api(Failing(error), sessionmaker)
    async with client:
        response = await client.post(f"{CONV}/{conversation_id}/questions/call_1/{step}", headers=AUTH)
    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "question_not_found"
    assert "宿主内部细节" not in response.text
    await pump.close()


async def test_feedback_on_a_run_can_be_recorded_changed_and_retracted(sessionmaker, conversation_id):
    """照 DSH 官方的消息反馈：赞或踩必填，分类（官方的固定分类）与说明可选；再评就改，撤回就删。"""
    client, pump = api(FakeKernel(), sessionmaker)
    url = f"{CONV}/{conversation_id}/feedback"
    async with client:
        assert (await client.get(url, headers=AUTH)).json() == {"items": []}
        liked = await client.put(f"{url}/run-1", json={"rating": "like"}, headers=AUTH)
        assert liked.json() == {"runId": "run-1", "rating": "like", "category": None, "note": None}
        changed = await client.put(f"{url}/run-1", json={"rating": "dislike", "category": "task-result",
                                                         "note": "  没答到点子上 "}, headers=AUTH)
        assert changed.json()["rating"] == "dislike" and changed.json()["note"] == "没答到点子上"
        assert [i["rating"] for i in (await client.get(url, headers=AUTH)).json()["items"]] == ["dislike"]
        assert (await client.put(f"{url}/run-1", json={"rating": "dislike", "category": "随便写"},
                                 headers=AUTH)).status_code == 422
        assert (await client.put(f"{url}/abc", json={"rating": "like"}, headers=AUTH)).status_code == 422
        assert (await client.put(f"{CONV}/missing/feedback/run-1", json={"rating": "like"},
                                 headers=AUTH)).status_code == 404
        assert (await client.delete(f"{url}/run-1", headers=AUTH)).status_code == 204
        assert (await client.get(url, headers=AUTH)).json() == {"items": []}
    await pump.close()


async def test_search_finds_my_conversations_by_title_or_question(sessionmaker):
    """侧栏的搜索：标题或每轮问的话里有就算，一个对话一条、带命中的那句问话；别人的不出来，% 不当通配符。"""
    from datetime import UTC, datetime

    from knowwork_server.conversations.models import Conversation, RunSummary

    now = datetime.now(UTC)
    async with sessionmaker() as session:
        session.add_all([
            Conversation(id="c_title", workspace_id="default", user_id="dev-user", title="差旅报销标准"),
            Conversation(id="c_turns", workspace_id="default", user_id="dev-user", title="随便聊聊"),
            Conversation(id="c_other", workspace_id="default", user_id="someone", title="差旅报销"),
            Conversation(id="c_pct", workspace_id="default", user_id="dev-user", title="增长 50% 的原因"),
        ])
        await session.flush()
        session.add_all([
            RunSummary(conversation_id="c_turns", turn=1, workspace_id="default", user_id="dev-user",
                       question="你好", status="completed", started_at=now),
            RunSummary(conversation_id="c_turns", turn=2, workspace_id="default", user_id="dev-user",
                       question="出差去上海的差旅报销能报多少，高铁一等座可以吗", status="completed",
                       started_at=now),
            RunSummary(conversation_id="c_pct", turn=1, workspace_id="default", user_id="dev-user", question="为什么",
                       answer="主要是华东区新签了三家客户", status="completed", started_at=now),
            RunSummary(conversation_id="c_other", turn=1, workspace_id="default", user_id="someone", question="为什么",
                       answer="华东区", status="completed", started_at=now),
        ])
        await session.commit()
    http, _ = api(FakeKernel(), sessionmaker)
    async with http:
        found = (await http.get(f"{CONV}/search", params={"q": "差旅报销"}, headers=AUTH)).json()["items"]
        percent = (await http.get(f"{CONV}/search", params={"q": "50%"}, headers=AUTH)).json()["items"]
        answered = (await http.get(f"{CONV}/search", params={"q": "华东区"}, headers=AUTH)).json()["items"]
        wildcard = (await http.get(f"{CONV}/search", params={"q": "%"}, headers=AUTH)).json()["items"]
        empty = await http.get(f"{CONV}/search", params={"q": ""}, headers=AUTH)
    by_id = {item["id"]: item for item in found}
    assert set(by_id) == {"c_title", "c_turns"}, "别人的对话不出来"
    assert by_id["c_title"]["snippet"] == ""
    assert by_id["c_turns"]["snippet"] == "出差去上海的差旅报销能报多少，高铁一等座可以吗"
    assert [item["id"] for item in percent] == ["c_pct"] and [item["id"] for item in wildcard] == ["c_pct"]
    assert [(item["id"], item["snippet"], item["field"]) for item in answered] == [
        ("c_pct", "主要是华东区新签了三家客户", "response")], "回答正文也搜，别人的不出来"
    assert (by_id["c_title"]["field"], by_id["c_turns"]["field"]) == ("title", "prompt")
    assert empty.status_code == 422


def test_answers_are_searchable_without_markdown_marks():
    from knowwork_server.conversations.search import searchable

    assert searchable("## 结论\n\n差旅**报销**上限 `500` 元[1]，见[制度](https://x/y)[IMG:1:0]\n> C# 与 a > b") == (
        "结论 差旅报销上限 500 元，见制度 C# 与 a > b")


def test_search_snippet_keeps_a_little_context_around_the_hit():
    from knowwork_server.conversations.search import snippet

    long = "前面" * 30 + "差旅报销" + "后面" * 30
    cut = snippet(long, "差旅报销")
    assert cut.startswith("…") and cut.endswith("…") and "差旅报销" in cut and len(cut) < 70
    assert snippet("多个   空白\n换行 差旅", "差旅") == "多个 空白 换行 差旅"


async def test_goal_armed_is_read_live_from_the_host(sessionmaker, conversation_id):
    """目标面板现取自动续跑开着没有：宿主说开着就开着；宿主上没开着这段会话按关着算（官方重开后就是关着的），
    不为读它把会话恢复起来；宿主出错报上游错误；别人的对话 404。"""
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker)
    async with client:
        url = f"{CONV}/{conversation_id}/goal"
        assert (await client.get(url, headers=AUTH)).json() == {"armed": False}
        kernel.goals_armed[conversation_id] = True
        assert (await client.get(url, headers=AUTH)).json() == {"armed": True}
        kernel.goals_armed[conversation_id] = SessionNotFound("session_not_found", "x", 404)
        assert (await client.get(url, headers=AUTH)).json() == {"armed": False}
        assert kernel.opened == [], "读状态不恢复会话"
        kernel.goals_armed[conversation_id] = KernelError("host_down", "x", 503)
        assert (await client.get(url, headers=AUTH)).status_code >= 500
        assert (await client.get(f"{CONV}/c-missing/goal", headers=AUTH)).status_code == 404
    await pump.close()


async def test_commands_list_and_run_on_the_host(sessionmaker, conversation_id):
    """/ 命令：列出宿主上这段会话的命令；执行交给宿主、不发消息；不认识的 404，格式不对的 422，别人的对话 404。"""
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker)
    async with client:
        listed = await client.get(f"{CONV}/{conversation_id}/commands", headers=AUTH)
        assert listed.status_code == 200
        assert listed.json() == {"commands": [{"name": "goal", "description": "Set or view the goal",
                                               "hint": "[<objective>]",
                                               "definition_id": "@deepseek-ai/dsh-command-goal"}]}
        ran = await client.post(f"{CONV}/{conversation_id}/commands", json={"line": "/goal 把合同核对完"}, headers=AUTH)
        assert ran.status_code == 200 and ran.json() == {"command_id": "cmd-1", "kind": "success", "text": "Goal set"}
        assert kernel.commands_run == [(conversation_id, "/goal 把合同核对完")]
        unknown = await client.post(f"{CONV}/{conversation_id}/commands", json={"line": "/nope"}, headers=AUTH)
        assert unknown.status_code == 404 and unknown.json()["detail"]["code"] == "command_unknown"
        for bad in ({"line": "你好"}, {"line": "/Goal x"}, {"line": "/"}, {}, {"line": "/goal", "extra": 1}):
            assert (await client.post(f"{CONV}/{conversation_id}/commands", json=bad, headers=AUTH)).status_code == 422
        assert (await client.get(f"{CONV}/c-missing/commands", headers=AUTH)).status_code == 404
    assert kernel.sent == [] if hasattr(kernel, "sent") else True
    await pump.close()


async def test_list_shows_running_waiting_unread_and_failed(sessionmaker, conversation_id):
    """侧栏会话状态（2026-12-11 起）：在跑、等你（这一轮停下来等审批或提问）、没看过（最近结束的一轮比看到的新，或手动标了
    未读）、失败（没看过且最近结束的一轮失败）。打开对话报已读时带上页面上看到的轮次：结束那一行是后台写的，可能还没落库"""
    from datetime import UTC, datetime

    from sqlalchemy import update

    from knowwork_server.conversations.models import RunSummary

    async def turn(number, status, waiting=None):
        async with sessionmaker() as session, session.begin():
            session.add(RunSummary(conversation_id=conversation_id, turn=number, workspace_id="default",
                                   user_id="dev-user", question="问", status=status, started_at=datetime.now(UTC),
                                   tools=[], facts={}, waiting=waiting))

    client, pump = api(FakeKernel(), sessionmaker)

    async def state():
        items = (await client.get(CONV, headers=AUTH)).json()["items"]
        item = next(i for i in items if i["id"] == conversation_id)
        return {key: item[key] for key in ("running", "waiting", "unread", "failed")}

    async with client:
        assert await state() == {"running": False, "waiting": None, "unread": False, "failed": False}
        await turn(1, "completed")
        assert await state() == {"running": False, "waiting": None, "unread": True, "failed": False}
        assert (await client.post(f"{CONV}/{conversation_id}/read", json={"turn": 1}, headers=AUTH)).status_code == 204
        assert (await state())["unread"] is False
        await turn(2, "running", waiting="approval")
        assert await state() == {"running": True, "waiting": "approval", "unread": False, "failed": False}
        async with sessionmaker() as session, session.begin():
            await session.execute(update(RunSummary).where(RunSummary.turn == 2)
                                  .values(status="failed", waiting=None))
        assert await state() == {"running": False, "waiting": None, "unread": True, "failed": True}
        assert (await client.post(f"{CONV}/{conversation_id}/read", json={}, headers=AUTH)).status_code == 204
        assert (await state())["unread"] is False, "不带轮次就读到最近结束的一轮"
        assert (await client.post(f"{CONV}/{conversation_id}/read", json={"turn": 1}, headers=AUTH)).status_code == 204
        assert (await state())["unread"] is False, "已读只往前走"
        assert (await client.post(f"{CONV}/{conversation_id}/unread", headers=AUTH)).status_code == 204
        assert (await state())["unread"] is True
        assert (await client.post(f"{CONV}/c_missing/read", json={}, headers=AUTH)).status_code == 404
        assert (await client.post(f"{CONV}/{conversation_id}/read", json={"turn": -1}, headers=AUTH)).status_code == 422
    await pump.close()


async def test_list_stops_spinning_on_a_turn_whose_end_never_came(sessionmaker, conversation_id):
    """宿主在一轮中途重启，这一轮的结束帧再也不会来，每轮汇总停在 running：开了 6 小时以上的不再算在跑（侧栏不一直转圈、
    页面不一直每 5 秒刷新）；在等人回答提问的可以一直挂着，照样算；刚开始的照常算在跑"""
    from datetime import UTC, datetime, timedelta

    from sqlalchemy import update

    from knowwork_server.conversations.models import RunSummary

    client, pump = api(FakeKernel(), sessionmaker)

    async def state():
        items = (await client.get(CONV, headers=AUTH)).json()["items"]
        item = next(i for i in items if i["id"] == conversation_id)
        return {key: item[key] for key in ("running", "waiting")}

    async def latest(started, waiting=None):
        async with sessionmaker() as session, session.begin():
            await session.execute(update(RunSummary).where(RunSummary.conversation_id == conversation_id)
                                  .values(started_at=started, waiting=waiting))

    async with sessionmaker() as session, session.begin():
        session.add(RunSummary(conversation_id=conversation_id, turn=1, workspace_id="default", user_id="dev-user",
                               question="问", status="running", started_at=datetime.now(UTC), tools=[], facts={}))
    async with client:
        assert await state() == {"running": True, "waiting": None}
        await latest(datetime.now(UTC) - timedelta(hours=7))
        assert await state() == {"running": False, "waiting": None}, "结束帧丢了的不再算在跑"
        await latest(datetime.now(UTC) - timedelta(hours=7), waiting="input")
        assert await state() == {"running": True, "waiting": "input"}, "等人回答提问的照样挂着"
        await latest(datetime.now(UTC) - timedelta(hours=7), waiting="approval")
        assert await state() == {"running": False, "waiting": None}, "审批 30 分钟就超时，等了 7 小时的也是结束帧丢了"
    await pump.close()


async def test_queue_is_listed_and_changed_through_the_host(sessionmaker, conversation_id):
    """排队栏：列出排在下一轮的消息；编辑原话、删除、插话都交给宿主（规则照官方，宿主 queue.mjs）"""
    from knowwork_server.kernel.contract import QueuedMessage
    kernel = FakeKernel()
    kernel.queued = [QueuedMessage(id="m1", text="第二句")]
    client, pump = api(kernel, sessionmaker)
    base = f"{CONV}/{conversation_id}/queue"
    async with client:
        listed = await client.get(base, headers=AUTH)
        edited = await client.patch(f"{base}/m1", json={"text": "第二句（改）"}, headers=AUTH)
        blank = await client.patch(f"{base}/m1", json={"text": ""}, headers=AUTH)
        removed = await client.delete(f"{base}/m1", headers=AUTH)
        steered = await client.post(f"{base}/m1/steer", headers=AUTH)
        resumed = await client.post(f"{base}/resume", headers=AUTH)
    assert listed.json() == [{"id": "m1", "text": "第二句"}]
    assert [r.status_code for r in (edited, blank, removed, steered, resumed)] == [200, 422, 200, 200, 200]
    assert kernel.queue_steps == [(conversation_id, "m1", "edit", "第二句（改）"), (conversation_id, "m1", "remove", None),
                                  (conversation_id, "m1", "steer", None), (conversation_id, "resume")]
    await pump.close()


@pytest.mark.parametrize(("error", "status", "code"), [
    (KernelError("queue_item_not_found", "宿主内部细节", 404), 404, "queue_item_not_found"),
    (SessionNotFound("session_not_found", "宿主内部细节", 404), 404, "queue_item_not_found"),
    (KernelError("steer_unavailable", "宿主内部细节", 409), 409, "steer_unavailable"),
])
async def test_queue_changes_map_host_errors(sessionmaker, conversation_id, error, status, code):
    """已经发出去的（宿主上也不开着了）按找不到报，不为改一条把会话恢复起来；这一轮结束了不能插话"""
    client, pump = api(Failing(error), sessionmaker)
    async with client:
        response = await client.post(f"{CONV}/{conversation_id}/queue/m1/steer", headers=AUTH)
        listed = await client.get(f"{CONV}/{conversation_id}/queue", headers=AUTH)
    assert (response.status_code, response.json()["detail"]["code"]) == (status, code)
    assert "宿主内部细节" not in response.text
    if isinstance(error, SessionNotFound):
        assert listed.json() == [], "宿主上不开着这段会话就没有排着的"
    await pump.close()


async def test_running_work_is_listed_read_and_stopped_through_the_host(sessionmaker, conversation_id):
    """正在进行的工作：此刻还在跑的编号、后台任务的输出、单独停一件，都由宿主答"""
    kernel = FakeKernel()
    kernel.work = ["bash-1"]
    client, pump = api(kernel, sessionmaker)
    base = f"{CONV}/{conversation_id}/work"
    async with client:
        listed = await client.get(base, headers=AUTH)
        output = await client.get(f"{base}/bash-1/output", headers=AUTH)
        stopped = await client.post(f"{base}/bash-1/stop", headers=AUTH)
    assert listed.json() == [{"id": "bash-1"}]
    assert output.json() == {"text": "已处理 10 行", "truncated": False}
    assert (stopped.status_code, kernel.stopped_work) == (200, [(conversation_id, "bash-1")])
    await pump.close()


@pytest.mark.parametrize("error", [KernelError("work_not_found", "宿主内部细节", 404),
                                   SessionNotFound("session_not_found", "宿主内部细节", 404)])
async def test_finished_work_is_reported_as_gone(sessionmaker, conversation_id, error):
    client, pump = api(Failing(error), sessionmaker)
    async with client:
        responses = [await client.post(f"{CONV}/{conversation_id}/work/x/stop", headers=AUTH),
                     await client.get(f"{CONV}/{conversation_id}/work/x/output", headers=AUTH)]
    for response in responses:
        assert (response.status_code, response.json()["detail"]["code"]) == (404, "work_not_found")
        assert "宿主内部细节" not in response.text
    await pump.close()
