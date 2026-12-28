"""从 npm 添加插件（空间的、个人的）：清单怎么改、哪些不收；占位、取好登记、升级时原来那一版照常、取不了写明原因；真沙箱取一个真包（要 Docker 和外网，默认不跑）。"""

import io
import json
import os
import tarfile
import uuid
from dataclasses import dataclass

import httpx
import pytest
from fastapi import FastAPI, Header

from knowwork_server.access.service import AccessService
from knowwork_server.auth.principal import Principal
from knowwork_server.jobs import Claim, JobFailure, JobRunner
from knowwork_server.plugins import archive, build_my_uploads_router, build_plugins, build_uploads_router, npm_fetch
from knowwork_server.plugins.archive import ArchiveInvalid, inspect_archive
from knowwork_server.plugins.npm_fetch import NpmFetcher, Refused, Unavailable, check_result, plan
from knowwork_server.plugins.npm_job import NpmJob
from knowwork_server.plugins.service import Invalid
from knowwork_server.plugins.uploads import PluginSettings
from knowwork_server.sandbox.contract import ExecResult, SandboxError, SandboxTooLarge
from knowwork_server.skills.blobstore import LocalBlobStore

pytestmark = pytest.mark.anyio


def pack(files: dict[str, str]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        for path, content in files.items():
            info = tarfile.TarInfo(f"package/{path}")
            info.size = len(content.encode())
            tar.addfile(info, io.BytesIO(content.encode()))
    return buffer.getvalue()


def plugin(name: str = "dsh-demo", version: str = "1.0.0", *, code: str = "export const name = 'x'\n", extra=None,
           **manifest) -> bytes:
    return pack({"package.json": json.dumps({"name": name, "version": version,
                                             "dsh": {"bundle": {"patch": "./cordis.patch.yml"}}, **manifest}),
                 "cordis.patch.yml": f"- insert:\n    - id: main\n      name: '{name}'\n", "index.js": code, **(extra or {})})


def test_official_packages_come_from_the_host_and_the_rest_is_bundled():
    original = plugin(code="import z from '@deepseek-ai/schemastery'\nimport { t } from '@deepseek-ai/dsh-tools'\nimport 'zod'\n",
                      dependencies={"@deepseek-ai/schemastery": "^3.18.4", "zod": "^4.0.0", "ready": "1.0.0"},
                      optionalDependencies={"extra": "^2.0.0"}, devDependencies={"typescript": "^5.0.0"},
                      peerDependencies={"react": "^19.0.0"},
                      extra={"node_modules/ready/package.json": "{}"})
    found = plan(original)
    assert found.manifest["peerDependencies"] == {"@deepseek-ai/schemastery": "^3.18.4", "react": "^19.0.0",
                                                  "@deepseek-ai/dsh-tools": "*"}, "挪过去的、本来有的、代码用了没声明的"
    assert found.install == {"zod": "^4.0.0", "extra": "^2.0.0"}, "包里已经带着的不再取"
    assert "devDependencies" not in found.manifest and "ready" in found.manifest["dependencies"]
    assert found.manifest["bundledDependencies"] == ["extra", "ready", "zod"], "桌面端断网装这份包时不再去取依赖"


@pytest.mark.parametrize(("path", "message"), [
    ("node_modules/better-sqlite3/build/Release/x.node", "原生组件.*better-sqlite3"),
    ("node_modules/a/node_modules/@scope/native/binding.gyp", "原生组件.*@scope/native"),
    ("prebuilds/x.node", "原生组件.*插件自己"),
    ("node_modules/a/node_modules/@deepseek-ai/dsh-tools/index.js", "另带了一份 DSH.*dsh-tools"),
])
def test_what_cannot_be_bundled_is_named(path, message):
    with pytest.raises(Refused, match=message):
        check_result(plugin(extra={path: "x"}))
    check_result(plugin(extra={"node_modules/@deepseek-ai/schemastery/index.js": "x", "node_modules/zod/index.js": "x"}))


@pytest.mark.parametrize(("limits", "refused"), [
    ({"os": ["linux"], "cpu": ["x64"]}, True), ({"os": ["!win32"]}, True), ({"cpu": "arm64"}, True),
    ({"os": ["darwin", "linux", "win32"], "cpu": ["x64", "arm64"]}, False), ({"cpu": ["any"]}, False), ({}, False),
])
def test_dependencies_for_some_systems_only_are_refused(limits, refused):
    data = plugin(extra={"node_modules/@esbuild/linux-x64/package.json": json.dumps(limits),
                         "node_modules/@esbuild/linux-x64/bin/esbuild": "ELF"})
    if refused:
        with pytest.raises(Refused, match="原生组件.*@esbuild/linux-x64"):
            check_result(data)
    else:
        check_result(data)


def test_fetched_archives_are_read_within_the_upload_limits(monkeypatch):
    with pytest.raises(ArchiveInvalid, match="不是完整的"):
        plan(plugin()[:60])
    monkeypatch.setattr(archive, "MAX_UNPACKED_BYTES", 1000)
    with pytest.raises(ArchiveInvalid, match="解开后超过"):
        plan(plugin(extra={"big.txt": "0" * 5000}))
    monkeypatch.setattr(archive, "MAX_ENTRIES", 2)
    with pytest.raises(ArchiveInvalid, match="条目超过"):
        check_result(plugin())


class Shell:
    """扮演沙箱：第一条命令是取原包，第二条是装依赖。"""

    stuck = False

    def __init__(self, *results: ExecResult, files=None) -> None:
        self.results, self.files, self.written, self.destroyed = list(results), files or {}, {}, []
        self.commands: list[list[str]] = []

    async def exec(self, _ws, _session, command, *, timeout_seconds, max_output_bytes):
        self.commands.append(command)
        return self.results.pop(0)

    async def write_file(self, _ws, _session, path, data):
        self.written[path.relative] = data
        return len(data)

    async def read_delivered(self, _ws, _session, path, *, max_bytes):
        if len(self.files[path.relative]) > max_bytes:
            raise SandboxTooLarge("太大")
        return self.files[path.relative]

    async def destroy(self, _ws, session):
        self.destroyed.append(session)
        if self.stuck:
            raise SandboxError("Docker 没有回应")


OK = ExecResult(exit_code=0, stdout="", stderr="")


@pytest.mark.parametrize(("result", "error", "message"), [
    (ExecResult(1, "", "npm error code ETARGET"), Refused, "npm 上没有 dsh-demo 1.0.0"),
    (ExecResult(1, "", "npm error code ENOTFOUND"), Unavailable, "连不上"),
    (ExecResult(-1, "", "", timed_out=True), Unavailable, "超时"),
    (ExecResult(1, "", "npm error code EWEIRD"), Refused, "EWEIRD"),
])
async def test_npm_failures_are_told_apart_and_the_sandbox_is_removed(result, error, message):
    shell = Shell(result)
    with pytest.raises(error, match=message):
        await NpmFetcher(shell, "https://npm.example").fetch("ws", "dsh-demo", "1.0.0")
    assert len(shell.destroyed) == 1


async def test_fetch_passes_names_as_arguments_and_only_takes_exact_versions():
    done = plugin()
    shell = Shell(OK, OK, files={"original.tgz": plugin(dependencies={"zod": "^4.0.0"}), "plugin.tgz": done})
    assert await NpmFetcher(shell, "https://npm.example").fetch("ws", "dsh-demo", "1.0.0") == done
    assert shell.commands[0][4:] == ["dsh-demo@1.0.0", "https://npm.example"]
    assert all("--ignore-scripts" in command[2] for command in shell.commands)
    assert json.loads(shell.written["deps/package.json"])["dependencies"] == {"zod": "^4.0.0"}
    for name, version in (("dsh-demo", "latest"), ("dsh-demo", "^1.0.0"), ("../x", "1.0.0"), ("a;rm", "1.0.0")):
        with pytest.raises(Refused):
            await NpmFetcher(Shell(), "https://npm.example").fetch("ws", name, version)


async def test_a_sandbox_that_cannot_be_removed_does_not_spoil_the_result(monkeypatch):
    shell = Shell(OK, OK, files={"original.tgz": plugin(), "plugin.tgz": plugin()})
    shell.stuck = True
    assert await NpmFetcher(shell, "https://npm.example").fetch("ws", "dsh-demo", "1.0.0") == plugin()
    monkeypatch.setattr(npm_fetch, "MAX_ORIGINAL_BYTES", 10)
    with pytest.raises(Refused, match="插件的包太大"):
        await NpmFetcher(Shell(OK, files={"original.tgz": plugin()}), "https://npm.example").fetch("ws", "dsh-demo", "1.0.0")


class Fetcher:
    def __init__(self) -> None:
        self.answers: dict[str, bytes | Exception] = {}

    async def fetch(self, _ws, name, version):
        answer = self.answers[f"{name}@{version}"]
        if isinstance(answer, Exception):
            raise answer
        return answer


@pytest.fixture
async def env(sessionmaker, tmp_path):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    await access.add_member("boss", ws, "alice", "editor")
    blobs = LocalBlobStore(tmp_path)
    uploads = build_plugins(sessionmaker, access, blobs, npm=True).uploads
    fetcher = Fetcher()
    # 取包任务跑在 worker 里：同 ops/worker.py，那边的权限服务只写库、不判权限（一律答否）
    worker = build_plugins(sessionmaker, AccessService(sessionmaker, mirror=False), blobs, npm=True).uploads
    job = NpmJob(sessionmaker, worker, fetcher)
    runner = JobRunner(sessionmaker, pools={"core": 1})
    job.register(runner)

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    app = FastAPI()
    app.include_router(build_uploads_router(uploads, principal))
    app.include_router(build_my_uploads_router(uploads, principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw",
                                 headers={"x-user": "boss"}) as http:
        yield Env(ws, http, uploads, fetcher, job, runner, sessionmaker)


@dataclass
class Env:
    ws: str
    http: httpx.AsyncClient
    uploads: object
    fetcher: Fetcher
    job: NpmJob
    runner: JobRunner
    sessionmaker: object

    async def add(self, version: str = "1.0.0", **extra) -> httpx.Response:
        return await self.http.post(f"/api/workspaces/{self.ws}/plugins/uploads/npm",
                                    json={"name": "dsh-demo", "version": version, **extra})

    async def row(self) -> dict:
        listed = (await self.http.get(f"/api/workspaces/{self.ws}/plugins/uploads")).json()
        assert listed["npm_available"] is True
        return listed["plugins"][0]


async def test_added_plugin_waits_then_becomes_an_ordinary_upload(env):
    env.fetcher.answers["dsh-demo@1.0.0"] = plugin(code="import 'node:child_process'\n")
    added = await env.add()
    assert added.status_code == 202, added.text
    assert (added.json()["status"], added.json()["fetching"], added.json()["mode"]) == ("checking", True, "off")
    assert (await env.runner.run_once(env.ws)).status == "succeeded"
    row = await env.row()
    assert (row["status"], row["fetching"], row["targets"]) == ("ready", False, ["device"]), "同样按运行条件判放在哪"
    assert row["size"] > 0 and row["source"] == "npm"
    again = await env.add()
    assert again.status_code == 422 and "现在就是" in again.json()["detail"]


async def test_upgrade_keeps_the_working_version_until_the_new_one_is_ready(env):
    env.fetcher.answers["dsh-demo@1.0.0"] = plugin()
    await env.add()
    await env.runner.run_once(env.ws)
    path = f"/api/workspaces/{env.ws}/plugins/uploads/{(await env.row())['id']}"
    assert (await env.http.put(path, json={"mode": "on", "targets": ["device"]})).status_code == 200

    env.fetcher.answers["dsh-demo@2.0.0"] = Refused("带了原生组件：x")
    waiting = (await env.add("2.0.0")).json()
    assert (waiting["version"], waiting["status"], waiting["update"]["status"]) == ("1.0.0", "ready", "checking")
    await env.runner.run_once(env.ws)
    row = await env.row()
    assert (row["version"], row["status"]) == ("1.0.0", "ready") and "原生组件" in row["update"]["reason"]
    assert [item.version for item in await env.uploads.effective(env.ws, "alice", "device")] == ["1.0.0"]

    env.fetcher.answers["dsh-demo@2.0.1"] = plugin(version="2.0.1")
    await env.add("2.0.1")
    await env.runner.run_once(env.ws)
    row = await env.row()
    assert (row["version"], row["update"], row["mode"], row["targets"]) == ("2.0.1", None, "on", ["device"]), "档位、适用于不动"


async def test_failures_are_written_down_and_stale_jobs_are_dropped(env):
    env.fetcher.answers["dsh-demo@1.0.0"] = plugin(version="9.9.9")
    await env.add()
    await env.runner.run_once(env.ws)
    row = await env.row()
    assert row["status"] == "failed" and "和要的不一样" in row["reason"]

    env.fetcher.answers["dsh-demo@1.0.1"] = Unavailable("连不上")
    await env.add("1.0.1")
    assert (await env.runner.run_once(env.ws)).status == "retry"
    claim = Claim(job_id="job_x", workspace_id=env.ws, kind="plugin.npm", subject_id=row["id"],
                  payload={"name": "dsh-demo", "version": "1.0.1"}, tries=3, max_tries=3, token="t")
    async with env.sessionmaker.begin() as session:
        await env.job.give_up(session, claim, JobFailure("npm_unavailable", "连不上", "service"))
    assert "上传打好依赖" in (await env.row())["reason"]

    await env.add("1.0.2")
    path = f"/api/workspaces/{env.ws}/plugins/uploads"
    manual = await env.http.post(path, content=plugin(version="1.0.3"), headers={"content-type": "application/gzip"})
    assert manual.status_code == 201, "等着的时候手工传了一份"
    await env.uploads.fetched("boss", env.ws, row["id"], "1.0.2", plugin(version="1.0.2"), ["device"])
    assert (await env.runner.run_once(env.ws)).status == "succeeded", "还排着的旧任务领到以后什么都不做"
    row = await env.row()
    assert (row["version"], row["source"]) == ("1.0.3", "upload"), "后到的旧结果不覆盖，来源跟着现在这一份"


async def test_a_plugin_deleted_while_being_saved_does_not_come_back(env, monkeypatch):
    env.fetcher.answers["dsh-demo@1.0.0"] = plugin()
    await env.add()
    row = await env.row()
    keep = env.uploads._blobs.put

    async def delete_first(data):
        await env.uploads.remove("boss", env.ws, row["id"])
        return await keep(data)

    monkeypatch.setattr(env.uploads._blobs, "put", delete_first)
    assert (await env.runner.run_once(env.ws)).status == "succeeded"
    listed = (await env.http.get(f"/api/workspaces/{env.ws}/plugins/uploads")).json()
    assert listed["plugins"] == []


async def test_only_admins_add_and_only_exact_versions(env):
    denied = await env.http.post(f"/api/workspaces/{env.ws}/plugins/uploads/npm",
                                 json={"name": "dsh-demo", "version": "1.0.0"}, headers={"x-user": "alice"})
    assert denied.status_code == 403
    assert (await env.add("latest")).status_code == 422
    env.uploads.npm = False
    off = await env.add()
    assert off.status_code == 422 and "会话沙箱" in off.json()["detail"]


class Mine:
    """alice 给自己装"""

    def __init__(self, env) -> None:
        self.env, self.base, self.headers = env, f"/api/workspaces/{env.ws}/me/plugins/uploads", {"x-user": "alice"}

    async def add(self, version: str = "1.0.0", name: str = "dsh-demo") -> httpx.Response:
        return await self.env.http.post(f"{self.base}/npm", json={"name": name, "version": version}, headers=self.headers)

    async def rows(self) -> list[dict]:
        listed = (await self.env.http.get(self.base, headers=self.headers)).json()
        assert listed["npm_available"] is True
        return listed["plugins"]

    async def versions(self) -> list[str]:
        return [item.version for item in await self.env.uploads.effective(self.env.ws, "alice", "device")]


async def test_a_member_adds_a_personal_plugin_and_upgrades_it(env):
    mine = Mine(env)
    env.fetcher.answers |= {"dsh-demo@1.0.0": plugin(), "dsh-demo@1.1.0": Refused("带了原生组件：x"),
                            "dsh-demo@1.2.0": plugin(version="1.2.0")}
    added = await mine.add()
    assert added.status_code == 202, added.text
    assert (added.json()["scope"], added.json()["status"]) == ("personal", "checking")
    assert await mine.versions() == [], "还没取好，不生效"
    assert (await env.runner.run_once(env.ws)).status == "succeeded"
    [row] = await mine.rows()
    assert (row["scope"], row["status"], row["enabled"], row["targets"]) == ("personal", "ready", True, ["device"])
    assert await mine.versions() == ["1.0.0"]
    assert await env.uploads.effective(env.ws, "boss", "device") == (), "只有本人用"
    assert (await mine.add()).status_code == 422, "已经是这一版"

    await mine.add("1.1.0")
    await env.runner.run_once(env.ws)
    [row] = await mine.rows()
    assert "原生组件" in row["update"]["reason"] and await mine.versions() == ["1.0.0"], "没取成，原来那一版照常"
    await mine.add("1.2.0")
    await env.runner.run_once(env.ws)
    [row] = await mine.rows()
    assert row["update"] is None and await mine.versions() == ["1.2.0"]


async def test_personal_npm_plugins_follow_the_same_controls(env):
    mine = Mine(env)

    async def refused(expected: str) -> None:
        answer = await mine.add()
        assert answer.status_code == 422 and expected in answer.json()["detail"], answer.text

    await env.uploads.set_settings("boss", env.ws, PluginSettings(allow_personal=False))
    await refused("没有开放")
    await env.uploads.set_settings("boss", env.ws, PluginSettings(blocked=("dsh-demo",)))
    await refused("禁用了")
    await env.uploads.set_settings("boss", env.ws, PluginSettings())
    stranger = await env.http.post(f"{mine.base}/npm", json={"name": "dsh-demo", "version": "1.0.0"}, headers={"x-user": "eve"})
    assert stranger.status_code == 403
    assert (await mine.add("latest")).status_code == 422

    # 取的这段时间里管理员禁用了：取好也不收
    env.fetcher.answers["dsh-demo@1.0.0"] = plugin()
    assert (await mine.add()).status_code == 202
    await env.uploads.set_settings("boss", env.ws, PluginSettings(blocked=("dsh-demo",)))
    await env.runner.run_once(env.ws)
    [row] = await mine.rows()
    assert row["status"] == "failed" and "禁用了" in row["reason"]

    await env.uploads.set_settings("boss", env.ws, PluginSettings())
    for name in ("dsh-a", "dsh-b", "dsh-c"):
        assert (await mine.add(name=name)).status_code == 202
    await refused("还有几个插件正在从 npm 取")
    waiting = next(item for item in await mine.rows() if item["name"] == "dsh-a")
    with pytest.raises(Invalid, match="还没"):
        await env.uploads.submit("alice", env.ws, waiting["id"])
    await env.uploads.install("boss", env.ws, "workspace", plugin("dsh-shared"))
    assert "空间里已经有" in (await mine.add(name="dsh-shared")).json()["detail"]


@pytest.mark.skipif(not os.environ.get("KNOWWORK_TEST_NPM_REGISTRY"), reason="要 Docker、沙箱镜像和能访问的 npm 软件源")
async def test_real_sandbox_bundles_a_real_plugin_the_same_way_twice():
    from knowwork_server.sandbox import SandboxSettings, build_sandbox

    module = build_sandbox(SandboxSettings(docker_enabled=True, image="knowwork-sandbox:dev"))
    try:
        fetcher = NpmFetcher(module.sandbox, os.environ["KNOWWORK_TEST_NPM_REGISTRY"])
        first, second = [inspect_archive(await fetcher.fetch("ws_test", "dsh-context", "0.98.0")) for _ in range(2)]
        assert first.digest == second.digest and first.name == "dsh-context"
        with pytest.raises(Refused, match="npm 上没有"):
            await fetcher.fetch("ws_test", "dsh-context", "99.0.0")
    finally:
        await module.aclose()
