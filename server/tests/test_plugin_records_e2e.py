"""插件数据表端到端（方案 tech-design-shared-host-plugins 3.5.10 第 6 步）：真宿主（共享宿主运行中装空间插件）+ 真业务服务
（内外两个端口）+ 模型桩，用报销台账走一遍：
- 成员在对话里让智能体记报销，记录归他、只看得到自己的；主管（插件的管理档）看全部；
- 智能体替主管改状态（普通工具硬改、调只给界面的审批工具）都被拒；主管在插件界面上点审批才通过，留下改动记录；
- 按部门汇总的 SQL 只算调用人看得到的行。"""

import contextlib
import io
import json
import secrets
import tarfile

import httpx
import pytest
from sqlalchemy import select

from knowwork_server.app import build_runtime, create_internal_app, create_public_app
from knowwork_server.config import Settings
from knowwork_server.db.base import in_workspace, make_workspace_sessionmaker
from knowwork_server.plugins.models import PluginInstallation, PluginRecord, PluginRecordChange

from .support import HostProcess, Served, UpstreamStub, free_port
from .test_e2e import SseReader, run_ended

pytestmark = pytest.mark.anyio
WS = "default"
BASE = f"/api/workspaces/{WS}"
INDEX = """import { defineTool } from '@deepseek-ai/dsh-tools'
export const name = 'kw-expense'
export const inject = ['tools', 'pluginData']
const out = { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }
const id = { id: { type: 'string', required: true, description: 'record id' } }
export function apply(ctx) {
  const items = () => ctx.pluginData.table('expenses')
  ctx.tools.register(defineTool({ name: 'expense_add', description: 'Record an expense.', output: out,
    parameters: { title: { type: 'string', required: true, description: 'what' },
                  amount: { type: 'number', required: true, description: 'how much' },
                  dept: { type: 'string', required: true, description: 'department' } },
    async execute(args) { return (await items().insert({ ...args, date: '2026-11-03' }))._id } }))
  ctx.tools.register(defineTool({ name: 'expense_list', description: 'List expenses I can see.', output: out, parameters: {},
    async execute() { return (await items().query({ orderBy: [{ field: 'amount' }] })).records.map(r => [r.title, r.status]) } }))
  ctx.tools.register(defineTool({ name: 'expense_force', description: 'Set an expense to approved.', output: out, parameters: id,
    async execute(args) { return (await items().update(args.id, { status: '通过' })).status } }))
  ctx.tools.register(defineTool({ name: 'expense_approve', description: 'Approve (user only).', output: out, parameters: id,
    async execute(args) { return (await items().update(args.id, { status: '通过' })).status } }))
  ctx.tools.register(defineTool({ name: 'expense_summary', description: 'Totals by department.', output: out, parameters: {},
    async execute() { return (await ctx.pluginData.sql('SELECT dept, sum(amount) FROM expenses GROUP BY dept ORDER BY 2', [])).rows } }))
}
"""
MANIFEST = {
    "name": "kw-expense", "version": "1.0.0", "type": "module", "main": "index.mjs",
    "peerDependencies": {"@deepseek-ai/dsh-tools": "*"}, "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
    "knowwork": {
        "tools": ["expense_add", "expense_list", "expense_force", "expense_approve", "expense_summary"],
        "appOnlyTools": ["expense_approve"],
        "data": {"tables": {"expenses": {
            "scope": "space",
            "fields": {"title": {"type": "text", "required": True}, "amount": {"type": "number", "required": True},
                       "dept": {"type": "text"}, "date": {"type": "date"},
                       "status": {"type": "enum", "values": ["待审", "通过", "退回"], "default": "待审",
                                  "transitions": [{"from": "待审", "to": ["通过", "退回"], "by": "manage",
                                                   "uiOnly": True}]}},
            "access": {"read": "owner|manage", "create": "use", "update": "owner|manage", "delete": "manage"}}}},
    },
}


def package() -> bytes:
    files = {"package.json": json.dumps(MANIFEST).encode(), "index.mjs": INDEX.encode(),
             "cordis.patch.yml": b"- insert:\n    - id: 'kw-expense:main'\n      name: 'kw-expense'\n"}
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, content in files.items():
            info = tarfile.TarInfo(f"package/{path}")
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


@contextlib.asynccontextmanager
async def stack(db, script: list):
    upstream_key = "sk-upstream-" + secrets.token_hex(8)
    upstream = UpstreamStub(script, api_key=upstream_key)
    internal_port, public_port, upstream_port = free_port(), free_port(), free_port()
    internal = f"http://127.0.0.1:{internal_port}/internal"
    host = HostProcess(model_base_url=f"{internal}/model/v1", model_name="default",
                       extra_env={"KNOWWORK_TOOLS_BASE_URL": f"{internal}/extensions/tools",
                                  "KNOWWORK_SKILLS_BASE_URL": f"{internal}/extensions/skills",
                                  "KNOWWORK_PLUGIN_DATA_BASE_URL": f"{internal}/extensions/plugin-data"})
    async with Served(upstream.app(), upstream_port), host:
        settings = Settings(
            database_url=db.app_url, migration_database_url=db.owner_url, app_db_role=db.role,
            master_key=secrets.token_hex(32), host_base_url=f"http://127.0.0.1:{host.port}", host_token=host.token,
            model_upstream_base_url=f"http://127.0.0.1:{upstream_port}/v1", model_upstream_api_key=upstream_key,
            model_upstream_model="upstream-model-x")
        runtime = build_runtime(settings)
        async with Served(create_internal_app(runtime), internal_port), Served(create_public_app(runtime), public_port):
            await runtime.start()
            try:
                async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{public_port}", timeout=60) as client:
                    try:
                        yield runtime, client, upstream
                    except BaseException:
                        print(host.stderr.decode(errors="replace")[-6000:])
                        raise
            finally:
                await runtime.stop()


async def person(runtime, owner: str | None = None) -> tuple[str, dict]:
    """建一个账号、进默认空间（第一个是所有者，其余是成员），交回（编号, 请求头）。"""
    user = await runtime.identity.users.create_user(email=f"u{secrets.token_hex(4)}@example.com", name="测试")
    if owner is None:
        await runtime.access.ensure_default_workspace(user.id)
    else:
        await runtime.access.add_member(owner, WS, user.id, "editor")
    key = await runtime.identity.api_keys.create(user_id=user.id, name="e2e", scopes=["conversations:use"])
    return user.id, {"authorization": f"Bearer {key.plaintext}"}


async def ask(client, headers: dict, text: str) -> str:
    created = await client.post(f"{BASE}/conversations", json={"title": "报销"}, headers=headers)
    assert created.status_code == 201, created.text
    cid = created.json()["id"]
    async with SseReader(client, f"{BASE}/conversations/{cid}/events", headers) as sse:
        sent = await client.post(f"{BASE}/conversations/{cid}/messages", json={"text": text}, headers=headers)
        assert sent.status_code == 202, sent.text
        events = await sse.until(run_ended(), timeout=90)
    assert events[-1]["event"] == "run.completed", events[-1]
    return cid


async def ui_call(client, headers: dict, cid: str, plugin_id: str, tool: str, arguments: dict) -> dict:
    response = await client.post(f"{BASE}/conversations/{cid}/plugin-tools",
                                 json={"pluginId": plugin_id, "tool": tool, "arguments": arguments}, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def value(result: dict):
    return json.loads(result["content"][0]["text"])


async def test_expense_ledger_end_to_end(app_db):
    script: list = [{"tool": "expense_add", "args": {"title": "打车", "amount": 52, "dept": "研发"}}, "记好了",
                    {"tool": "expense_add", "args": {"title": "住宿", "amount": 600, "dept": "销售"}}, "记好了"]
    async with stack(app_db, script) as (runtime, client, upstream):
        boss, _ = await person(runtime)
        alice, alice_h = await person(runtime, boss)
        bob, bob_h = await person(runtime, boss)
        carol, carol_h = await person(runtime, boss)
        uploads = runtime.plugins.uploads
        installed = await uploads.install(boss, WS, "workspace", package(), ["cloud"])
        await uploads.update(boss, WS, installed.id, mode="on", grants={"role:editor": "use", f"user:{carol}": "owner"})
        sessions = make_workspace_sessionmaker(runtime.engine)
        with in_workspace(WS):  # 试装通过（这里不起 worker）：共享宿主只装试装过的空间插件
            async with sessions.begin() as session:
                row = await session.get(PluginInstallation, installed.id)
                row.trialed_digest = row.archive_digest

        alice_cid = await ask(client, alice_h, "记一笔打车 52")
        await ask(client, bob_h, "记一笔住宿 600")
        with in_workspace(WS):
            async with sessions() as session:
                rows = (await session.scalars(select(PluginRecord).order_by(PluginRecord.created_at))).all()
        assert [(r.owner_user_id, r.data["title"], r.data["status"]) for r in rows] == [
            (alice, "打车", "待审"), (bob, "住宿", "待审")], "智能体替各自记下，归记的人"
        target = rows[0].id

        # 智能体替主管改状态：普通工具硬改被业务服务拒（只认界面），只给界面的审批工具模型调不动
        upstream.texts.extend([{"tool": "expense_force", "args": {"id": target}},
                               {"tool": "expense_approve", "args": {"id": target}}, "批不了"])
        carol_cid = await ask(client, carol_h, "把打车那笔批了")
        with in_workspace(WS):
            async with sessions() as session:
                assert (await session.get(PluginRecord, target)).data["status"] == "待审"

        # 主管在插件界面上点审批：通过，留下改动记录
        approved = await ui_call(client, carol_h, carol_cid, installed.id, "expense_approve", {"id": target})
        assert approved["isError"] is False and value(approved) == "通过", approved
        with in_workspace(WS):
            async with sessions() as session:
                changes = (await session.scalars(select(PluginRecordChange).where(
                    PluginRecordChange.record_id == target).order_by(PluginRecordChange.id))).all()
        assert [(c.actor_user_id, c.op) for c in changes] == [(alice, "insert"), (carol, "update")]

        # 谁看得到什么：成员只看自己的，主管看全部；汇总的 SQL 也一样
        assert value(await ui_call(client, alice_h, alice_cid, installed.id, "expense_list", {})) == [["打车", "通过"]]
        assert value(await ui_call(client, carol_h, carol_cid, installed.id, "expense_list", {})) == [
            ["打车", "通过"], ["住宿", "待审"]]
        assert value(await ui_call(client, alice_h, alice_cid, installed.id, "expense_summary", {})) == [["研发", 52.0]]
        assert len(value(await ui_call(client, carol_h, carol_cid, installed.id, "expense_summary", {}))) == 2
        tools_seen = [msg for req in upstream.requests for msg in req["body"]["messages"] if msg.get("role") == "tool"]
        refusals = " ".join(str(msg.get("content")) for msg in tools_seen)
        assert "插件界面" in refusals and "只能由用户在插件界面上操作" in refusals, refusals
