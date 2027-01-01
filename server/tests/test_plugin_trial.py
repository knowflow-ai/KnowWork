"""试装空间插件：开了试装时上传先是「检查中」，worker 起一次性宿主试装，结果写回（通过的记下新增的工具，没通过的写
原因，都不生效直到通过）；个人插件只给本机用，不试装；试装判定的规则；真起宿主进程试一个好插件、一个激活就报错的、一个导入不了的。"""

import gzip
import io
import json
import tarfile
import uuid

import httpx
import pytest
from fastapi import FastAPI, Header

from knowwork_server.access.service import AccessService
from knowwork_server.auth.principal import Principal
from knowwork_server.db.base import in_workspace
from knowwork_server.hosts import HostPlugin, ProcessLauncher
from knowwork_server.hosts.trial import PluginTrial, TrialResult, TrialUnavailable, judge
from knowwork_server.jobs import Claim, JobFailure, JobRunner
from knowwork_server.kernel.host_client import PluginEntry, PluginInventory
from knowwork_server.plugins import build_my_uploads_router, build_plugins, build_uploads_router
from knowwork_server.plugins.models import PluginInstallation
from knowwork_server.plugins.trial_job import TrialJob
from knowwork_server.skills.blobstore import LocalBlobStore

from .support import NODE_BIN, RUNTIME_HOST

pytestmark = pytest.mark.anyio


def archive(name: str = "kw-demo-trial", *, apply: str | None = None, imports: str = "",
            knowwork: dict | None = None) -> bytes:
    """一个插件包：配置补丁插一行自己，apply 里登记一个工具（或者给的别的代码）。官方包写成 peerDependencies。"""
    body = apply if apply is not None else """  ctx.tools.register(defineTool({
    name: 'demo_trial_echo',
    description: 'Echo the text back (test plugin).',
    parameters: { text: { type: 'string', required: true, description: 'text' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return 'echo: ' + args.text },
  }))"""
    files = {
        "package.json": json.dumps({"name": name, "version": "1.0.0", "type": "module", "main": "index.mjs",
                                    "description": "试装用的插件",
                                    "peerDependencies": {"@deepseek-ai/dsh-tools": "*"},
                                    "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
                                    **({"knowwork": knowwork} if knowwork is not None else {})}),
        "cordis.patch.yml": f"- insert:\n    - id: trial-probe\n      name: '{name}'\n",
        "index.mjs": f"""import {{ defineTool }} from '@deepseek-ai/dsh-tools'
{imports}
export const name = '{name}'
export const inject = ['tools']
export function apply(ctx) {{
{body}
}}
""",
    }
    # gzip 头里默认写当前时间（秒），两次调用跨过一秒字节就不同、摘要跟着变；固定成 0，同样的内容打出同样的包
    buffer = io.BytesIO()
    with gzip.GzipFile(fileobj=buffer, mode="wb", mtime=0) as packed, tarfile.open(fileobj=packed, mode="w") as tar:
        for path, content in files.items():
            data = content.encode()
            info = tarfile.TarInfo(f"package/{path}")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


# ---- 判定 ----

def inventory(*entries: PluginEntry, tools: tuple[str, ...] = ()) -> PluginInventory:
    return PluginInventory(entries=entries, tools=tools)


def test_judge_needs_every_enabled_component_active_and_reports_new_tools():
    base = frozenset({"bash", "read"})
    ok = judge(inventory(PluginEntry("a", "kw-x", True, "active"), PluginEntry("b", "kw-x/extra", False, None),
                         tools=("bash", "read", "x_one", "x_two")), "", ["kw-x", "kw-x/extra"], base)
    assert ok == TrialResult(True, "", ("x_one", "x_two")), "关着的组件不要求激活；比基线多出来的是新增的工具"

    failed = judge(inventory(PluginEntry("a", "kw-x", True, "failed", "boom")), "", ["kw-x"], base)
    assert not failed.ok and failed.reason == "kw-x 激活失败：boom"

    logs = "\x1b[31m[E] loader\x1b[0m Cannot find package 'left-pad' imported from /plugins/kw-x/index.mjs\nother"
    missing = judge(inventory(PluginEntry("a", "kw-x", True, None)), logs, ["kw-x"], base)
    assert not missing.ok and "kw-x 没有加载起来：[E] loader Cannot find package 'left-pad'" in missing.reason, \
        "导入不了的原因从日志里找、去掉终端颜色"

    absent = judge(inventory(PluginEntry("a", "other", True, "active")), "", ["kw-x"], base)
    assert not absent.ok and "找不到这个插件的组件" in absent.reason


def test_waiting_for_a_missing_service_is_told_apart_from_a_broken_plugin():
    idle, broken = PluginEntry("a", "kw-x", True, "pending"), PluginEntry("b", "kw-x/b", True, "failed", "boom")
    waiting = judge(inventory(idle), "", ["kw-x"], frozenset())
    assert not waiting.ok and waiting.waiting
    assert not judge(inventory(idle, broken), "", ["kw-x", "kw-x/b"], frozenset()).waiting, "有一个真坏了就不算在等"
    assert not judge(inventory(PluginEntry("a", "kw-x", True, None)), "", ["kw-x"], frozenset()).waiting


# ---- 上传、排任务、写回 ----

class FakeTrial:
    def __init__(self, result: TrialResult | Exception) -> None:
        self.result, self.calls = result, []

    async def run(self, label, plugin: HostPlugin, modules, service=""):
        self.calls.append((label, plugin.name, modules, len(await plugin.load())))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


@pytest.fixture
async def env(sessionmaker, tmp_path):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    await access.add_member("boss", ws, "alice", "editor")
    blobs = LocalBlobStore(tmp_path)
    plugins = build_plugins(sessionmaker, access, blobs, cloud=True)

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    app = FastAPI()
    app.include_router(build_my_uploads_router(plugins.uploads, principal))
    app.include_router(build_uploads_router(plugins.uploads, principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield ws, http, plugins.uploads, blobs, sessionmaker


def runner_with(sessionmaker, blobs, trial) -> JobRunner:
    runner = JobRunner(sessionmaker, pools={"core": 1})
    TrialJob(sessionmaker, blobs, trial).register(runner)
    return runner


async def uploads_row(sessionmaker, ws: str, plugin_id: str) -> PluginInstallation:
    with in_workspace(ws):
        async with sessionmaker() as session:
            return await session.get(PluginInstallation, plugin_id)


async def upload(http, ws, data: bytes) -> dict:
    """空间插件：管理员上传、默认安装（要试装的是进共享宿主的空间插件；个人插件只给本机用，不试装）。"""
    response = await http.post(f"/api/workspaces/{ws}/plugins/uploads", content=data,
                               headers={"x-user": "boss", "content-type": "application/gzip"})
    assert response.status_code == 201, response.text
    plugin = response.json()
    switched = await http.put(f"/api/workspaces/{ws}/plugins/uploads/{plugin['id']}", json={"mode": "on"},
                              headers={"x-user": "boss"})
    assert switched.status_code == 200, switched.text
    return plugin


async def test_device_only_plugins_may_wait_for_desktop_services_but_stay_out_of_the_shared_host(env):
    ws, http, uploads, blobs, sessionmaker = env
    waiting = FakeTrial(TrialResult(False, "kw-demo-trial 一直没有就绪（pending）", (), waiting=True))
    first = await upload(http, ws, archive())
    path = f"/api/workspaces/{ws}/plugins/uploads/{first['id']}"
    admin = {"x-user": "boss"}
    assert (await http.put(path, json={"targets": ["device"]}, headers=admin)).status_code == 200
    await runner_with(sessionmaker, blobs, waiting).run_once(ws)
    row = await uploads_row(sessionmaker, ws, first["id"])
    assert (row.status, row.trialed_digest) == ("ready", None)
    assert [item.name for item in await uploads.effective(ws, "alice", "device")] == ["kw-demo-trial"]
    refused = await http.put(path, json={"targets": ["cloud", "device"]}, headers=admin)
    assert refused.status_code == 422 and "没有在服务端试装通过" in refused.json()["detail"]
    assert await uploads.effective(ws, "alice", "cloud") == ()


async def test_cloud_plugins_still_fail_when_they_never_get_ready(env):
    ws, http, _uploads, blobs, sessionmaker = env
    first = await upload(http, ws, archive())
    waiting = FakeTrial(TrialResult(False, "kw-demo-trial 一直没有就绪（pending）", (), waiting=True))
    await runner_with(sessionmaker, blobs, waiting).run_once(ws)
    assert (await uploads_row(sessionmaker, ws, first["id"])).status == "failed"


async def test_uploads_are_checked_before_they_take_effect(env):
    ws, http, uploads, blobs, sessionmaker = env
    uploaded = await upload(http, ws, archive())
    assert uploaded["status"] == "checking"
    assert await uploads.effective(ws, "alice", "cloud") == (), "检查中的不生效"

    trial = FakeTrial(TrialResult(True, "", ("demo_trial_echo",)))
    assert (await runner_with(sessionmaker, blobs, trial).run_once(ws)).status == "succeeded"
    assert trial.calls == [(uploaded["id"].removeprefix("pi_")[:16], "kw-demo-trial", ("kw-demo-trial",),
                            len(archive()))]
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()
    assert mine["plugins"][0]["status"] == "ready" and mine["plugins"][0]["tools"] == ["demo_trial_echo"]
    assert [item.name for item in await uploads.effective(ws, "alice", "cloud")] == ["kw-demo-trial"]


async def test_declared_tools_must_really_be_registered(env):
    ws, http, _uploads, blobs, sessionmaker = env
    await upload(http, ws, archive(knowwork={"tools": ["demo_trial_echo", "demo_trial_missing"]}))
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",)))).run_once(ws)
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()["plugins"][0]
    assert mine["status"] == "failed" and "demo_trial_missing" in mine["reason"], mine

    await upload(http, ws, archive(knowwork={"tools": ["demo_trial_echo"]}))
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",)))).run_once(ws)
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()["plugins"][0]
    assert mine["status"] == "ready", "清单里的工具都登记了就通过"


async def test_a_rejected_plugin_stays_off_with_the_reason(env):
    ws, http, uploads, blobs, sessionmaker = env
    await upload(http, ws, archive())
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(False, "kw-demo-trial 激活失败：boom"))).run_once(ws)
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()
    assert (mine["plugins"][0]["status"], mine["plugins"][0]["reason"]) == ("failed", "kw-demo-trial 激活失败：boom")
    assert await uploads.effective(ws, "alice", "device") == (), "没通过的哪边都不生效"


async def test_a_result_for_a_replaced_archive_is_dropped(env):
    ws, http, _, blobs, sessionmaker = env
    await upload(http, ws, archive())
    second = await upload(http, ws, archive(apply="  // 第二版\n"))  # 同名再传：换了包，前一条任务合并成这一条
    trial = FakeTrial(TrialResult(True, "", ()))
    await runner_with(sessionmaker, blobs, trial).run_once(ws)
    assert len(trial.calls) == 1 and trial.calls[0][3] == len(archive(apply="  // 第二版\n")), "试的是新包"
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()
    assert mine["plugins"][0]["id"] == second["id"] and mine["plugins"][0]["status"] == "ready"


async def test_upgrading_a_working_plugin_keeps_the_old_version_until_the_new_one_passes(env):
    ws, http, uploads, blobs, sessionmaker = env
    first = await upload(http, ws, archive())
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",)))).run_once(ws)
    old_digest = (await uploads_row(sessionmaker, ws, first["id"])).archive_digest

    second = await upload(http, ws, archive(apply="  // 第二版\n"))
    assert second["id"] == first["id"] and second["status"] == "ready", "原来那一版照常可用"
    assert second["update"] == {"version": "1.0.0", "status": "checking", "reason": ""}
    assert [item.digest for item in await uploads.effective(ws, "alice", "cloud")] == [old_digest], "生效的还是原来那份"

    trial = FakeTrial(TrialResult(True, "", ("demo_trial_new",)))
    await runner_with(sessionmaker, blobs, trial).run_once(ws)
    assert trial.calls[0][3] == len(archive(apply="  // 第二版\n")), "试的是新包"
    row = await uploads_row(sessionmaker, ws, first["id"])
    assert row.pending is None and row.status == "ready" and row.tool_names == ["demo_trial_new"]
    assert row.archive_digest != old_digest, "通过了换上新包"
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()
    assert mine["plugins"][0]["update"] is None


async def test_a_failed_upgrade_leaves_the_working_version_and_says_why(env):
    ws, http, uploads, blobs, sessionmaker = env
    first = await upload(http, ws, archive())
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",)))).run_once(ws)
    old_digest = (await uploads_row(sessionmaker, ws, first["id"])).archive_digest
    await upload(http, ws, archive(apply="  // 改坏了\n"))
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(False, "激活失败：boom"))).run_once(ws)
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()["plugins"][0]
    assert (mine["status"], mine["tools"]) == ("ready", ["demo_trial_echo"]), "原来那一版照常可用"
    assert mine["update"] == {"version": "1.0.0", "status": "failed", "reason": "激活失败：boom"}
    assert [item.digest for item in await uploads.effective(ws, "alice", "cloud")] == [old_digest]

    # 同一份好包再传一次：什么都不变，也不排试装
    again = await upload(http, ws, archive())
    assert again["update"]["status"] == "failed" and (await uploads_row(sessionmaker, ws, first["id"])).archive_digest == old_digest


async def test_an_unavailable_trial_retries_then_gives_up_with_a_reason(env):
    ws, http, _, blobs, sessionmaker = env
    await upload(http, ws, archive())
    job = TrialJob(sessionmaker, blobs, FakeTrial(TrialUnavailable("宿主起不来")))
    runner = JobRunner(sessionmaker, pools={"core": 1})
    job.register(runner)
    assert (await runner.run_once(ws)).status == "retry"
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()
    row = mine["plugins"][0]
    assert row["status"] == "checking", "等重试时还是检查中"

    digest = (await uploads_row(sessionmaker, ws, row["id"])).archive_digest
    claim = Claim(job_id="job_x", workspace_id=ws, kind="plugin.trial", subject_id=row["id"],
                  payload={"digest": digest}, tries=3, max_tries=3, token="t")
    async with sessionmaker.begin() as session:
        await job.give_up(session, claim, JobFailure("trial_unavailable", "试装用的宿主起不来", "service"))
    mine = (await http.get(f"/api/workspaces/{ws}/me/plugins/uploads", headers={"x-user": "alice"})).json()
    assert mine["plugins"][0]["status"] == "failed" and "没能试装" in mine["plugins"][0]["reason"]


async def test_only_trialed_workspace_plugins_go_to_the_shared_host(env):
    """进共享宿主的只有试装通过的那份包的空间插件（方案 tech-design-shared-host-plugins §3.1、§3.3）：个人插件、检查中的、
    没试装过的（以前没开试装时传的）、只给本机用的都不进；升级时新包没通过前，进的还是原来试装过的那份。"""
    ws, http, uploads, blobs, sessionmaker = env
    shared = await uploads.install("boss", ws, "workspace", archive("kw-shared-desk"), ["cloud", "device"])
    await uploads.update("boss", ws, shared.id, mode="on")
    personal = (await http.post(f"/api/workspaces/{ws}/me/plugins/uploads", content=archive(),
                                headers={"x-user": "alice", "content-type": "application/gzip"})).json()
    assert (personal["scope"], personal["status"], personal["targets"]) == ("personal", "ready", ["device"]), \
        "个人插件只给本机用，不试装"
    assert await uploads.shared_for(ws, "alice") == (), "检查中的不进"
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",)))).run_once(ws)
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",)))).run_once(ws)
    row = await uploads_row(sessionmaker, ws, shared.id)
    assert row.trialed_digest == row.archive_digest, "记下试装通过的是哪份包"
    assert [(item.name, item.digest) for item in await uploads.shared_for(ws, "alice")] == [
        ("kw-shared-desk", row.archive_digest)], "个人插件不进共享宿主"

    # 升级：新包还在检查时，进的还是原来那份
    old = row.archive_digest
    await uploads.install("boss", ws, "workspace", archive("kw-shared-desk", apply="  // 第二版\n"), ["cloud"])
    assert [item.digest for item in await uploads.shared_for(ws, "alice")] == [old]
    await runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",)))).run_once(ws)
    row = await uploads_row(sessionmaker, ws, shared.id)
    assert row.archive_digest != old and row.trialed_digest == row.archive_digest
    assert [item.digest for item in await uploads.shared_for(ws, "alice")] == [row.archive_digest]

    # 没试装过的（直接写成可用，同以前没开试装时传的）不进
    with in_workspace(ws):
        async with sessionmaker.begin() as session:
            stored = await session.get(PluginInstallation, shared.id)
            stored.trialed_digest = None
    assert await uploads.shared_for(ws, "alice") == ()


async def test_without_trial_nothing_is_queued(sessionmaker, tmp_path):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    uploads = build_plugins(sessionmaker, access, LocalBlobStore(tmp_path)).uploads
    installed = await uploads.install("boss", ws, "personal", archive(), ["device"])
    assert installed.status == "ready", "个人插件只给本机用、没开试装也一样：不试装，直接给桌面端用"
    runner = runner_with(sessionmaker, LocalBlobStore(tmp_path), FakeTrial(TrialResult(True)))
    assert await runner.run_once(ws) is None


# ---- 真起宿主进程试装 ----

async def test_real_trials_report_tools_activation_errors_and_import_failures(tmp_path, monkeypatch):
    monkeypatch.setenv("KNOWWORK_HOST_LEASE_ENABLED", "true")
    monkeypatch.setenv("KNOWWORK_HOST_STORAGE_BASE_URL", "http://127.0.0.1:1/internal/host/v1")
    monkeypatch.setenv("KNOWWORK_HOST_CREDENTIALS_BASE_URL", "http://127.0.0.1:1/internal/host/v1")
    launcher = ProcessLauncher(runtime_dir=RUNTIME_HOST, root=tmp_path, node_bin=str(NODE_BIN),
                               env={"KNOWWORK_MODEL": "deepseek-chat", "KNOWWORK_MODEL_BASE_URL": "http://127.0.0.1:1/x"})
    trial = PluginTrial(launcher)

    def plugin(data: bytes, digest: str) -> HostPlugin:
        async def load() -> bytes:
            return data

        return HostPlugin(name="kw-demo-trial", digest=digest, load=load)

    good = await trial.run("good", plugin(archive(), "1" * 64), ["kw-demo-trial"])
    assert good == TrialResult(True, "", ("demo_trial_echo",)), "基线里没有的工具就是它新增的"

    throws = await trial.run("throws", plugin(archive(apply="  throw new Error('配置不对')"), "2" * 64),
                             ["kw-demo-trial"])
    assert not throws.ok and throws.reason == "kw-demo-trial 激活失败：配置不对"

    missing = await trial.run("missing", plugin(archive(imports="import 'left-pad-not-here'"), "3" * 64),
                              ["kw-demo-trial"])
    assert not missing.ok and "left-pad-not-here" in missing.reason, missing.reason

    assert not (tmp_path / "trials").exists() or not any((tmp_path / "trials").iterdir()), "试装的主目录用完就删"
    assert not (tmp_path / "homes").exists(), "不碰任何人的持久目录"


async def test_historical_plugin_can_be_trialed_without_interrupting_desktop(env):
    ws, http, uploads, blobs, sessionmaker = env
    uploads.cloud = False
    first = await upload(http, ws, archive())
    plugin_id = first["id"]
    await uploads.update("boss", ws, plugin_id, pinned=True, category="效率")
    path = f"/api/workspaces/{ws}/plugins/uploads/{plugin_id}/trial"
    boss = {"x-user": "boss"}
    assert first["status"] == "ready" and first["trial_passed"] is False
    assert (await http.post(path, headers=boss)).status_code == 422
    uploads.cloud = True
    assert (await http.post(path, headers={"x-user": "alice"})).status_code == 403
    response = await http.post(path, headers=boss)
    assert response.status_code == 202, response.text
    assert response.json()["update"]["retrial"] is True
    assert (await http.post(path, headers=boss)).status_code == 422
    assert not await uploads.cloud_rows(ws, "alice")
    assert len(await uploads.effective_rows(ws, "alice", "device")) == 1

    trial = FakeTrial(TrialResult(False, "缺少依赖"))
    runner = runner_with(sessionmaker, blobs, trial)
    await runner.run_once(ws)
    failed, = (await uploads.workspace_list("boss", ws))[0]
    assert failed.status == "ready" and not failed.trial_passed
    assert failed.update["reason"] == "缺少依赖" and failed.update["retrial"]
    assert not await uploads.cloud_rows(ws, "alice")
    assert len(await uploads.effective_rows(ws, "alice", "device")) == 1

    trial.result = TrialResult(True, "", ("demo_trial_echo",))
    assert (await http.post(path, headers=boss)).status_code == 202
    await runner.run_once(ws)
    ready, = (await uploads.workspace_list("boss", ws))[0]
    assert ready.trial_passed and ready.update is None
    assert (ready.id, ready.pinned, ready.category, ready.mode) == (plugin_id, True, "效率", "on")
    assert (await uploads.mine("alice", ws))[0].trial_passed
    assert len(await uploads.cloud_rows(ws, "alice")) == 1
    assert (await http.post(path, headers=boss)).status_code == 422
    assert await runner.run_once(ws) is None


async def test_reupload_only_retries_an_unverified_digest_once(env):
    ws, http, uploads, blobs, sessionmaker = env
    uploads.cloud = False
    data = archive()
    first = await upload(http, ws, data)
    uploads.cloud = True
    for _ in range(2):
        pending = await upload(http, ws, data)
        assert pending["id"] == first["id"] and pending["update"]["retrial"]
    runner = runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",))))
    assert (await runner.run_once(ws)).status == "succeeded"
    assert (await upload(http, ws, data))["trial_passed"]
    assert await runner.run_once(ws) is None


async def test_retrial_cannot_publish_personal_or_device_only_or_replace_a_pending_upgrade(env):
    ws, http, uploads, blobs, sessionmaker = env
    uploads.cloud = False
    own = await uploads.install("alice", ws, "personal", archive("personal-only"))
    desk = await uploads.install("boss", ws, "workspace", archive("device-only"), ["device"])
    current = await uploads.install("boss", ws, "workspace", archive())
    uploads.cloud = True
    await uploads.install("boss", ws, "workspace", archive(apply="  // 新包\n"))
    before = (await uploads_row(sessionmaker, ws, current.id)).pending
    for item in (own, desk, current):
        response = await http.post(f"/api/workspaces/{ws}/plugins/uploads/{item.id}/trial", headers={"x-user": "boss"})
        assert response.status_code == 422
    assert (await uploads_row(sessionmaker, ws, current.id)).pending == before
    runner = runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True)))
    assert (await runner.run_once(ws)).status == "succeeded"
    assert await runner.run_once(ws) is None


async def test_retrial_can_add_cloud_only_after_explicit_confirmation_and_success(env):
    ws, http, uploads, blobs, sessionmaker = env
    uploads.cloud = False
    current = await uploads.install("boss", ws, "workspace", archive(), ["device"])
    await uploads.update("boss", ws, current.id, mode="on")
    blocked = await uploads.install("boss", ws, "workspace",
                                    archive("local-tools", imports="import { spawn } from 'node:child_process'\n"),
                                    ["device"])
    uploads.cloud = True
    url = f"/api/workspaces/{ws}/plugins/uploads/"
    boss = {"x-user": "boss"}
    assert (await http.post(f"{url}{blocked.id}/trial?enable_cloud=true", headers=boss)).status_code == 422
    path = f"{url}{current.id}/trial"
    assert (await http.post(path, headers=boss)).status_code == 422
    assert (await http.post(path + "?enable_cloud=true", headers=boss)).status_code == 202
    assert (await uploads_row(sessionmaker, ws, current.id)).targets == ["device"]
    runner = runner_with(sessionmaker, blobs, FakeTrial(TrialResult(True, "", ("demo_trial_echo",))))
    await runner.run_once(ws)
    assert (await uploads_row(sessionmaker, ws, current.id)).targets == ["cloud", "device"]
    assert len(await uploads.cloud_rows(ws, "alice")) == 1


async def test_failed_initial_trial_can_be_retried_by_admin(env):
    ws, http, uploads, blobs, sessionmaker = env
    current = await upload(http, ws, archive())
    trial = FakeTrial(TrialResult(False, "启动失败"))
    runner = runner_with(sessionmaker, blobs, trial)
    await runner.run_once(ws)
    assert (await uploads_row(sessionmaker, ws, current["id"])).status == "failed"
    trial.result = TrialResult(True, "", ("demo_trial_echo",))
    retry = await uploads.retrial("boss", ws, current["id"])
    assert retry.status == "checking"
    await runner.run_once(ws)
    assert len(await uploads.cloud_rows(ws, "alice")) == 1
