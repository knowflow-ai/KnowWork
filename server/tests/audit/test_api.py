"""审计查询接口：只有空间 owner/admin 能看，按时间、操作者、动作、结果过滤，键集分页，行级安全隔离空间。"""

from datetime import UTC, datetime, timedelta

import httpx
import pytest
from fastapi import FastAPI, Request

from knowwork_server.audit.api import build_router
from knowwork_server.audit.events import AuditEvent
from knowwork_server.audit.query import AuditFilter, AuditQuery, decode_cursor
from knowwork_server.audit.writer import AuditWriter
from knowwork_server.auth.principal import Principal

pytestmark = pytest.mark.anyio
T0 = datetime(2026, 10, 1, tzinfo=UTC)
URL = "/api/workspaces/ws1/audit-logs"
CANCEL = "/api/workspaces/{workspace_id}/jobs/{job_id}/cancel"


async def seed(sessionmaker) -> None:
    writer = AuditWriter(sessionmaker)
    writer.start()
    rows = [("human", "alice", "member.add", "success"), ("human", "bob", "api_key.create", "success"),
            ("human", None, "auth.login", "denied"), ("agent", "alice", "tool.execute", "failed"),
            ("human", "bob", "api_key.revoke", "success")]
    for i, (actor_type, actor_id, action, result) in enumerate(rows):
        writer.put(AuditEvent(workspace_id="ws1", actor_type=actor_type, actor_id=actor_id, action=action,
                              result=result, occurred_at=T0 + timedelta(hours=i), detail={"n": i}))
    writer.put(AuditEvent(workspace_id="ws2", actor_type="human", actor_id="zed", action="member.add",
                          result="success", occurred_at=T0))
    await writer.flush()
    await writer.close()


@pytest.fixture
async def client(app_sessionmaker, access):
    await seed(app_sessionmaker)

    async def principal(request: Request) -> Principal:
        return Principal(user_id=request.headers.get("x-user", "nobody"), auth_method="session")

    app = FastAPI()
    app.include_router(build_router(AuditQuery(app_sessionmaker), access, principal))

    @app.post(CANCEL, summary="取消后台任务")
    async def cancel(workspace_id: str, job_id: str) -> None:  # 只为接口文档里有这一条
        return None

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield http


async def test_owner_and_admin_can_read_newest_first(client):
    for user in ("alice", "bob"):
        response = await client.get(URL, headers={"x-user": user})
        assert response.status_code == 200
        body = response.json()
        assert [item["detail"]["n"] for item in body["items"]] == [4, 3, 2, 1, 0]
        assert body["next"] is None
    item = body["items"][1]
    assert (item["actorType"], item["actorId"], item["action"], item["result"]) == ("agent", "alice", "tool.execute",
                                                                                    "failed")


@pytest.mark.parametrize("user", ["carol", "zed", "nobody"])
async def test_others_are_forbidden(client, user):
    assert (await client.get(URL, headers={"x-user": user})).status_code == 403


async def test_unhealthy_access_engine_fails_closed(client, access, monkeypatch):
    monkeypatch.setattr(type(access.engine), "healthy", property(lambda self: False))
    assert (await client.get(URL, headers={"x-user": "alice"})).status_code == 503


@pytest.mark.parametrize("params,expected", [
    ({"actorId": "bob"}, [4, 1]),
    ({"actorType": "agent"}, [3]),
    ({"result": "denied"}, [2]),
    ({"action": "api_key.*"}, [4, 1]),
    ({"action": "member.add"}, [0]),
    ({"since": (T0 + timedelta(hours=1)).isoformat(), "until": (T0 + timedelta(hours=3)).isoformat()}, [2, 1]),
])
async def test_filters(client, params, expected):
    response = await client.get(URL, params=params, headers={"x-user": "alice"})
    assert [item["detail"]["n"] for item in response.json()["items"]] == expected


async def test_keyset_pagination(client):
    seen, cursor = [], None
    while True:
        params = {"limit": 2, **({"cursor": cursor} if cursor else {})}
        body = (await client.get(URL, params=params, headers={"x-user": "alice"})).json()
        seen += [item["detail"]["n"] for item in body["items"]]
        cursor = body["next"]
        if cursor is None:
            break
    assert seen == [4, 3, 2, 1, 0]


@pytest.mark.parametrize("params", [{"cursor": "not-a-cursor"}, {"since": "2026-10-01T00:00:00"},
                                    {"action": "DROP TABLE"}, {"result": "ok"}, {"limit": 0}, {"actorType": "bot"}])
async def test_invalid_input_is_rejected(client, params):
    assert (await client.get(URL, params=params, headers={"x-user": "alice"})).status_code == 422


def test_cursor_round_trip_rejects_naive_or_empty():
    import base64

    with pytest.raises(ValueError):
        decode_cursor(base64.urlsafe_b64encode(b"2026-10-01T00:00:00|al_1").decode())
    with pytest.raises(ValueError):
        decode_cursor(base64.urlsafe_b64encode(b"2026-10-01T00:00:00+00:00|").decode())


@pytest.mark.parametrize("params,expected", [
    ({"category": "login"}, [4, 2, 1]),
    ({"category": "permission"}, [0]),
    ({"category": "tool"}, [3]),
    ({"category": "config"}, []),
])
async def test_category_filter(client, params, expected):
    """按类别筛：登录与凭据、权限变更、配置变更、对话与数据、工具与审批、内部调用，每条带上类别"""
    body = (await client.get(URL, params=params, headers={"x-user": "alice"})).json()
    assert [item["detail"]["n"] for item in body["items"]] == expected
    assert {item["category"] for item in body["items"]} <= {params["category"]}


async def test_internal_calls_can_be_hidden(client, app_sessionmaker):
    """没登记的接口按路由推出的读取、同步、预热（桌面端同步会话、取令牌……）归内部调用：一天上万条，盖住了人做的改动，
    页面默认不列（hideInternal）；别的没登记的写接口算配置变更"""
    writer = AuditWriter(app_sessionmaker)
    writer.start()
    for i, action in enumerate(("live.create", "events.create", "folders.create")):
        writer.put(AuditEvent(workspace_id="ws1", actor_type="human", actor_id="alice", action=action,
                              result="success", occurred_at=T0 + timedelta(days=1, hours=i), detail={"n": 10 + i}))
    await writer.flush()
    await writer.close()
    shown = (await client.get(URL, params={"hideInternal": "true"}, headers={"x-user": "alice"})).json()
    assert [item["detail"]["n"] for item in shown["items"]] == [12, 4, 3, 2, 1, 0]
    internal = (await client.get(URL, params={"category": "internal"}, headers={"x-user": "alice"})).json()
    assert [(item["detail"]["n"], item["category"]) for item in internal["items"]] == [(11, "internal"),
                                                                                        (10, "internal")]
    config = (await client.get(URL, params={"category": "config"}, headers={"x-user": "alice"})).json()
    assert [item["detail"]["n"] for item in config["items"]] == [12]


async def test_names_of_what_was_touched(client, app_sessionmaker):
    """对象和所在的对话写名字（对话标题、成员名、部门名），审计页拼成一句话；找不到的（删了）给空，页面退回编号"""
    from knowwork_server.access.models import Department
    from knowwork_server.access.rls import set_workspace
    from knowwork_server.conversations.models import Conversation
    from knowwork_server.identity.models import User
    async with app_sessionmaker() as session, session.begin():
        session.add(User(id="carol", email="carol@corp.example", name="王敏"))
        await set_workspace(session, "ws1")
        session.add(Department(id="d1", workspace_id="ws1", name="财务部"))
        session.add(Conversation(id="c9", workspace_id="ws1", user_id="alice", title="查找绿毛怪相关资料"))
    writer = AuditWriter(app_sessionmaker)
    writer.start()
    events = [("conversation.send", "conversation", "c9", None), ("member.update_role", "member", "carol", None),
              ("department.update", "department", "d1", None), ("tool.execute", "tool", "knowledge_search", "c9"),
              ("conversation.delete", "conversation", "c_gone", None)]
    for i, (action, kind, target, session_id) in enumerate(events):
        writer.put(AuditEvent(workspace_id="ws1", actor_type="human", actor_id="alice", action=action,
                              resource_type=kind, resource_id=target, session_id=session_id, result="success",
                              occurred_at=T0 + timedelta(days=2, hours=i), detail={"n": 20 + i}))
    await writer.flush()
    await writer.close()
    body = (await client.get(URL, params={"since": (T0 + timedelta(days=2)).isoformat()},
                             headers={"x-user": "alice"})).json()
    got = {item["detail"]["n"]: (item["resourceName"], item["sessionTitle"]) for item in body["items"]}
    assert got == {20: ("查找绿毛怪相关资料", None), 21: ("王敏", None), 22: ("财务部", None),
                   23: (None, "查找绿毛怪相关资料"), 24: (None, None)}


async def test_extensions_name_their_own_resources(app_sessionmaker, access):
    """扩展登记自己资源类型的取名函数（ApiContext.audit_names）：审计页写「修改了知识库『差旅与报销』」；取名出错只这一类退回编号"""
    from knowwork_server.audit.names import NameResolvers

    names = NameResolvers()
    calls = []

    async def bases(session, ids):
        calls.append(sorted(ids))
        return {"kb1": "差旅与报销"}

    async def broken(session, ids):
        raise RuntimeError("库挂了")

    names.add("knowledge_base", bases)
    names.add("data_source", broken)
    with pytest.raises(ValueError):
        names.add("conversation", bases)  # 内置的类型不能顶替
    with pytest.raises(ValueError):
        names.add("knowledge_base", bases)
    writer = AuditWriter(app_sessionmaker)
    writer.start()
    for i, (kind, target) in enumerate((("knowledge_base", "kb1"), ("knowledge_base", "kb2"), ("data_source", "d1"))):
        writer.put(AuditEvent(workspace_id="ws1", actor_type="human", actor_id="alice", action="library.base_update",
                              resource_type=kind, resource_id=target, result="success",
                              occurred_at=T0 + timedelta(days=3, hours=i), detail={"n": 30 + i}))
    await writer.flush()
    await writer.close()
    page = await AuditQuery(app_sessionmaker, names).page("ws1", AuditFilter(since=T0 + timedelta(days=3)))
    assert page.resource_names == {("knowledge_base", "kb1"): "差旅与报销"}
    assert calls == [["kb1", "kb2"]]


async def test_operation_title_of_unnamed_write_routes(client, app_sessionmaker):
    """没登记动作名的写接口（动作名按路由推出，cancel.create）带上接口文档里的中文标题，页面拿它写句子；
    detail 里没记路由的（工具调用、老格式）和文档里已经没有的接口给空"""
    writer = AuditWriter(app_sessionmaker)
    writer.start()
    details = [{"method": "POST", "route": CANCEL}, {"method": "DELETE", "route": "/api/gone/{id}"}, {}]
    for i, detail in enumerate(details):
        writer.put(AuditEvent(workspace_id="ws1", actor_type="human", actor_id="alice", action="cancel.create",
                              result="success", occurred_at=T0 + timedelta(days=3, hours=i), detail={"n": 30 + i, **detail}))
    await writer.flush()
    await writer.close()
    body = (await client.get(URL, params={"since": (T0 + timedelta(days=3)).isoformat()},
                             headers={"x-user": "alice"})).json()
    assert {item["detail"]["n"]: item["operation"] for item in body["items"]} == {30: "取消后台任务", 31: None, 32: None}
