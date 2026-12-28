"""插件包里的工具、后端与页面声明（方案 tech-design-plugin-redesign 第 5 节）：上传时读出来、检查，存在登记表的 page 里。

- 工具：清单 knowwork.tools 列出它登记的全部工具名，装的时候查和别的插件重不重名，试装时核对确实都登记了；
- 后端：清单 knowwork.backend 写明配置补丁里哪一行是它（module）、它提供的服务名（service）。整台宿主只装一份，页面直接调
  （宿主 plugin-backend.mjs）。没声明的，整个插件按对话装；
- 页面：DSH 官方的客户端写法，package.json 的 dsh.client 加 exports 的 ./client。客户端代码按关键字扫出它登记到哪些位置、
  代码里写着哪些外部地址，给上架的管理员看。扫描会漏，只提示，不当安全边界。

旧的界面写法（knowwork.ui、knowwork.appOnlyTools）不再支持，上传时拒绝并说明要重做。
"""

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

MAX_CLIENT_BYTES = 8 * 1024 * 1024
MAX_LISTED = 20
MAX_TOOLS = 64
PLACE_PAGE, PLACE_PANE = "page", "pane"  # 左栏菜单和整页、对话右侧
# 我们的页面开放的官方插槽 → 位置。左栏入口和整页要成对登记
_PAGE_SLOTS, _PANE_SLOTS = frozenset({"sidebar.panellist", "main"}), frozenset({"sidebar.right.pane.tab"})

_TOOL = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_SERVICE = re.compile(r"^[a-z][A-Za-z0-9]{1,39}$")
# ctx.slots.inject('插槽', …)、ctx.slots.register({ name: '插槽', … })
_SLOT = re.compile(r"""\bslots(?:\?\.|\.)(?:inject|register)\(\s*(?:\{\s*name\s*:\s*)?['"`]([a-z][A-Za-z0-9.\-]*)['"`]""")
_HOST = re.compile(r"""\b(?:https?|wss?)://([A-Za-z0-9.\-]+(?::\d+)?)""")
# 代码里常见、但不会真去连的：命名空间、框架报错里的文档链接
_NOT_CONTACTED = frozenset({"www.w3.org", "react.dev", "reactjs.org", "fb.me", "ant.design", "github.com"})


class PageInvalid(ValueError):
    """声明不合规；message 直接给人看。"""


@dataclass(frozen=True)
class PageManifest:
    backend: dict[str, str] | None = None  # {module, service}
    client: dict[str, Any] | None = None  # {file, external, places, ignored, hosts}

    def to_json(self) -> dict[str, Any]:
        """存进登记表的样子；都没有是空对象。给页面用的方法（methods）试装时才知道，由 trial_job.py 补上。"""
        return {key: value for key, value in (("backend", self.backend), ("client", self.client)) if value}


def client_file(manifest: Mapping[str, Any]) -> str | None:
    """官方客户端入口在包里的路径；没声明、写法认不出是 None。"""
    dsh, exports = manifest.get("dsh"), manifest.get("exports")
    if not isinstance(dsh, dict) or not isinstance(dsh.get("client"), dict) or not isinstance(exports, dict):
        return None
    entry = exports.get("./client")
    if isinstance(entry, dict):
        entry = entry.get("default") or entry.get("import") or entry.get("browser")
    return entry.removeprefix("./") if isinstance(entry, str) else None


def read_tools(manifest: Mapping[str, Any]) -> tuple[str, ...]:
    """knowwork.tools；顺带把旧的界面写法拒掉。没有 knowwork 字段的包没有声明工具。"""
    own = manifest.get("knowwork")
    if own is None:
        return ()
    if not isinstance(own, dict):
        raise PageInvalid("package.json 的 knowwork 要是一个对象")
    if own.get("ui") or own.get("appOnlyTools"):
        raise PageInvalid("这个插件的界面是旧写法（package.json 里的 knowwork.ui、knowwork.appOnlyTools），已经不支持。"
                          "请让智能体按现在的插件开发说明重做界面后再上传")
    tools = own.get("tools") or []
    if not isinstance(tools, list) or not all(isinstance(item, str) for item in tools):
        raise PageInvalid("knowwork.tools 要是工具名的列表")
    if len(tools) > MAX_TOOLS:
        raise PageInvalid(f"knowwork.tools 最多 {MAX_TOOLS} 个")
    bad = next((item for item in tools if not _TOOL.fullmatch(item)), None)
    if bad is not None:
        raise PageInvalid(f"工具名只能用小写字母、数字、下划线，且以字母开头：{bad}")
    if len(set(tools)) != len(tools):
        raise PageInvalid("knowwork.tools 里有重复的工具名")
    return tuple(tools)


def read_backend(manifest: Mapping[str, Any], modules: Iterable[str]) -> dict[str, str] | None:
    """modules 是配置补丁插入的那几行的模块名。"""
    own = manifest.get("knowwork")
    raw = own.get("backend") if isinstance(own, dict) else None
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise PageInvalid("knowwork.backend 要写成 { module, service }")
    module, service = raw.get("module"), raw.get("service")
    if not isinstance(service, str) or not _SERVICE.fullmatch(service):
        raise PageInvalid("knowwork.backend 的 service 是后端提供的服务名，小写字母开头，只用字母和数字，例如 contractDesk")
    if module not in tuple(modules):
        raise PageInvalid(f"knowwork.backend 的 module（{module}）要是配置补丁 cordis.patch.yml 里插入的一行")
    return {"module": str(module), "service": service}


def read_client(manifest: Mapping[str, Any], sizes: Mapping[str, int], code: str) -> dict[str, Any] | None:
    """code 是客户端入口的内容。"""
    file = client_file(manifest)
    if file is None:
        return None
    if file not in sizes:
        raise PageInvalid(f"package.json 里 exports 的 ./client 指向的 {file} 不在压缩包里")
    if sizes[file] > MAX_CLIENT_BYTES:
        raise PageInvalid(f"页面代码 {file} 超过 {MAX_CLIENT_BYTES // (1024 * 1024)}MB")
    declared = manifest["dsh"]["client"].get("external")
    external = [item for item in declared if isinstance(item, str)][:MAX_LISTED] if isinstance(declared, list) else []
    slots = set(_SLOT.findall(code))
    places = [place for place, needed in ((PLACE_PAGE, _PAGE_SLOTS), (PLACE_PANE, _PANE_SLOTS)) if needed <= slots]
    hosts = sorted({host.lower() for host in _HOST.findall(code)} - _NOT_CONTACTED)
    return {"file": file, "external": external, "places": places,
            "ignored": sorted(slots - _PAGE_SLOTS - _PANE_SLOTS)[:MAX_LISTED], "hosts": hosts[:MAX_LISTED]}
