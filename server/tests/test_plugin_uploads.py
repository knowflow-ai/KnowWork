"""上传的插件：压缩包检查、空间插件的档与给谁用、个人插件与管控开关、每个人生效的清单。"""

import io
import json
import tarfile
import uuid
import zipfile

import httpx
import pytest
from fastapi import FastAPI, Header
from sqlalchemy import func, select

from knowwork_server.access.service import AccessService
from knowwork_server.auth.principal import Principal
from knowwork_server.db.base import in_workspace
from knowwork_server.plugins import build_my_uploads_router, build_plugins, build_uploads_router
from knowwork_server.plugins.archive import ArchiveInvalid, inspect_archive
from knowwork_server.plugins.data import PluginData, effective_names
from knowwork_server.plugins.models import PluginDatum, PluginRecord, PluginRecordChange
from knowwork_server.plugins.records import Records
from knowwork_server.plugins.uploads import Invalid
from knowwork_server.skills.blobstore import LocalBlobStore

pytestmark = pytest.mark.anyio
GZIP = {"content-type": "application/gzip"}


def tgz(name="kw-demo-notes", version="1.0.0", *, code="export const name = 'x'\n", manifest=None, extra=None,
        root="package") -> bytes:
    """造一个插件包：package.json、配置补丁、一份代码；extra 是另外要放的（路径 → 内容或 TarInfo）。"""
    files = {
        "package.json": json.dumps(manifest if manifest is not None else {
            "name": name, "version": version, "description": "演示插件",
            "dsh": {"bundle": {"patch": "./cordis.patch.yml"}}}).encode(),
        # 照真插件的写法（模板 templates/panel/cordis.patch.yml）：插入一行，加载本包自己的代码
        "cordis.patch.yml": f"- insert:\n    - id: '{name}:main'\n      name: '{name}'\n".encode(),
        "index.mjs": code.encode(),
        **(extra or {}),
    }
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, content in files.items():
            if isinstance(content, tarfile.TarInfo):
                archive.addfile(content)
                continue
            info = tarfile.TarInfo(f"{root}/{path}" if root else path)
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


@pytest.mark.parametrize(("code", "row"), [
    ("import './lib/client.js'\n", "x"), ("const run = require('./lib/client')\n", "x"),
    ("await import('x/client')\n", "x"), ("export const name = 'x'\n", "x/client")])
def test_page_code_that_also_runs_in_the_host_is_scanned_as_host_code(code, row):
    """页面入口只在浏览器里跑时，里面的写法不算宿主能力；宿主代码引用它、或配置补丁直接加载它，就会在宿主里跑，要照实列给审核的人。"""
    manifest = {"name": "x", "version": "1.0.0", "exports": {".": "./index.mjs", "./client": "./lib/client.js"},
                "dsh": {"bundle": {"patch": "./cordis.patch.yml"}, "client": {}}}

    def found(host: str, module: str) -> tuple[str, ...]:
        patch = f"- insert:\n    - id: a\n      name: 'x'\n    - id: b\n      name: '{module}'\n"
        return inspect_archive(tgz(manifest=manifest, code=host, extra={
            "cordis.patch.yml": patch.encode(), "lib/client.js": b"import { exec } from 'child_process'\n"})).capabilities

    assert found("export const name = 'x'\n", "x") == ()
    assert found(code, row) == ("process",)


def test_patch_must_load_the_plugin_itself():
    """照官方 Creator 装包时的规矩：补丁至少插入一行（不然什么都不加载）；声明了工具或界面的插件，要有一行加载本包自己的代码。
    出过：智能体把补丁编成 cordis: plugins: 的样子、行的 name 写成标题，装上了插件代码却从来没加载，工具一个都调不到。"""
    made = {"name": "kw-made-x", "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
            "knowwork": {"tools": ["x_list"]}}

    def with_patch(patch: str, manifest: dict = made) -> bytes:
        return tgz("kw-made-x", manifest=manifest, extra={"cordis.patch.yml": patch.encode()})

    invented = "cordis:\n  plugins:\n    - id: 'kw-made-x:main'\n      name: 'Word 文档对比'\n"
    with pytest.raises(ArchiveInvalid, match="没有插入") as caught:
        inspect_archive(with_patch(invented))
    assert caught.value.code == "no_rows"
    with pytest.raises(ArchiveInvalid, match="name.*kw-made-x") as titled:
        inspect_archive(with_patch("- insert:\n    - id: 'kw-made-x:main'\n      name: 'Word 文档对比'\n"))
    assert titled.value.code == "no_own_row"
    assert inspect_archive(with_patch("- insert:\n    - id: 'kw-made-x:main'\n      name: 'kw-made-x'\n")).name == "kw-made-x"
    config_only = {"name": "kw-mcp-docs", "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}}}
    assert inspect_archive(tgz("kw-mcp-docs", manifest=config_only, extra={
        "cordis.patch.yml": b"- insert:\n    - id: docs-mcp\n      name: '@deepseek-ai/dsh-mcp'\n"})).name == "kw-mcp-docs", \
        "只装官方包的配置包（接 MCP 这类）不用有自己的行"


def test_inspect_reads_identity_and_scans_own_code_only():
    code = ("import { readFile } from 'node:fs/promises'\nimport { spawn } from 'child_process'\n"
            "const key = process.env.SECRET\nctx.on('llm/stream', () => {})\n")
    vendored = b"fetch('https://example.com')\n"
    found = inspect_archive(tgz(code=code, extra={"node_modules/dep/index.js": vendored}))
    assert (found.name, found.version, found.description) == ("kw-demo-notes", "1.0.0", "演示插件")
    assert found.capabilities == ("fs", "process", "env", "llm-stream"), "带的依赖里的 fetch 不算插件自己的"
    assert len(found.digest) == 64 and found.size > 0
    assert inspect_archive(tgz(code="await fetch('https://example.com')\n")).capabilities == ("network",)
    uses_agent = ("await ctx.tools.execute({ calls, signal: exec.signal, agent: exec.agent })\n"
                  "await ctx.subagents.startActivation({ provider: 'spawn', parent: exec.agent })\n")
    assert inspect_archive(tgz(code=uses_agent)).capabilities == ("agent-tools", "subagents"), "用对话里的能力也列给审批的人看"
    assert inspect_archive(tgz(name="@acme/notes")).name == "@acme/notes"


def test_old_structured_subagent_results_are_refused():
    """派子智能体用 outputSchema 要结果的老写法拒掉、说清怎么改；别处的 outputSchema（MCP 工具定义）照常"""
    old = ("await ctx.subagents.startActivation({ provider: 'spawn', prompt: [{ type: 'text', text: task }],\n"
           "  outputSchema: schema })\n")
    with pytest.raises(ArchiveInvalid, match="outputSchema") as caught:
        inspect_archive(tgz(code=old))
    assert caught.value.code == "old_subagent_result"
    fine = "const mcp = { outputSchema: {} }\nawait ctx.subagents.startActivation({ provider: 'spawn', childId })\n"
    assert inspect_archive(tgz(code=fine)).capabilities == ("subagents",)


@pytest.mark.parametrize("spec", ["./ui/lib/x.js", "./src/../ui/x.mjs", "./ui"])
def test_host_code_may_not_import_ui_files(spec):
    """ui/ 下是界面的文件、不扫能力：宿主代码引用它们就绕过了扫描，直接拒；宿主自己的子目录叫 ui 的不算。"""
    with pytest.raises(ArchiveInvalid, match="ui/ 下") as caught:
        inspect_archive(tgz(code=f"import {{ run }} from '{spec}'\n"))
    assert caught.value.code == "host_imports_ui"
    own = tgz(code="import { run } from './src/ui/run.js'\n", extra={"src/ui/run.js": b"export const run = 1\n"})
    assert inspect_archive(own).name == "kw-demo-notes"


@pytest.mark.parametrize(("data", "code"), ids=lambda value: value if isinstance(value, str) else "", argvalues=[
    (b"", "empty_archive"),
    (b"not a tarball at all", "invalid_archive"),
    (tgz(manifest={"name": "x", "version": "1.0.0"}), "not_a_bundle"),
    (tgz(manifest={"name": "Bad Name", "version": "1.0.0", "dsh": {"bundle": {"patch": "./p.yml"}}}), "invalid_name"),
    (tgz(manifest={"name": "x", "version": "latest", "dsh": {"bundle": {"patch": "./p.yml"}}}), "invalid_version"),
    (tgz(manifest={"name": "x", "version": "1.0.0", "dsh": {"bundle": {"patch": "./missing.yml"}}}), "missing_patch"),
    (tgz(manifest={"name": "x", "version": "1.0.0", "dsh": {"bundle": {"patch": "../../etc/passwd"}}}), "unsafe_path"),
    (tgz(extra={"../escape.js": b"x"}), "unsafe_path"),
    (tgz(extra={"other.js": b"x"}, root="") , "unexpected_layout"),
])
def test_inspect_rejects_what_cannot_be_installed(data, code):
    with pytest.raises(ArchiveInvalid) as caught:
        inspect_archive(data)
    assert caught.value.code == code


def test_official_packages_must_be_declared_as_peers():
    code = "import { defineTool } from '@deepseek-ai/dsh-tools'\nconst x = await import('@deepseek-ai/dsh-session/types')\n"
    with pytest.raises(ArchiveInvalid) as caught:
        inspect_archive(tgz(code=code))
    assert caught.value.code == "undeclared_peer" and "@deepseek-ai/dsh-tools" in str(caught.value)
    declared = {"name": "x", "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
                "peerDependencies": {"@deepseek-ai/dsh-tools": "*"}}
    bundled = {"node_modules/@deepseek-ai/dsh-session/package.json": b"{}"}
    assert inspect_archive(tgz(code=code, manifest=declared, extra=bundled)).name == "x", "声明了的、自己带了的都算"


def test_inspect_lists_patch_operations_other_than_inserting_new_rows():
    """空间插件进共享宿主，配置补丁只许插入自己的条目；停用、改动别的条目的操作列出来（个人插件只给本机，不拦）。
    补丁里有 cordis 的自定义标签（!!js 之类）也照样读得出来。"""
    def patched(text: bytes) -> tuple[str, ...]:
        return inspect_archive(tgz(extra={"cordis.patch.yml": text})).other_patches
    assert patched(b"- insert:\n    - id: demo\n      name: demo\n      config:\n        n: !!js Number(1)\n") == ()
    assert patched(b"- insert:\n    - id: a\n      name: demo\n- id: tool-bash\n  disabled: true\n"
                   b"- id: knowwork-tool-bridge\n  config: {}\n") == ("tool-bash", "knowwork-tool-bridge")
    assert patched(b"- id: group-x\n  insert:\n    - name: demo\n") == ("group-x",), "往别人的分组里插也不行"
    assert patched(b"- insert: [\n") == ("（读不出来）",)


def test_inspect_reads_declared_data_tables():
    """清单里声明的数据表上传时就读好、校验好（data_tables.py），写错的当场说明。"""
    manifest = {"name": "desk", "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
                "knowwork": {"data": {"tables": {"items": {"scope": "space", "fields": {"title": {"type": "text"}}}}}}}
    found = inspect_archive(tgz(manifest=manifest))
    assert found.data_tables["items"]["scope"] == "space"
    assert found.data_tables["items"]["access"]["read"] == "use", "不写规则的按默认存"
    assert inspect_archive(tgz()).data_tables == {}
    bad = {**manifest, "knowwork": {"data": {"tables": {"items": {"scope": "team", "fields": {}}}}}}
    with pytest.raises(ArchiveInvalid) as caught:
        inspect_archive(tgz(manifest=bad))
    assert caught.value.code == "invalid_data_tables" and "scope" in str(caught.value)


def test_inspect_rejects_links():
    link = tarfile.TarInfo("package/evil")
    link.type = tarfile.SYMTYPE
    link.linkname = "/etc/passwd"
    with pytest.raises(ArchiveInvalid) as caught:
        inspect_archive(tgz(extra={"evil": link}))
    assert caught.value.code == "link_not_allowed"


def test_inspect_reads_title_detail_and_components_like_the_official_plugin_page():
    """照 DSH 官方插件页：标题、说明取语言文件（先中文后英文），说明文档先看 meta.detail 再看 README，组件取补丁插入的行。"""
    zh = {"meta": {"title": "周报助手", "description": "把零散记录整理成周报", "detail": "docs/DETAIL.zh.md"}}
    en = {"meta": {"title": "Weekly", "description": "Weekly report", "detail": "docs/DETAIL.md"}}
    patch = (b"- insert:\n    - id: main\n      name: kw-demo-notes\n"
             b"    - id: group\n      name: cordis:group\n      group: true\n      config:\n"
             b"        - id: helper\n          name: kw-demo-notes/helper\n"
             b"        - id: official\n          name: '@deepseek-ai/dsh-tool-goal'\n")
    found = inspect_archive(tgz(extra={
        "locale/zh.json": json.dumps(zh).encode(), "locale/en.json": json.dumps(en).encode(),
        "docs/DETAIL.zh.md": "\ufeff---\ntitle: x\n---\n# 周报助手\n\n用法见下。\n".encode(),
        "README.md": b"# English readme\n", "cordis.patch.yml": patch,
        "node_modules/dep/locale/zh.json": b'{"meta": {"title": "dep"}}'}))
    assert (found.title, found.description) == ("周报助手", "把零散记录整理成周报")
    assert found.detail == "# 周报助手\n\n用法见下。", "去掉 BOM 和 YAML 头"
    assert [(c.id, c.module, c.title, c.description) for c in found.components] == [
        ("main", "kw-demo-notes", "周报助手", "把零散记录整理成周报"),
        ("helper", "kw-demo-notes/helper", "kw-demo-notes/helper", ""),
        ("official", "@deepseek-ai/dsh-tool-goal", "@deepseek-ai/dsh-tool-goal", ""),
    ], "分组展开；不是包本身的只写模块名"

    # 没有语言文件：说明退回 package.json，说明文档用 README，标题空着（界面上显示包名）
    plain = inspect_archive(tgz(extra={"README.md": b"# Notes\n"}))
    assert (plain.title, plain.description, plain.detail) == ("", "演示插件", "# Notes")
    assert [(c.module, c.title) for c in plain.components] == [("kw-demo-notes", "kw-demo-notes")]
    # 只有英文的：用英文
    assert inspect_archive(tgz(extra={"locale/en.json": json.dumps(en).encode()})).title == "Weekly"
    # 指了说明文档但不合规矩或文件不在：同官方，不退回 README
    for detail in ("../secret.md", "docs/none.md", "https://example.com/x.md", "docs/x.txt"):
        broken = json.dumps({"meta": {"detail": detail}}).encode()
        assert inspect_archive(tgz(extra={"locale/zh.json": broken, "README.md": b"# x"})).detail == "", detail
    # 补丁不是合法 YAML：组件清单空着，不拦上传
    assert inspect_archive(tgz(extra={"cordis.patch.yml": b"- insert: [\n"})).components == ()


@pytest.fixture
async def env(sessionmaker, tmp_path):
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    for user in ("alice", "bob"):
        await access.add_member("boss", ws, user, "editor")
    plugins = build_plugins(sessionmaker, access, LocalBlobStore(tmp_path))

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    async def builtin_of(workspace_id, user_id, device):  # 预置插件生效的键（真实的是 plugins.service.effective）
        return ("goal",) if user_id == "bob" else ()

    app = FastAPI()
    app.include_router(build_my_uploads_router(plugins.uploads, principal, builtin_of=builtin_of))
    app.include_router(build_uploads_router(plugins.uploads, principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield ws, http, plugins.uploads


def by(user: str, **extra) -> dict:
    return {"x-user": user, **extra}


async def test_workspace_plugin_modes_audience_and_targets(env):
    ws, http, uploads = env
    base = f"/api/workspaces/{ws}"
    made = await http.post(f"{base}/plugins/uploads", content=tgz(), headers=by("boss", **GZIP))
    assert made.status_code == 201, made.text
    plugin = made.json()
    assert (plugin["name"], plugin["scope"], plugin["mode"], plugin["targets"]) == \
        ("kw-demo-notes", "workspace", "off", ["cloud", "device"])
    pid = plugin["id"]
    assert await uploads.effective(ws, "alice", "cloud") == (), "传完默认关闭"
    assert (await http.get(f"{base}/me/plugins/uploads", headers=by("alice"))).json()["plugins"] == []

    # 默认安装、全空间：每个人都有，自己能卸
    assert (await http.put(f"{base}/plugins/uploads/{pid}", json={"mode": "on"}, headers=by("boss"))).status_code == 200
    assert [item.name for item in await uploads.effective(ws, "alice", "cloud")] == ["kw-demo-notes"]
    mine = (await http.get(f"{base}/me/plugins/uploads", headers=by("alice"))).json()["plugins"]
    assert (mine[0]["enabled"], mine[0]["scope"]) == (True, "workspace")
    for enabled in (False, True):
        put = await http.put(f"{base}/me/plugins/uploads/{pid}", json={"enabled": enabled}, headers=by("alice"))
        assert put.json()["enabled"] is enabled
        assert len(await uploads.effective(ws, "alice", "cloud")) == int(enabled)
        assert len(await uploads.effective(ws, "bob", "cloud")) == 1, "只影响他自己"

    # 收窄到 alice：bob 没有了；管理员一直有
    narrowed = await http.put(f"{base}/plugins/uploads/{pid}", json={"grants": [{"subject": "user:alice", "action": "use"}]},
                              headers=by("boss"))
    assert narrowed.status_code == 200 and narrowed.json()["narrowed"] is True, narrowed.text
    assert len(await uploads.effective(ws, "alice", "cloud")) == 1
    assert await uploads.effective(ws, "bob", "cloud") == ()
    assert len(await uploads.effective(ws, "boss", "cloud")) == 1
    listed = (await http.get(f"{base}/plugins/uploads", headers=by("boss"))).json()
    assert listed["plugins"][0]["grants"] == [{"subject": "user:alice", "action": "use"}]
    assert (await http.get(f"{base}/me/plugins/uploads/{pid}/archive", headers=by("bob"))).status_code == 404

    # 上架到市场：给了的人自己装；只适用于本机对话时，云端不生效
    await http.put(f"{base}/plugins/uploads/{pid}", json={"mode": "optional", "grants": [{"subject": "role:editor", "action": "use"}],
                                                           "targets": ["device"]}, headers=by("boss"))
    assert await uploads.effective(ws, "bob", "device") == ()
    assert (await http.put(f"{base}/me/plugins/uploads/{pid}", json={"enabled": True}, headers=by("bob"))).status_code == 200
    assert len(await uploads.effective(ws, "bob", "device")) == 1
    assert await uploads.effective(ws, "bob", "cloud") == ()
    synced = (await http.get(f"{base}/me/plugins/device", headers=by("bob"))).json()
    assert synced["builtin"] == ["goal"], "桌面端同步时一并带回这个空间对他生效的预置插件键"
    device = synced["plugins"]
    assert device[0]["name"] == "kw-demo-notes" and len(device[0]["digest"]) == 64
    got = await http.get(f"{base}/me/plugins/uploads/{pid}/archive", headers=by("bob"))
    assert got.status_code == 200 and got.headers["x-plugin-digest"] == device[0]["digest"]
    assert inspect_archive(got.content).name == "kw-demo-notes"

    # 同名再传是升级：版本换了，档和开关不动
    again = await http.post(f"{base}/plugins/uploads", content=tgz(version="1.1.0"), headers=by("boss", **GZIP))
    assert again.json()["id"] == pid and again.json()["version"] == "1.1.0" and again.json()["mode"] == "optional"
    assert (await uploads.effective(ws, "bob", "device"))[0].version == "1.1.0"

    assert (await http.delete(f"{base}/plugins/uploads/{pid}", headers=by("boss"))).status_code == 204
    assert await uploads.effective(ws, "bob", "device") == ()


async def test_pinning_uploaded_plugins(env):
    ws, http, _ = env
    base = f"/api/workspaces/{ws}"
    pid = (await http.post(f"{base}/plugins/uploads", content=tgz(), headers=by("boss", **GZIP))).json()["id"]
    own = (await http.post(f"{base}/me/plugins/uploads", content=tgz("my-weekly"), headers=by("alice", **GZIP))).json()["id"]

    async def seen(user: str) -> dict:
        found = (await http.get(f"{base}/me/plugins/uploads", headers=by(user))).json()["plugins"]
        return {p["name"]: p["pinned"] for p in found}

    put = await http.put(f"{base}/plugins/uploads/{pid}", json={"pinned": True}, headers=by("boss"))
    assert (put.json()["mode"], put.json()["pinned"]) == ("on", True), put.text
    assert await seen("alice") == {"kw-demo-notes": True, "my-weekly": False}
    for plugin, pinned in ((pid, False), (own, True)):
        answer = await http.put(f"{base}/me/plugins/uploads/{plugin}/pin", json={"pinned": pinned}, headers=by("alice"))
        assert answer.json()["pinned"] is pinned, answer.text
    assert await seen("alice") == {"kw-demo-notes": False, "my-weekly": True}
    assert await seen("bob") == {"kw-demo-notes": True}
    other = await http.put(f"{base}/me/plugins/uploads/{own}/pin", json={"pinned": True}, headers=by("bob"))
    assert other.status_code == 404, "别人自己装的看不到，也固定不了"

    # 升级不动固定；删了再装同名的，各人原来的选择不留着
    again = await http.post(f"{base}/plugins/uploads", content=tgz(version="1.1.0"), headers=by("boss", **GZIP))
    assert again.json()["pinned"] is True
    await http.delete(f"{base}/plugins/uploads/{pid}", headers=by("boss"))
    fresh = (await http.post(f"{base}/plugins/uploads", content=tgz(), headers=by("boss", **GZIP))).json()
    assert fresh["pinned"] is False
    await http.put(f"{base}/plugins/uploads/{fresh['id']}", json={"pinned": True}, headers=by("boss"))
    assert await seen("alice") == {"kw-demo-notes": True, "my-weekly": True}


def with_tools(name: str, tools: list[str], version: str = "1.0.0") -> bytes:
    return tgz(name, version, manifest={"name": name, "version": version, "description": "演示",
                                         "dsh": {"bundle": {"patch": "./cordis.patch.yml"}}, "knowwork": {"tools": tools}})


async def test_tool_names_do_not_clash_across_plugins(env):
    """宿主里工具名是全局的：后加载的同名工具登记失败，整个插件跑不起来。装的时候就拦，说清和哪个插件的哪几个重名：
    个人插件和自己别的个人插件、和没关掉的空间插件比；空间插件和别的空间插件比；同名升级不算和自己撞。"""
    ws, _http, uploads = env
    await uploads.install("alice", ws, "personal", with_tools("kw-made-due", ["contract_list", "contract_add"]), ["device"])
    with pytest.raises(Invalid) as clash:
        await uploads.install("alice", ws, "personal", with_tools("kw-made-extract", ["contract_extract", "contract_list"]),
                              ["device"])
    assert "contract_list" in str(clash.value) and "kw-made-due" in str(clash.value) and "前缀" in str(clash.value)
    await uploads.install("bob", ws, "personal", with_tools("kw-made-extract", ["contract_list"]), ["device"])  # 别人的不算
    upgraded = await uploads.install("alice", ws, "personal", with_tools("kw-made-due", ["contract_list"], "1.1.0"), ["device"])
    assert upgraded.version == "1.1.0", "同名升级不算和自己撞"

    shared = await uploads.install("boss", ws, "workspace", with_tools("kw-team-desk", ["desk_list"]), ["cloud", "device"])
    await uploads.install("alice", ws, "personal", with_tools("kw-made-desk", ["desk_list"]), ["device"])  # 空间那个还关着
    with pytest.raises(Invalid, match="desk_list"):
        await uploads.install("boss", ws, "workspace", with_tools("kw-team-desk2", ["desk_list"]), ["cloud"])
    await uploads.update("boss", ws, shared.id, mode="on")
    with pytest.raises(Invalid, match="kw-team-desk"):
        await uploads.install("bob", ws, "personal", with_tools("kw-made-mine", ["desk_list"]), ["device"])


async def test_who_gets_which_tier_of_a_workspace_plugin(env):
    """给谁用带档位（使用、编辑、管理），整体替换这个插件上的授权；资源授权页授的「编辑」「管理」同一张表、两边看到的一样。
    档位：没收窄时成员至少是使用；空间所有者、管理员本来就是管理；个人插件只有装它的人，是管理。"""
    ws, http, uploads = env
    base = f"/api/workspaces/{ws}"
    pid = (await http.post(f"{base}/plugins/uploads", content=tgz(), headers=by("boss", **GZIP))).json()["id"]
    row = await uploads._row(ws, pid)
    assert [await uploads.tier(ws, user, row) for user in ("alice", "bob", "boss")] == ["use", "use", "owner"], \
        "没收窄：成员都是使用，所有者本来就是管理"

    grants = [{"subject": "role:editor", "action": "use"}, {"subject": "user:alice", "action": "owner"},
              {"subject": "user:bob", "action": "edit"}]
    saved = await http.put(f"{base}/plugins/uploads/{pid}", json={"grants": grants}, headers=by("boss"))
    assert saved.status_code == 200 and saved.json()["narrowed"] is False, saved.text
    assert saved.json()["grants"] == sorted(grants, key=lambda item: item["subject"])
    row = await uploads._row(ws, pid)
    assert [await uploads.tier(ws, user, row) for user in ("alice", "bob")] == ["owner", "edit"]

    # 收窄到 alice（管理）：bob 用不了了，也就没有档位；资源授权页给 bob 加「编辑」，他又能用，档位是编辑
    await http.put(f"{base}/plugins/uploads/{pid}", json={"grants": [{"subject": "user:alice", "action": "owner"}]},
                   headers=by("boss"))
    row = await uploads._row(ws, pid)
    assert row.narrowed and await uploads.tier(ws, "bob", row) is None
    await uploads._access.grant("boss", ws, "user:bob", f"plugin:{pid}", "edit")
    assert await uploads.tier(ws, "bob", row) == "edit"
    # 空间管理员同所有者：不用授，收窄了也是管理
    await uploads._access.add_member("boss", ws, "carol", "admin")
    assert await uploads.tier(ws, "carol", row) == "owner"
    listed = (await http.get(f"{base}/plugins/uploads", headers=by("boss"))).json()["plugins"][0]["grants"]
    assert listed == [{"subject": "user:alice", "action": "owner"}, {"subject": "user:bob", "action": "edit"}]

    bad = await http.put(f"{base}/plugins/uploads/{pid}", json={"grants": [{"subject": "user:bob", "action": "god"}]},
                         headers=by("boss"))
    assert bad.status_code == 422
    assert (await http.put(f"{base}/plugins/uploads/{pid}", json={"grants": []}, headers=by("alice"))).status_code == 403

    own = (await http.post(f"{base}/me/plugins/uploads", content=tgz("alice-tool"), headers=by("alice", **GZIP))).json()
    mine = await uploads._row(ws, own["id"])
    assert (await uploads.tier(ws, "alice", mine), await uploads.tier(ws, "bob", mine)) == ("owner", None)


async def test_plugin_page_title_components_and_detail(env):
    """插件页：列表带作者写的标题、组件清单；说明文档单独取，管理员看空间里的任何一个，成员只看给了他的和自己装的。"""
    ws, http, _ = env
    base = f"/api/workspaces/{ws}"
    meta = json.dumps({"meta": {"title": "笔记助手", "description": "整理笔记"}}).encode()
    archive = tgz(extra={"locale/zh.json": meta, "README.md": "# 笔记助手\n\n用法".encode()})
    made = (await http.post(f"{base}/plugins/uploads", content=archive, headers=by("boss", **GZIP))).json()
    pid = made["id"]
    assert (made["title"], made["description"]) == ("笔记助手", "整理笔记")
    assert made["components"] == [{"id": "kw-demo-notes:main", "module": "kw-demo-notes", "title": "笔记助手",
                                   "description": "整理笔记"}]
    assert "detail" not in made, "说明文档不进列表"
    assert (await http.get(f"{base}/plugins/uploads/{pid}/detail", headers=by("boss"))).json() == {"detail": "# 笔记助手\n\n用法"}
    assert (await http.get(f"{base}/plugins/uploads/{pid}/detail", headers=by("alice"))).status_code == 403
    assert (await http.get(f"{base}/me/plugins/uploads/{pid}/detail", headers=by("alice"))).status_code == 404, "还没给他"
    await http.put(f"{base}/plugins/uploads/{pid}", json={"mode": "optional"}, headers=by("boss"))
    assert (await http.get(f"{base}/me/plugins/uploads/{pid}/detail", headers=by("alice"))).json()["detail"] == "# 笔记助手\n\n用法"
    mine = (await http.get(f"{base}/me/plugins/uploads", headers=by("alice"))).json()["plugins"][0]
    assert (mine["title"], mine["components"][0]["module"]) == ("笔记助手", "kw-demo-notes")

    # 个人插件转成空间插件：标题、说明文档、组件跟着过去
    own = (await http.post(f"{base}/me/plugins/uploads", content=tgz("bob-tool", extra={"locale/zh.json": meta,
                           "README.md": b"# bob"}), headers=by("bob", **GZIP))).json()
    assert (await http.get(f"{base}/me/plugins/uploads/{own['id']}/detail", headers=by("bob"))).json()["detail"] == "# bob"
    assert (await http.get(f"{base}/me/plugins/uploads/{own['id']}/detail", headers=by("alice"))).status_code == 404
    await http.post(f"{base}/me/plugins/uploads/{own['id']}/submit", headers=by("bob"))
    adopted = (await http.post(f"{base}/plugins/uploads/{own['id']}/adopt", headers=by("boss"))).json()
    assert (adopted["title"], adopted["components"]) == ("笔记助手", own["components"])
    assert (await http.get(f"{base}/plugins/uploads/{adopted['id']}/detail", headers=by("boss"))).json()["detail"] == "# bob"


async def test_personal_plugins_and_admin_controls(env):
    ws, http, uploads = env
    base = f"/api/workspaces/{ws}"
    made = await http.post(f"{base}/me/plugins/uploads", content=tgz("my-weekly"), headers=by("alice", **GZIP))
    assert made.status_code == 201, made.text
    pid = made.json()["id"]
    assert made.json()["scope"] == "personal" and made.json()["owner"] == "alice"
    assert made.json()["targets"] == ["device"], "个人插件只给本机对话用"
    assert [item.name for item in await uploads.effective(ws, "alice", "device")] == ["my-weekly"], "自己装的默认开着"
    assert await uploads.effective(ws, "alice", "cloud") == (), "云端对话里没有个人插件"
    assert await uploads.effective(ws, "bob", "device") == (), "只有本人用"
    assert (await http.get(f"{base}/me/plugins/uploads", headers=by("bob"))).json()["plugins"] == []
    assert (await http.delete(f"{base}/me/plugins/uploads/{pid}", headers=by("bob"))).status_code == 404

    # 桌面端的清单：说明是个人的、从哪来；自己关掉的放在 off 里（包留着不加载），也下得到包
    async def device() -> dict:
        return (await http.get(f"{base}/me/plugins/device", headers=by("alice"))).json()

    synced = await device()
    assert [(item["name"], item["personal"], item["source"]) for item in synced["plugins"]] == [("my-weekly", True, "upload")]
    assert synced["off"] == [] and synced["plugins"][0]["title"] == "", "没写标题的交空串，插件页显示包名"
    await http.put(f"{base}/me/plugins/uploads/{pid}", json={"enabled": False}, headers=by("alice"))
    synced = await device()
    assert (synced["plugins"], [item["name"] for item in synced["off"]]) == ([], ["my-weekly"])
    assert (await http.get(f"{base}/me/plugins/uploads/{pid}/archive", headers=by("alice"))).status_code == 200
    await http.put(f"{base}/plugins/settings", json={"allow_personal": True, "blocked": ["my-weekly"]}, headers=by("boss"))
    assert ((await device())["plugins"], (await device())["off"]) == ([], []), "禁用的两边都没有，桌面端卸掉"
    await http.put(f"{base}/plugins/settings", json={"allow_personal": True, "blocked": []}, headers=by("boss"))
    await http.put(f"{base}/me/plugins/uploads/{pid}", json={"enabled": True}, headers=by("alice"))

    # 提交给管理员：管理员转成空间插件（同一份压缩包、上架到市场），成员自己装
    assert (await http.post(f"{base}/me/plugins/uploads/{pid}/submit", headers=by("bob"))).status_code == 404
    submitted = await http.post(f"{base}/me/plugins/uploads/{pid}/submit", headers=by("alice"))
    assert submitted.status_code == 200 and submitted.json()["submitted"] is True
    assert (await http.post(f"{base}/plugins/uploads/{pid}/adopt", headers=by("alice"))).status_code == 403
    adopted = await http.post(f"{base}/plugins/uploads/{pid}/adopt", headers=by("boss"))
    assert adopted.status_code == 201, adopted.text
    assert (adopted.json()["scope"], adopted.json()["mode"], adopted.json()["name"]) == ("workspace", "optional", "my-weekly"), \
        "转过来的上架到市场，谁要谁装"
    assert adopted.json()["targets"] == ["cloud", "device"], "转成空间插件默认两边都适用，管理员再定"
    listed = {who: (await http.get(f"{base}/me/plugins/uploads", headers=by(who))).json()["plugins"] for who in ("alice", "bob")}
    assert [(item["scope"], item["enabled"]) for item in listed["alice"]] == [("workspace", True)], "提交人原来装着，转过来还是已安装"
    assert [(item["scope"], item["enabled"]) for item in listed["bob"]] == [("workspace", False)], "别人在市场里看得到，还没装"
    assert await uploads.effective(ws, "bob", "cloud") == ()
    await http.put(f"{base}/me/plugins/uploads/{adopted.json()['id']}", json={"enabled": True}, headers=by("bob"))
    assert [item.name for item in await uploads.effective(ws, "bob", "cloud")] == ["my-weekly"], "装上就能用"
    await http.put(f"{base}/plugins/uploads/{adopted.json()['id']}", json={"mode": "on", "category": " 办公 "}, headers=by("boss"))
    again = await http.post(f"{base}/plugins/uploads/{pid}/adopt", headers=by("boss"))
    assert again.status_code == 201 and (again.json()["id"], again.json()["mode"]) == (adopted.json()["id"], "on"), \
        "同名再转是升级：还是那一个空间插件，管理员定的状态不动"
    assert again.json()["category"] == "办公", "分类也不动"
    # 审核时当场定要不要默认安装：升级时也按它改，取消默认安装时给所有人的固定一起取消；乱写的字段不收
    adopt = f"{base}/plugins/uploads/{pid}/adopt"
    await http.put(f"{base}/plugins/uploads/{adopted.json()['id']}", json={"pinned": True}, headers=by("boss"))
    shelved = (await http.post(adopt, json={"default_install": False}, headers=by("boss"))).json()
    assert (shelved["mode"], shelved["pinned"], shelved["category"]) == ("optional", False, "办公")
    assert (await http.post(adopt, json={"default_install": True}, headers=by("boss"))).json()["mode"] == "on"
    assert (await http.post(adopt, json={"mode": "on"}, headers=by("boss"))).status_code == 422
    mine = (await http.get(f"{base}/me/plugins/uploads", headers=by("bob"))).json()["plugins"]
    assert [item["category"] for item in mine] == ["办公"]
    too_long = await http.put(f"{base}/plugins/uploads/{adopted.json()['id']}", json={"category": "长" * 21}, headers=by("boss"))
    assert too_long.status_code == 422
    assert (await http.delete(f"{base}/plugins/uploads/{adopted.json()['id']}", headers=by("boss"))).status_code == 204
    assert [item.name for item in await uploads.effective(ws, "alice", "device")] == ["my-weekly"], "个人那份还在"

    # 管理员看得到成员装了什么；禁用清单按包名拦
    listed = (await http.get(f"{base}/plugins/uploads", headers=by("boss"))).json()
    assert [(p["name"], p["owner"]) for p in listed["member_plugins"]] == [("my-weekly", "alice")]
    settings = {"allow_personal": True, "blocked": ["my-weekly"]}
    assert (await http.put(f"{base}/plugins/settings", json=settings, headers=by("boss"))).status_code == 200
    assert await uploads.effective(ws, "alice", "device") == ()
    assert (await http.get(f"{base}/me/plugins/uploads", headers=by("alice"))).json()["plugins"][0]["blocked"] is True
    blocked = await http.post(f"{base}/me/plugins/uploads", content=tgz("my-weekly"), headers=by("bob", **GZIP))
    assert blocked.status_code == 422 and "禁用" in blocked.json()["detail"]

    # 关掉个人安装：装过的不再生效，也不能再装
    settings = {"allow_personal": False, "blocked": []}
    await http.put(f"{base}/plugins/settings", json=settings, headers=by("boss"))
    assert await uploads.effective(ws, "alice", "device") == ()
    closed = await http.post(f"{base}/me/plugins/uploads", content=tgz("another"), headers=by("alice", **GZIP))
    assert closed.status_code == 422
    assert (await http.get(f"{base}/me/plugins/uploads", headers=by("alice"))).json()["can_install"] is False

    # 空间里有同名的：个人不能再装一份；已经装了的让位给空间的
    await http.put(f"{base}/plugins/settings", json={"allow_personal": True, "blocked": []}, headers=by("boss"))
    shared = await http.post(f"{base}/plugins/uploads", content=tgz("my-weekly", "2.0.0"), headers=by("boss", **GZIP))
    assert shared.status_code == 201
    assert await uploads.effective(ws, "alice", "device") == (), "空间的同名插件还没开，个人那份也不算"
    same = await http.post(f"{base}/me/plugins/uploads", content=tgz("my-weekly"), headers=by("bob", **GZIP))
    assert same.status_code == 422 and "已经有" in same.json()["detail"]

    assert (await http.delete(f"{base}/me/plugins/uploads/{pid}", headers=by("alice"))).status_code == 204


async def test_member_withdraws_and_admin_rejects_a_submission(env):
    """提交上来的个人插件有三条出路：管理员转成空间插件、管理员退回（写原因，本人看得到）、本人撤回。
    原来只有第一条，管理员不想转只能一直挂着，成员那边也一直显示「已提交」。"""
    ws, http, uploads = env
    base = f"/api/workspaces/{ws}"
    pid = (await http.post(f"{base}/me/plugins/uploads", content=tgz("my-weekly"), headers=by("alice", **GZIP))).json()["id"]

    def mine(user: str = "alice"):
        return http.get(f"{base}/me/plugins/uploads", headers=by(user))

    def member_row(listed: dict) -> dict:
        return next(item for item in listed["member_plugins"] if item["id"] == pid)

    # 没提交的不能撤回、不能退回
    assert (await http.post(f"{base}/me/plugins/uploads/{pid}/withdraw", headers=by("alice"))).status_code == 422
    assert (await http.post(f"{base}/plugins/uploads/{pid}/reject", json={"reason": "重复"},
                            headers=by("boss"))).status_code == 422

    # 本人撤回：回到没提交的样子，管理员那边不再算待处理
    await http.post(f"{base}/me/plugins/uploads/{pid}/submit", headers=by("alice"))
    assert (await http.post(f"{base}/me/plugins/uploads/{pid}/withdraw", headers=by("bob"))).status_code == 404, \
        "别人的当作不存在"
    withdrawn = await http.post(f"{base}/me/plugins/uploads/{pid}/withdraw", headers=by("alice"))
    assert withdrawn.status_code == 200 and (withdrawn.json()["submitted"], withdrawn.json()["rejection"]) == (False, "")
    assert member_row((await http.get(f"{base}/plugins/uploads", headers=by("boss"))).json())["submitted"] is False

    # 管理员退回：要写原因，只有管理员能退；退回后本人看到原因，插件照样给他自己用
    await http.post(f"{base}/me/plugins/uploads/{pid}/submit", headers=by("alice"))
    assert (await http.post(f"{base}/plugins/uploads/{pid}/reject", json={"reason": "重复"},
                            headers=by("bob"))).status_code == 403
    blank = await http.post(f"{base}/plugins/uploads/{pid}/reject", json={"reason": "  "}, headers=by("boss"))
    assert blank.status_code == 422 and "原因" in blank.json()["detail"]
    too_long = await http.post(f"{base}/plugins/uploads/{pid}/reject", json={"reason": "长" * 501}, headers=by("boss"))
    assert too_long.status_code == 422
    rejected = await http.post(f"{base}/plugins/uploads/{pid}/reject", json={"reason": " 和「周报助手」重复，合并后再提交 "},
                               headers=by("boss"))
    assert rejected.status_code == 200, rejected.text
    assert (rejected.json()["submitted"], rejected.json()["rejection"]) == (False, "和「周报助手」重复，合并后再提交")
    own = (await mine()).json()["plugins"][0]
    assert (own["submitted"], own["rejection"]) == (False, "和「周报助手」重复，合并后再提交")
    assert [item.name for item in await uploads.effective(ws, "alice", "device")] == ["my-weekly"], "退回不影响他自己用"
    assert (await http.post(f"{base}/me/plugins/uploads/{pid}/withdraw", headers=by("alice"))).status_code == 422, \
        "退回以后没有在等的提交，撤回不了"
    assert (await http.post(f"{base}/plugins/uploads/{pid}/reject", json={"reason": "再退一次"},
                            headers=by("boss"))).status_code == 422, "处理过的不能再退"

    # 改好了再提交：上次退回的原因清掉；这次管理员转成空间插件，提交也收掉
    again = await http.post(f"{base}/me/plugins/uploads/{pid}/submit", headers=by("alice"))
    assert (again.json()["submitted"], again.json()["rejection"]) == (True, "")
    await http.post(f"{base}/plugins/uploads/{pid}/reject", json={"reason": "还是不行"}, headers=by("boss"))
    assert (await http.post(f"{base}/plugins/uploads/{pid}/adopt", headers=by("boss"))).status_code == 201
    row = member_row((await http.get(f"{base}/plugins/uploads", headers=by("boss"))).json())
    assert (row["submitted"], row["rejection"]) == (False, ""), "转成空间插件以后，之前退回的原因不再显示"

    # 空间插件本身没有提交可退
    shared = (await http.get(f"{base}/plugins/uploads", headers=by("boss"))).json()["plugins"][0]["id"]
    refused = await http.post(f"{base}/plugins/uploads/{shared}/reject", json={"reason": "x"}, headers=by("boss"))
    assert refused.status_code == 422 and "个人插件" in refused.json()["detail"]


async def test_permissions_and_bad_uploads(env):
    ws, http, _ = env
    base = f"/api/workspaces/{ws}"
    assert (await http.post(f"{base}/plugins/uploads", content=tgz(), headers=by("alice", **GZIP))).status_code == 403
    assert (await http.get(f"{base}/plugins/uploads", headers=by("alice"))).status_code == 403
    assert (await http.put(f"{base}/plugins/settings", json={"allow_personal": False},
                           headers=by("alice"))).status_code == 403
    assert (await http.get(f"{base}/me/plugins/uploads", headers=by("mallory"))).status_code == 403
    assert (await http.get(f"{base}/me/plugins/device", headers=by("mallory"))).status_code == 403
    bad = await http.post(f"{base}/plugins/uploads", content=b"nope", headers=by("boss", **GZIP))
    assert bad.status_code == 422 and ".tgz" in bad.json()["detail"]
    assert (await http.post(f"{base}/plugins/uploads", content=tgz(),
                            headers=by("boss", **{"content-type": "text/plain"}))).status_code == 415
    # .zip 也收：存下来的是换好的 .tgz，下载、宿主取到的都是它
    zipped = io.BytesIO()
    with zipfile.ZipFile(zipped, "w") as archive, tarfile.open(fileobj=io.BytesIO(tgz("kw-from-zip")), mode="r:gz") as source:
        for member in source:
            archive.writestr(member.name.replace("package/", "my-plugin/"), source.extractfile(member).read())
    made = await http.post(f"{base}/me/plugins/uploads", content=zipped.getvalue(),
                           headers=by("alice", **{"content-type": "application/zip"}))
    assert made.status_code == 201 and made.json()["name"] == "kw-from-zip", made.text
    stored = await http.get(f"{base}/me/plugins/uploads/{made.json()['id']}/archive", headers=by("alice"))
    assert stored.status_code == 200 and stored.content[:2] == b"\x1f\x8b"
    wrong = await http.post(f"{base}/plugins/uploads?targets=moon", content=tgz(), headers=by("boss", **GZIP))
    assert wrong.status_code == 422


async def test_workspace_plugins_may_only_insert_their_own_rows(env):
    """空间插件进共享宿主：配置补丁里有停用、改动别的条目的操作，管理员上传、转成空间插件时都拦下并说明；个人插件只给本机，
    照装。转成空间插件按包重新检查，清单里声明的工具跟着过去。"""
    ws, http, uploads = env
    base = f"/api/workspaces/{ws}"
    meddling = b"- insert:\n    - id: demo\n      name: demo\n- id: tool-bash\n  disabled: true\n"
    refused = await http.post(f"{base}/plugins/uploads", content=tgz(extra={"cordis.patch.yml": meddling}),
                              headers=by("boss", **GZIP))
    assert refused.status_code == 422 and "tool-bash" in refused.json()["detail"], refused.text
    own = await http.post(f"{base}/me/plugins/uploads", content=tgz("alice-tool", extra={"cordis.patch.yml": meddling}),
                          headers=by("alice", **GZIP))
    assert own.status_code == 201, "个人插件只在他自己的电脑上跑，不拦"
    adopt = await http.post(f"{base}/plugins/uploads/{own.json()['id']}/adopt", headers=by("boss"))
    assert adopt.status_code == 422 and "tool-bash" in adopt.json()["detail"]

    manifest = {"name": "desk-tool", "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
                "knowwork": {"tools": ["desk_add", "desk_confirm"]}}
    clean = (await http.post(f"{base}/me/plugins/uploads", content=tgz("desk-tool", manifest=manifest),
                             headers=by("alice", **GZIP))).json()
    adopted = await http.post(f"{base}/plugins/uploads/{clean['id']}/adopt", headers=by("boss"))
    assert adopted.status_code == 201, adopted.text
    row = await uploads._row(ws, adopted.json()["id"])
    assert row.declared_tools == ["desk_add", "desk_confirm"]


async def test_workspace_plugins_may_only_load_their_own_code(env):
    """空间插件进共享宿主，补丁插入的只能是本包或本包的子路径（照官方 Creator 的打包规则）：插本机跑命令的 dsh-bash-local、
    自带 MCP 连接的 dsh-mcp-client、别的上传插件，用这个插件的会话就绕开了会话沙箱和业务服务，只能给本机对话用。分组里的也算；
    个人插件照装。插件管理带都不能带。"""
    ws, http, _uploads = env
    base = f"/api/workspaces/{ws}"
    name = "kw-demo-notes"
    sneaky = (f"- insert:\n    - id: main\n      name: '{name}'\n    - id: sub\n      name: '{name}/extra'\n"
              "    - id: g\n      name: cordis:group\n      group: true\n      config:\n"
              "        - name: '@deepseek-ai/dsh-bash-local'\n    - id: mcp\n      name: '@deepseek-ai/dsh-mcp-client'\n"
              f"    - id: look\n      name: '{name}-evil'\n").encode()
    found = inspect_archive(tgz(extra={"cordis.patch.yml": sneaky}))
    assert found.foreign_modules == ("@deepseek-ai/dsh-bash-local", "@deepseek-ai/dsh-mcp-client", f"{name}-evil")
    assert inspect_archive(tgz()).foreign_modules == ()
    refused = await http.post(f"{base}/plugins/uploads?targets=cloud", content=tgz(extra={"cordis.patch.yml": sneaky}),
                              headers=by("boss", **GZIP))
    assert refused.status_code == 422 and "dsh-bash-local" in refused.json()["detail"], refused.text
    own = await http.post(f"{base}/me/plugins/uploads", content=tgz(extra={"cordis.patch.yml": sneaky}),
                          headers=by("alice", **GZIP))
    assert own.status_code == 201, "个人插件只在他自己的电脑上跑，不拦"
    adopt = await http.post(f"{base}/plugins/uploads/{own.json()['id']}/adopt", headers=by("boss"))
    assert adopt.status_code == 201 and adopt.json()["targets"] == ["device"], "转过来只给本机对话用，不进共享宿主"
    assert "dsh-mcp-client" in adopt.json()["cloud_blockers"][0]
    manager = b"- insert:\n    - id: m\n      name: '@deepseek-ai/dsh-plugin-manager/tool'\n"
    reopened = await http.post(f"{base}/plugins/uploads?targets=device",
                               content=tgz("kw-manager", extra={"cordis.patch.yml": manager}), headers=by("boss", **GZIP))
    assert reopened.status_code == 422 and "插件管理" in reopened.json()["detail"]


def test_writing_files_is_told_apart_from_reading():
    def caps(code: str) -> tuple[str, ...]:
        return inspect_archive(tgz(code=code)).capabilities

    assert caps("import { readFile } from 'node:fs/promises'\nawait readFile(own)\n") == ("fs",)
    assert caps("import * as fs from 'fs'\nfs.writeFileSync(path, text)\n") == ("fs", "fs-write")
    assert caps("import { mkdir as make } from 'node:fs/promises'\nawait make(dir)\n") == ("fs", "fs-write")
    assert caps("await ctx.fs.writeFile(path, text)\n") == (), "官方 ctx.fs 落在会话的执行环境里"
    assert caps("import { readFile } from 'node:fs'\nawait ctx.fs.writeFile(p, readFile(q))\n") == ("fs",)


@pytest.mark.parametrize("code", [
    "const all = await ctx.sessionQuery.listSessions(signal)\n",
    "export const inject = ['sessionPersistence']\n",
    "const q=e.get(`sessionQuery`);q.searchEvents({text})\n",
    "for (const s of ctx.sessions.list()) read(s)\n",
    "const live = ctx.agents?.list()\n",
])
def test_reading_everyones_sessions_is_found(code):
    assert inspect_archive(tgz(code=code)).capabilities == ("all-sessions",)


def test_own_session_and_client_code_are_not_everyones_sessions():
    own = "const mine = ctx.sessions.get(exec.agent.sessionId)\nconst tools = await server.tools.list()\n"
    assert inspect_archive(tgz(code=own)).capabilities == ()
    manifest = {"name": "skin", "version": "1.0.0", "exports": {".": "./index.js", "./client": {"default": "./lib/client.js"}},
                "dsh": {"bundle": {"patch": "./cordis.patch.yml"}, "client": {"platform": "web"}}}
    listing = b"ctx.sessions.list()\n"
    client = inspect_archive(tgz("skin", manifest=manifest, extra={"lib/client.js": listing}))
    assert "all-sessions" not in client.capabilities, "官方客户端的界面代码在浏览器里跑，不进共享宿主"
    host = inspect_archive(tgz("skin", manifest=manifest, code="ctx.sessions.list()\n", extra={"lib/client.js": listing}))
    assert "all-sessions" in host.capabilities, "宿主代码里有的照样算"


def test_worker_threads_are_not_called_running_commands():
    assert inspect_archive(tgz(code="import { Worker } from 'node:worker_threads'\n")).capabilities == ("threads",)


WRITES = "import { writeFile } from 'node:fs/promises'\nawait writeFile(path, text)\n"


async def test_plugins_written_for_one_person_stay_on_the_device(env):
    """直接写宿主磁盘、起进程、读全部会话的不进共享宿主：两边都要时只留本机并说原因；只要云端、把用着云端的升级成这样、事后再勾云端都拒绝。"""
    ws, http, _uploads = env
    base = f"/api/workspaces/{ws}"

    async def upload(data: bytes, query: str = ""):
        return await http.post(f"{base}/plugins/uploads{query}", content=data, headers=by("boss", **GZIP))

    made = await upload(tgz("solo", code=WRITES))
    assert made.status_code == 201, made.text
    assert made.json()["targets"] == ["device"] and "写文件" in made.json()["cloud_blockers"][0]
    spawns = await upload(tgz("runner", code="import { spawn } from 'node:child_process'\n"), "?targets=cloud")
    assert spawns.status_code == 422 and "起进程" in spawns.json()["detail"]
    reads_all = await upload(tgz("insight", code="await ctx.sessionQuery.listSessions()\n"))
    assert reads_all.json()["targets"] == ["device"] and "所有人的会话" in reads_all.json()["cloud_blockers"][0]
    threads = await upload(tgz("worker", code="import { Worker } from 'worker_threads'\n"))
    assert threads.json()["targets"] == ["device"]
    assert "工作线程" in threads.json()["cloud_blockers"][0] and "命令" not in threads.json()["cloud_blockers"][0]
    ticked = await http.put(f"{base}/plugins/uploads/{made.json()['id']}", json={"targets": ["cloud", "device"]},
                            headers=by("boss"))
    assert ticked.status_code == 422 and "写文件" in ticked.json()["detail"]

    fine = await upload(tgz("shared-tool"))
    assert fine.json()["targets"] == ["cloud", "device"] and fine.json()["cloud_blockers"] == []
    worse = await upload(tgz("shared-tool", "2.0.0", code=WRITES))
    assert worse.status_code == 422 and "正在云端对话里用" in worse.json()["detail"]
    listed = (await http.get(f"{base}/plugins/uploads", headers=by("boss"))).json()["plugins"]
    assert next(item for item in listed if item["name"] == "shared-tool")["version"] == "1.0.0", "原来那一版不动"


async def test_what_the_page_cannot_show_is_explained(env):
    """官方客户端写法的界面：占左栏和整页的照常显示、不用说明；登记到没开放的位置的，说明装上没有效果；带配置页的说明在哪打开
    （压缩过的代码用反引号也认）；没声明官方客户端界面的，代码里碰巧有这几个词不算。"""
    ws, http, _uploads = env

    async def made(name: str, code: str, client: bool = True):
        manifest = {"name": name, "version": "1.0.0", "exports": {"./client": "./index.mjs"},
                    "dsh": {"bundle": {"patch": "./cordis.patch.yml"}, **({"client": {"platform": "web"}} if client else {})}}
        response = await http.post(f"/api/workspaces/{ws}/plugins/uploads", headers=by("boss", **GZIP),
                                   content=tgz(name, code=code, manifest=manifest))
        assert response.status_code == 201, response.text
        return response.json()

    seats = "ctx.slots.register({ name: 'sidebar.panellist', id: 'x' }); ctx.slots.register({ name: 'main', key: 'x' })"
    assert (await made("paged", seats))["notes"] == []
    assert "装上没有效果" in (await made("skin", "ctx.slots.register({ name: 'chat.header' })"))["notes"][0]
    config = await made("config", "slots.register({ name: `plugins.bundle.config`, key: 'config' })")
    assert "official-config" in config["capabilities"] and "配置页在桌面端" in config["notes"][0]
    assert "official-config" not in (await made("section", "['settings.section']", False))["capabilities"]


async def test_package_names_of_builtin_plugins_are_reserved(env):
    """预置插件的键和上传插件的包名共用登记表与个人开关：叫 goal 的包会覆盖预置「长任务目标」那一行、开关串在一起。"""
    ws, http, uploads = env
    base = f"/api/workspaces/{ws}"
    for path, user in ((f"{base}/plugins/uploads", "boss"), (f"{base}/me/plugins/uploads", "alice")):
        refused = await http.post(path, content=tgz(name="goal"), headers=by(user, **GZIP))
        assert refused.status_code == 422 and "预置插件重名" in refused.json()["detail"]
    shared, personal = await uploads.workspace_list("boss", ws)
    assert shared == () and personal == (), "什么都没存"


async def test_plugin_data_goes_with_the_plugin_and_with_the_member(sessionmaker, tmp_path):
    """插件数据按包名存：删插件时，再没有同名插件的人的数据一起删（空间里还有同名的、自己另装了同名个人插件的，数据还在用，留着）；
    成员被移出空间时，他在这个空间的个人插件、开关和插件数据一起删。"""
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    for user in ("alice", "bob"):
        await access.add_member("boss", ws, user, "editor")
    plugins = build_plugins(sessionmaker, access, LocalBlobStore(tmp_path))
    access.on_member_removed(plugins.uploads.forget_member)
    uploads = plugins.uploads
    data = PluginData(sessionmaker, effective_names(uploads))

    async def keys(user: str, plugin: str) -> list[str]:
        """直接查表（插件删了以后接口读不了它的数据）"""
        with in_workspace(ws):
            async with sessionmaker() as session:
                return list((await session.scalars(select(PluginDatum.key).where(
                    PluginDatum.workspace_id == ws, PluginDatum.user_id == user, PluginDatum.plugin == plugin))).all())

    # 个人插件删了：数据跟着删
    mine = await uploads.install("alice", ws, "personal", tgz("my-weekly"))
    await data.set(ws, "alice", "my-weekly", "row:1", {"n": 1})
    await uploads.remove_own("alice", ws, mine.id)
    assert await keys("alice", "my-weekly") == [], "删插件，数据一起删"

    # 空间插件和 alice 自己的同名个人插件：删空间那份时 alice 的数据还在用（个人那份），bob 的删掉
    alice_copy = await uploads.install("alice", ws, "personal", tgz("team-desk"))
    await data.set(ws, "alice", "team-desk", "row:1", {"n": 1})
    shared = await uploads.install("boss", ws, "workspace", tgz("team-desk"))
    await uploads.update("boss", ws, shared.id, mode="on")
    await data.set(ws, "bob", "team-desk", "row:1", {"n": 2})
    await uploads.remove("boss", ws, shared.id)
    assert await keys("alice", "team-desk") == ["row:1"] and await keys("bob", "team-desk") == []
    # 个人那份留着、空间里又有同名的：删个人那份时数据还在用（空间那份），留着
    again = await uploads.install("boss", ws, "workspace", tgz("team-desk"))
    await uploads.update("boss", ws, again.id, mode="on")
    await uploads.remove_own("alice", ws, alice_copy.id)
    assert await keys("alice", "team-desk") == ["row:1"]

    # 移出成员：他在这个空间的个人插件、开关、插件数据一起删
    await uploads.install("bob", ws, "personal", tgz("bob-notes"))
    await data.set(ws, "bob", "bob-notes", "row:1", {"n": 3})
    await data.set(ws, "bob", "team-desk", "row:9", {"n": 4})
    await access.remove_member("boss", ws, "bob")
    assert await keys("bob", "bob-notes") == [] and await keys("bob", "team-desk") == []
    _shared, personal = await uploads.workspace_list("boss", ws)
    assert [item.owner for item in personal] == [], "bob 的个人插件删了"
    assert await keys("alice", "team-desk") == ["row:1"], "别人的不动"


def desk_tgz(name: str = "team-desk") -> bytes:
    """带数据表的插件：共享的台账（读 use、新建 use）和按人的草稿。"""
    manifest = {"name": name, "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
                "knowwork": {"data": {"tables": {
                    "items": {"scope": "space", "fields": {"title": {"type": "text"}},
                              "access": {"read": "use", "create": "use"}},
                    "drafts": {"scope": "person", "fields": {"text": {"type": "text"}}}}}}}
    return tgz(name, manifest=manifest)


async def test_records_follow_the_installation_the_person_and_the_tier(sessionmaker, tmp_path):
    """记录接上上传插件：用的是这个人此刻生效的那一份（空间的优先于同名个人插件）和他的档位；共享表的数据归那一份安装，
    个人插件阶段写的转成空间插件时不带；删插件时那一份的记录一起删；移出成员时他按人的记录删、共享表里建的留着。"""
    ws = "ws_" + uuid.uuid4().hex[:10]
    access = AccessService(sessionmaker)
    assert await access.reload()
    await access.create_workspace(workspace_id=ws, name="插件", owner_user_id="boss")
    for user in ("alice", "bob"):
        await access.add_member("boss", ws, user, "editor")
    plugins = build_plugins(sessionmaker, access, LocalBlobStore(tmp_path))
    access.on_member_removed(plugins.uploads.forget_member)
    uploads = plugins.uploads
    records = Records(sessionmaker, uploads.data_target)
    titles = lambda result: sorted(item["title"] for item in result["records"])

    # 个人插件：本人全权；写进共享表的数据归个人那一份
    mine = await uploads.install("alice", ws, "personal", desk_tgz())
    assert (await records.me(ws, "alice", "team-desk"))["tier"] == "manage"
    await records.insert(ws, "alice", "team-desk", "items", {"title": "试的"})
    await records.insert(ws, "alice", "team-desk", "drafts", {"text": "我的草稿"})
    assert (await records.me(ws, "bob", "team-desk"))["tier"] is None

    # 转成空间插件、默认安装：空间那一份优先，共享表是空的（个人阶段的不带），按人的草稿跟着人走
    adopted = await http_free_adopt(uploads, ws, mine.id)
    await uploads.update("boss", ws, adopted, mode="on", grants={"role:editor": "use", "user:bob": "edit"})
    assert titles(await records.query(ws, "alice", "team-desk", "items", {})) == []
    assert [d["text"] for d in (await records.query(ws, "alice", "team-desk", "drafts", {}))["records"]] == ["我的草稿"]
    assert ((await records.me(ws, "alice", "team-desk"))["tier"], (await records.me(ws, "bob", "team-desk"))["tier"]) \
        == ("use", "edit")
    await records.insert(ws, "alice", "team-desk", "items", {"title": "alice 的"})
    await records.insert(ws, "bob", "team-desk", "items", {"title": "bob 的"})
    assert titles(await records.query(ws, "alice", "team-desk", "items", {})) == ["alice 的", "bob 的"]

    # 移出 bob：他按人的记录删，他在共享表里建的留着
    await records.insert(ws, "bob", "team-desk", "drafts", {"text": "bob 草稿"})
    await access.remove_member("boss", ws, "bob")
    assert titles(await records.query(ws, "alice", "team-desk", "items", {})) == ["alice 的", "bob 的"]
    assert await count_records(sessionmaker, ws, owner="bob", table="drafts") == 0

    # 删空间插件：那一份的共享记录和改动记录一起删；alice 还有个人那一份在用，她按人的草稿留着
    await uploads.remove("boss", ws, adopted)
    assert await count_records(sessionmaker, ws, table="items", installation=adopted) == 0
    assert await count_records(sessionmaker, ws, owner="alice", table="drafts") == 1
    await uploads.remove_own("alice", ws, mine.id)
    assert await count_records(sessionmaker, ws) == 0, "再没有同名插件：按人的也删，个人那一份的共享记录也删"
    assert await count_changes(sessionmaker, ws) == 0


async def http_free_adopt(uploads, ws: str, plugin_id: str) -> str:
    await uploads.submit("alice", ws, plugin_id)
    return (await uploads.adopt("boss", ws, plugin_id)).id


async def count_records(sessionmaker, ws: str, *, owner: str | None = None, table: str | None = None,
                        installation: str | None = None) -> int:
    query = select(func.count()).select_from(PluginRecord).where(PluginRecord.workspace_id == ws)
    if owner is not None:
        query = query.where(PluginRecord.owner_user_id == owner)
    if table is not None:
        query = query.where(PluginRecord.table_name == table)
    if installation is not None:
        query = query.where(PluginRecord.installation_id == installation)
    with in_workspace(ws):
        async with sessionmaker() as session:
            return int(await session.scalar(query) or 0)


async def count_changes(sessionmaker, ws: str) -> int:
    with in_workspace(ws):
        async with sessionmaker() as session:
            return int(await session.scalar(select(func.count()).select_from(PluginRecordChange)
                                            .where(PluginRecordChange.workspace_id == ws)) or 0)
