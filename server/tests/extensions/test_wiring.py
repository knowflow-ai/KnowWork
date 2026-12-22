"""扩展接进业务服务与 worker：启用的挂上路由（公开端口与内部端口各自的）、注册任务；装配报错的只去掉它；
系统信息写明授权与各扩展状态。"""

from importlib.metadata import EntryPoint

import httpx
import pytest

from knowwork_server.access.members import DEFAULT_WORKSPACE_ID
from knowwork_server.app import build_runtime, create_internal_app, create_public_app
from knowwork_server.config import Settings
from knowwork_server.db.migrate import upgrade_to_head
from knowwork_server.extensions import ENTRY_GROUP, discover
from knowwork_server.ops.worker import build_worker
from knowwork_server.storage import namespaced_stores
from knowwork_server.system.info import ExtensionInfo, SystemInfoService

from .test_loader import DEMO, found, verifier

pytestmark = pytest.mark.anyio
BROKEN = EntryPoint("broken", "tests.extensions.demo:BROKEN", ENTRY_GROUP)
BROKEN_INSIDE = EntryPoint("broken-inside", "tests.extensions.demo:BROKEN_INSIDE", ENTRY_GROUP)
PUBLIC_ONLY = EntryPoint("public-only", "tests.extensions.demo:PUBLIC_ONLY", ENTRY_GROUP)
SETTINGS = Settings(master_key="m" * 32, host_token="h" * 32)


async def no_dsh():
    return None


async def test_enabled_extension_routes_are_mounted_and_broken_ones_dropped():
    # broken 的授权模块也是 demo，加载时一样启用，到装配路由时报错才去掉
    runtime = build_runtime(SETTINGS, extensions=discover(found(DEMO, BROKEN, verifier("granting_demo"))))
    try:
        assert [e.name for e in runtime.extensions.active] == ["demo"]
        assert [(s.name, s.reason) for s in runtime.extensions.skipped] == [
            ("broken", "扩展装配失败，详情见业务服务日志")]
        app = create_public_app(runtime)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
            assert (await http.get("/api/demo/ping")).json() == {"pong": True}
        context = runtime.extensions.active[0].contexts[-1]
        assert context.principal("knowledge") is not None and context.access is runtime.access
        # 扩展问「这个人能 @ 哪些」用的就是输入框 @ 菜单那一份，权限判断只有一处
        assert context.mentionables is runtime.mention_sources
    finally:
        await runtime.stop()
    assert runtime.extensions.active[0].closed


async def get(app, path: str) -> httpx.Response:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        return await http.get(path)


async def test_unlicensed_extension_has_no_routes():
    runtime = build_runtime(SETTINGS, extensions=discover(found(DEMO)))
    try:
        assert (await get(create_public_app(runtime), "/api/demo/ping")).status_code == 404
        assert (await get(create_public_app(runtime), "/api/v1/mcp/demo")).status_code == 404
        assert (await get(create_internal_app(runtime), "/internal/demo/ping")).status_code == 404
    finally:
        await runtime.stop()


async def test_internal_routes_go_to_the_internal_port_only():
    """扩展给宿主或自己部署的服务回调用的接口挂在内部端口（网关不转发），对外端口访问不到。"""
    runtime = build_runtime(SETTINGS, extensions=discover(found(DEMO, verifier("granting_demo"))))
    try:
        assert (await get(create_internal_app(runtime), "/internal/demo/ping")).json() == {"internal": True}
        assert (await get(create_public_app(runtime), "/internal/demo/ping")).status_code == 404
        assert (await get(create_internal_app(runtime), "/api/demo/ping")).status_code == 404
    finally:
        await runtime.stop()


async def test_extensions_without_internal_routes_still_load():
    runtime = build_runtime(SETTINGS, extensions=discover(found(PUBLIC_ONLY, verifier("granting_demo"))))
    try:
        assert [e.name for e in runtime.extensions.active] == ["public-only"]
        assert (await get(create_public_app(runtime), "/api/public-only/ping")).json() == {"pong": True}
    finally:
        await runtime.stop()


async def test_failing_internal_setup_drops_the_whole_extension():
    runtime = build_runtime(SETTINGS, extensions=discover(found(BROKEN_INSIDE, verifier("granting_demo"))))
    try:
        assert [(s.name, s.reason) for s in runtime.extensions.skipped] == [
            ("broken-inside", "扩展装配失败，详情见业务服务日志")]
        assert (await get(create_public_app(runtime), "/api/demo/ping")).status_code == 404
        assert (await get(create_internal_app(runtime), "/internal/demo/ping")).status_code == 404
        assert [s.path for s in runtime.mcp_servers] == ["/api/v1/mcp"], "登记过的 MCP 端点一起去掉"
    finally:
        await runtime.stop()


async def test_extension_mcp_endpoint_is_served_under_its_name(fresh_url):
    """扩展登记的 MCP 端点挂在 /api/v1/mcp/<名字>，身份判定同知识检索：要带它的范围、绑定空间、是成员。"""
    await upgrade_to_head(fresh_url)
    runtime = build_runtime(Settings(database_url=fresh_url, master_key="m" * 32, host_token="h" * 32),
                            extensions=discover(found(DEMO, verifier("granting_demo"))))
    try:
        assert await runtime.access.reload()
        owner = await runtime.identity.users.create_user(email="o@example.com", name="所有者", password="p" * 12)
        await runtime.access.ensure_default_workspace(owner.id)
        assert [s.path for s in runtime.mcp_servers] == ["/api/v1/mcp", "/api/v1/mcp/demo"]
        for server in runtime.mcp_servers:
            await server.start()
        app = create_public_app(runtime)

        async def whoami(*scopes, workspace_id=DEFAULT_WORKSPACE_ID):
            headers = {"accept": "application/json, text/event-stream"}
            if scopes:
                issued = await runtime.identity.api_keys.create(user_id=owner.id, name="t", scopes=list(scopes),
                                                                workspace_id=workspace_id)
                headers["authorization"] = f"Bearer {issued.plaintext}"
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
                return await http.post("/api/v1/mcp/demo", headers=headers, json={
                    "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "whoami", "arguments": {}}})

        assert (await whoami()).status_code == 401
        assert (await whoami("knowledge:read")).status_code == 403, "范围不对"
        assert (await whoami("demo:read", workspace_id=None)).status_code == 403, "没绑空间"
        called = await whoami("demo:read")
        assert called.status_code == 200, called.text
        assert called.json()["result"]["structuredContent"] == {"user": owner.id, "workspace": DEFAULT_WORKSPACE_ID}
    finally:
        await runtime.stop()


EDITING = EntryPoint("editing", "tests.extensions.demo:EDITING", ENTRY_GROUP)


async def test_an_extension_can_provide_the_editor_app():
    """扩展的编辑器是整个 ASGI 应用，挂在编辑器端口上（__main__ 起）；公开端口上没有它。"""
    runtime = build_runtime(SETTINGS, extensions=discover(found(EDITING, verifier("granting_demo"))))
    try:
        assert runtime.editor_app is not None
        assert (await get(runtime.editor_app, "/api/anything")).json() == {"editor": True, "path": "/api/anything"}
        assert (await get(create_public_app(runtime), "/api/anything")).status_code == 404
        # 有在线编辑器才可能有附件的工作副本：发消息时才去查
        assert runtime.service._attachments.checks_working_copies
    finally:
        await runtime.stop()


async def test_no_editor_without_an_extension_providing_one():
    runtime = build_runtime(SETTINGS, extensions=discover(found(DEMO, verifier("granting_demo"))))
    try:
        assert runtime.editor_app is None
        assert not runtime.service._attachments.checks_working_copies, "没有编辑器的部署发消息不多查工作副本"
    finally:
        await runtime.stop()


# 开源自带的任务：附件的解析、长附件导读、没发出去的附件到期清理，没答上的问题核对
BUILTIN_JOBS = {"attachment.parse", "attachment.digest", "attachment.expire", "knowledge.answer_check"}


async def test_worker_registers_jobs_of_enabled_extensions():
    worker = build_worker(SETTINGS, extensions=discover(found(DEMO, verifier("granting_demo"))))
    try:
        assert {kind.name for kind in worker.runner.kinds} == {*BUILTIN_JOBS, "demo.ping"}
    finally:
        await worker.aclose()
    plain = build_worker(SETTINGS, extensions=discover(found(DEMO)))
    try:
        assert {kind.name for kind in plain.runner.kinds} == BUILTIN_JOBS
    finally:
        await plain.aclose()


async def test_system_info_reports_license_and_extensions(sessionmaker):
    extensions = discover(found(DEMO, verifier("granting_other")))
    info = await SystemInfoService("0.0.1", sessionmaker, no_dsh, extensions).info()
    assert info.license == "授权有效"
    assert info.extensions == (ExtensionInfo("demo", False, "授权里没有「demo」模块"),)


def test_extensions_get_their_own_storage_namespaces(tmp_path):
    settings = Settings(master_key="m" * 32, host_token="h" * 32, blob_dir=str(tmp_path))
    assert namespaced_stores(settings, "library")("ws1", "kb_1") is not None
    for taken in ("session-files", "sha256", "Bad", "x", "../up"):
        with pytest.raises(ValueError):
            namespaced_stores(settings, taken)


async def test_extensions_share_the_one_office_runtime(monkeypatch, tmp_path):
    """一人一个 Office 容器在业务服务里只建一份：格式转换用它，扩展的在线编辑经上下文拿到同一份，不另建一个池。"""
    monkeypatch.delenv("KNOWWORK_OFFICE_IMAGE", raising=False)
    runtime = build_runtime(SETTINGS, extensions=discover(found(DEMO, verifier("granting_demo"))))
    try:
        assert runtime.office is None
        assert runtime.extensions.active[0].contexts[-1].office is None
    finally:
        await runtime.stop()

    monkeypatch.setenv("KNOWWORK_OFFICE_UPSTREAM_MCP_URL", "http://127.0.0.1:3193/mcp")
    monkeypatch.setenv("KNOWWORK_OFFICE_FILES_ROOT", str(tmp_path))
    runtime = build_runtime(SETTINGS, extensions=discover(found(DEMO, verifier("granting_demo"))))
    try:
        assert runtime.office is not None
        assert runtime.extensions.active[0].contexts[-1].office is runtime.office
    finally:
        await runtime.stop()
