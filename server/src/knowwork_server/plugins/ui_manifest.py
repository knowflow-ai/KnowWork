"""插件包里的界面清单：package.json 的 knowwork 字段，上传时读出来、按规矩检查（只读，不执行代码）。

插件界面只有一种写法（方案 tech-design-plugin-ui §8）：应用界面，包里 ui/ 下的一个 .jsx 文件，
用 Ant Design 写的 React 组件；页面放进沙箱 iframe，由插件界面运行时编译、挂上，经桥调本插件的工具。运行时由扩展提供
（前端 features/plugin-ui/runtime.ts），没有运行时的部署照样收、检查、存界面清单，只是页面上打不开界面。
只放右侧标签（panel），同一个界面能全屏。包里自带的 HTML（file）、视图工具拼的 ChatKit 卡片（view）、对话里的卡片
（conversation）都去掉了：对话里由智能体的回答讲结果，回答下方「打开」进右侧标签。
清单写明：
- tools：插件登记的全部工具名。界面经 tools/call 只能调这里列的；试装时核对确实都登记了（trial_job.py）；
- appOnlyTools：只给界面调、不给智能体的工具（确认、批准这类代表用户本人的操作），宿主对每个智能体收掉；
- ui：每个界面的编号、标题、位置（panel）、入口文件（app）、能连的地址（connectDomains）、能加载资源的地址（resourceDomains）。
  地址照 ChatGPT Apps 的 widgetCSP（MCP Apps 规范的 _meta.ui.csp）：页面按它给这个界面生成内容安全策略（方案 tech-design-plugin-ui 8.3）。

界面除了入口还能带 ui/ 下的其他文件（库的浏览器版、样式、数据）：入口相对路径 import 它们，取界面时一起给页面（files）。

还认出官方客户端界面（dsh.client）：那是官方网页客户端的模块，我们的页面不加载，界面部分不显示、工具和技能照常；
插件页、审批页据此提示。

界面能声明的地址怎么写、ui/ 下的文件收哪些后缀、多大，只在同目录的 ui_rules.json 定一份：页面（web/src/features/plugin-ui/uiRules.json，
写内容安全策略前再滤一遍地址）和造插件的自查脚本各放一份原样的拷贝（网关镜像构建时读不到这里），测试核对逐字相同。改规则改这一份，
再原样拷过去。
"""

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

_RULES = json.loads(Path(__file__).with_name("ui_rules.json").read_text(encoding="utf-8"))

MAX_TOOLS = 64
MAX_UIS: int = _RULES["maxUis"]
MAX_UI_BYTES: int = _RULES["maxAppBytes"]
MAX_UI_FILE_BYTES: int = _RULES["maxFileBytes"]  # ui/ 下除入口外的每个文件（库的浏览器版常有一两 MB）
MAX_UI_TOTAL_BYTES: int = _RULES["maxTotalBytes"]
MAX_DOMAINS: int = _RULES["maxDomains"]
MAX_TITLE = 12
PANEL = "panel"

# 界面用得上的文件：模块（.js、.jsx、.mjs）、样式（.css）、数据（.json）；别的（说明、图片）不给页面
UI_FILE_SUFFIXES: tuple[str, ...] = tuple(_RULES["fileSuffixes"])
_TOOL = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_UI_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
_APP_FILE = re.compile(r"^ui/[A-Za-z0-9._-]+\.jsx$")
# 地址只到主机（和端口），不带路径：https://api.example.com、https://*.example.com、wss://x.example.com:8443；* 是任意地址
_DOMAIN = re.compile(_RULES["domainPattern"])


@dataclass(frozen=True)
class PluginUi:
    id: str
    title: str
    app: str  # ui/ 下的 .jsx：应用界面的源码
    placement: str = PANEL  # 只有右侧标签（能全屏）
    connect_domains: tuple[str, ...] = ()  # fetch、WebSocket 能连的地址
    resource_domains: tuple[str, ...] = ()  # 脚本、样式、图片、字体、音视频能从哪加载


@dataclass(frozen=True)
class UiManifest:
    tools: tuple[str, ...] = ()
    app_only_tools: tuple[str, ...] = ()
    ui: tuple[PluginUi, ...] = ()
    official_client: bool = False
    files: tuple[str, ...] = ()  # ui/ 下界面用得上的文件（含入口），取界面时一起给页面


class ManifestInvalid(ValueError):
    """清单不合规；message 直接给人看（archive.py 转成 ArchiveInvalid）。"""


def _invalid(message: str) -> ManifestInvalid:
    return ManifestInvalid(f"package.json 的 knowwork 清单有问题：{message}")


def _names(raw: object, field: str) -> tuple[str, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, list) or not all(isinstance(item, str) for item in raw):
        raise _invalid(f"{field} 要是工具名的列表")
    if len(raw) > MAX_TOOLS:
        raise _invalid(f"{field} 最多 {MAX_TOOLS} 个")
    bad = [item for item in raw if not _TOOL.fullmatch(item)]
    if bad:
        raise _invalid(f"工具名只能用小写字母、数字、下划线，且以字母开头：{bad[0]}")
    if len(set(raw)) != len(raw):
        raise _invalid(f"{field} 里有重复的工具名")
    return tuple(raw)


def _ui(raw: object, sizes: Mapping[str, int]) -> PluginUi:
    if not isinstance(raw, dict):
        raise _invalid("ui 里每一项要是一个对象")
    ui_id, title, placement = raw.get("id"), raw.get("title"), raw.get("placement")
    if not isinstance(ui_id, str) or not _UI_ID.fullmatch(ui_id):
        raise _invalid(f"界面编号只能用小写字母、数字、连字符：{ui_id!r}")
    if not isinstance(title, str) or not 0 < len(title.strip()) <= MAX_TITLE:
        raise _invalid(f"界面 {ui_id} 的标题要有，且不超过 {MAX_TITLE} 个字")
    if placement == "conversation":
        raise _invalid(f"界面 {ui_id}：对话里的卡片不再支持，插件界面只放右侧标签（placement 写 panel），"
                       "对话里由智能体的回答讲结果")
    if placement == "page":
        raise _invalid(f"界面 {ui_id}：左侧入口的整页还不支持，用 panel（右侧标签，能全屏）")
    if placement != PANEL:
        raise _invalid(f"界面 {ui_id} 的位置只能是 panel（右侧标签）")
    if "file" in raw or "view" in raw:
        raise _invalid(f"界面 {ui_id}：HTML 文件（file）和视图工具（view）不再支持，界面写成应用（app）："
                       "ui/ 下的一个 .jsx 文件")
    return PluginUi(id=ui_id, title=title.strip(), app=_app(ui_id, raw, sizes),
                    connect_domains=_domains(ui_id, raw, "connectDomains"),
                    resource_domains=_domains(ui_id, raw, "resourceDomains"))


def _domains(ui_id: str, raw: dict, field: str) -> tuple[str, ...]:
    value = raw.get(field)
    if value is None:
        return ()
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise _invalid(f"界面 {ui_id} 的 {field} 要是地址的列表，例如 [\"https://api.example.com\"]")
    if len(value) > MAX_DOMAINS:
        raise _invalid(f"界面 {ui_id} 的 {field} 最多 {MAX_DOMAINS} 个")
    bad = [item for item in value if item != "*" and not _DOMAIN.fullmatch(item)]
    if bad:
        raise _invalid(f"界面 {ui_id} 的 {field} 写法不对：{bad[0]}（写协议和主机，例如 https://api.example.com、"
                       "https://*.example.com，不带路径；任意地址写 *）")
    return tuple(dict.fromkeys(value))


def _ui_files(sizes: Mapping[str, int]) -> tuple[str, ...]:
    """ui/ 下界面用得上的文件：每个、合计各有上限（ui_rules.json；入口另有自己的上限）。"""
    files = sorted(path for path in sizes if path.startswith("ui/") and path.endswith(UI_FILE_SUFFIXES))
    big = next((path for path in files if sizes[path] > MAX_UI_FILE_BYTES), None)
    if big is not None:
        raise _invalid(f"界面用的文件 {big} 超过 {_mb(MAX_UI_FILE_BYTES)}")
    if sum(sizes[path] for path in files) > MAX_UI_TOTAL_BYTES:
        raise _invalid(f"ui/ 下界面用的文件合计超过 {_mb(MAX_UI_TOTAL_BYTES)}")
    return tuple(files)


def _mb(size: int) -> str:
    return f"{size // (1024 * 1024)}MB" if size >= 1024 * 1024 else f"{size // 1024}KB"


def _app(ui_id: str, raw: dict, sizes: Mapping[str, int]) -> str:
    app = raw.get("app")
    if not isinstance(app, str) or not _APP_FILE.fullmatch(app):
        raise _invalid(f"界面 {ui_id} 的 app 要是 ui/ 下的一个 .jsx 文件，例如 ui/app.jsx")
    if app not in sizes:
        raise _invalid(f"界面 {ui_id} 的文件 {app} 不在压缩包里")
    if sizes[app] > MAX_UI_BYTES:
        raise _invalid(f"界面文件 {app} 超过 {_mb(MAX_UI_BYTES)}")
    return app


def read_ui_manifest(manifest: dict, sizes: Mapping[str, int]) -> UiManifest:
    """sizes：包里每个文件（相对包根的路径）的大小。没有 knowwork 字段的包没有界面。"""
    dsh = manifest.get("dsh")
    official_client = isinstance(dsh, dict) and isinstance(dsh.get("client"), dict)
    raw = manifest.get("knowwork")
    if raw is None:
        return UiManifest(official_client=official_client)
    if not isinstance(raw, dict):
        raise _invalid("knowwork 要是一个对象")
    tools = _names(raw.get("tools"), "tools")
    app_only = _names(raw.get("appOnlyTools"), "appOnlyTools")
    if not set(app_only) <= set(tools):
        raise _invalid("appOnlyTools 里的工具都要在 tools 里")
    items = raw.get("ui") or []
    if not isinstance(items, list) or len(items) > MAX_UIS:
        raise _invalid(f"ui 要是列表，最多 {MAX_UIS} 个界面")
    uis = tuple(_ui(item, sizes) for item in items)
    if len({item.id for item in uis}) != len(uis):
        raise _invalid("ui 里有重复的界面编号")
    return UiManifest(tools=tools, app_only_tools=app_only, ui=uis, official_client=official_client,
                      files=_ui_files(sizes) if uis else ())
