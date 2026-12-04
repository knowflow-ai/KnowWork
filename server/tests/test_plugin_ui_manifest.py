"""插件包里的界面清单（package.json 的 knowwork 字段）：上传时读出来、按规矩检查，不合规的当场说明。"""

import io
import json
import tarfile
from pathlib import Path

import pytest

from knowwork_server.plugins import ui_manifest
from knowwork_server.plugins.archive import ArchiveInvalid, inspect_archive
from knowwork_server.plugins.ui_manifest import PluginUi

APP = b"import { Button } from 'antd';\nexport default function App() { return <Button>OK</Button>; }\n"


def tgz(knowwork=None, *, extra=None, client=False) -> bytes:
    manifest = {"name": "@kw-demo/contract-desk", "version": "1.0.0", "dsh": {"bundle": {"patch": "./cordis.patch.yml"}}}
    if client:
        manifest["dsh"]["client"] = {"platform": "web"}
    if knowwork is not None:
        manifest["knowwork"] = knowwork
    files = {"package.json": json.dumps(manifest).encode(),
             "cordis.patch.yml": b"- insert:\n    - id: desk\n      name: '@kw-demo/contract-desk'\n",
             "index.js": b"export function apply() {}\n", **(extra if extra is not None else {"ui/app.jsx": APP})}
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, content in files.items():
            info = tarfile.TarInfo(f"package/{path}")
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


DESK = {
    "tools": ["desk_register", "desk_status", "desk_confirm"],
    "appOnlyTools": ["desk_confirm"],
    "ui": [{"id": "desk", "title": "合同审查台", "placement": "panel", "app": "ui/app.jsx", "connectDomains": []}],
}


def test_reads_tools_ui_and_app_only_tools():
    found = inspect_archive(tgz(DESK)).ui_manifest
    assert found.tools == ("desk_register", "desk_status", "desk_confirm")
    assert found.app_only_tools == ("desk_confirm",)
    assert found.ui == (PluginUi(id="desk", title="合同审查台", app="ui/app.jsx", placement="panel"),)
    assert found.official_client is False


def test_packages_without_a_manifest_have_no_ui_and_official_client_ui_is_noticed():
    plain = inspect_archive(tgz()).ui_manifest
    assert (plain.tools, plain.app_only_tools, plain.ui, plain.official_client) == ((), (), (), False)
    assert inspect_archive(tgz(client=True)).ui_manifest.official_client is True


def ui(**changes) -> dict:
    return {**DESK, "ui": [{**DESK["ui"][0], **changes}]}


def without(key: str) -> dict:
    return {**DESK, "ui": [{k: v for k, v in DESK["ui"][0].items() if k != key}]}


@pytest.mark.parametrize(("knowwork", "extra", "fragment"), [
    ("ui", None, "knowwork"),
    ({"tools": ["Bad-Name"]}, None, "工具名"),
    ({"tools": ["a_b", "a_b"]}, None, "重复"),
    ({"tools": ["a_b"], "appOnlyTools": ["c_d"]}, None, "appOnlyTools"),
    (ui(placement="conversation"), None, "对话里的卡片不再支持"),
    (ui(placement="page"), None, "整页"),
    (ui(placement="sidebar"), None, "位置"),
    (without("app"), None, ".jsx"),
    (ui(app="app.jsx"), None, "ui/"),
    (ui(app="ui/app.html"), None, ".jsx"),
    (ui(app="ui/missing.jsx"), None, "不在"),
    (ui(file="ui/app.jsx"), None, "不再支持"),
    (ui(view="desk_view"), None, "不再支持"),
    (ui(connectDomains="https://example.com"), None, "connectDomains"),
    (ui(connectDomains=["example.com"]), None, "connectDomains"),
    (ui(resourceDomains=["https://cdn.example.com/lib.js"]), None, "resourceDomains"),
    (ui(connectDomains=[f"https://h{i}.example.com" for i in range(33)]), None, "32"),
    (DESK, {"ui/app.jsx": APP, "ui/lib/big.js": b"x" * (4 * 1024 * 1024 + 1)}, "4MB"),
    (ui(id="Desk Page"), None, "编号"),
    (ui(title=""), None, "标题"),
    (ui(title="一个特别特别特别长的界面标题"), None, "标题"),
    ({**DESK, "ui": [DESK["ui"][0], DESK["ui"][0]]}, None, "重复"),
    (DESK, {"ui/app.jsx": b"x" * (512 * 1024 + 1)}, "512KB"),
])
def test_rejects_what_the_page_cannot_host(knowwork, extra, fragment):
    with pytest.raises(ArchiveInvalid) as caught:
        inspect_archive(tgz(knowwork, extra=extra))
    assert fragment in str(caught.value), str(caught.value)


def test_ui_may_reach_declared_domains_and_bring_its_own_files():
    """照 ChatGPT Apps 的 widgetCSP（MCP Apps 的 _meta.ui.csp）：界面声明能连的、能加载资源的地址；ui/ 下的其他文件（库、样式、数据）
    随界面给页面。ui/ 里的脚本在浏览器沙箱里跑，不算宿主代码的能力；界面声明了地址就多一项「界面联网」。"""
    declared = ui(connectDomains=["https://api.example.com", "wss://*.example.com:8443"], resourceDomains=["*"])
    lib = b"module.exports = { parse: () => fetch('https://x') };\n"
    found = inspect_archive(tgz(declared, extra={"ui/app.jsx": APP, "ui/lib/parse.js": lib,
                                                 "ui/app.css": b".a{}", "ui/readme.txt": b"x"}))
    [desk] = found.ui_manifest.ui
    assert desk.connect_domains == ("https://api.example.com", "wss://*.example.com:8443")
    assert desk.resource_domains == ("*",)
    assert found.ui_manifest.files == ("ui/app.css", "ui/app.jsx", "ui/lib/parse.js"), "只给界面用得上的几种文件"
    assert found.capabilities == ("ui-network",), "ui/ 里的 fetch 不算宿主联网"
    assert inspect_archive(tgz(DESK)).capabilities == ()


def test_page_copy_of_the_ui_rules_is_identical():
    """页面写内容安全策略前按同一份规则再滤一遍地址；网关镜像构建时读不到这里，放的是原样拷贝，改了这边要拷过去。"""
    rules = Path(ui_manifest.__file__).with_name("ui_rules.json")
    page = Path(__file__).resolve().parents[2] / "web" / "src" / "features" / "plugin-ui" / "uiRules.json"
    assert page.read_text(encoding="utf-8") == rules.read_text(encoding="utf-8"), f"把 {rules} 原样拷到 {page}"
    assert ui_manifest.MAX_UI_FILE_BYTES == 4 * 1024 * 1024 and ui_manifest.UI_FILE_SUFFIXES[0] == ".js"

