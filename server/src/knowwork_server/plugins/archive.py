"""上传的插件压缩包（.tgz）的检查：能不能当 DSH 的插件包装上，用到了哪些能力。只读压缩包，不执行里面的任何代码。

插件包是 DSH 官方的 bundle 形态：一个 npm 包，package.json 里用 dsh.bundle.patch 指向一份配置补丁（声明要加载哪些
插件）。布局同 npm pack 的产物：所有内容在唯一的顶层目录下（通常叫 package/）。依赖要自己打进包里
（bundledDependencies）：装的时候解开即用，不联网、不跑包管理器。

限制：压缩包不超过 100MB、解开后不超过 400MB、条目不超过 3 万个；只收普通文件和目录（符号链接、硬链接、设备文件
一律拒绝）；拒绝绝对路径和越出顶层目录的路径。

官方包（@deepseek-ai/ 开头的）不用打进包里，但要写在 peerDependencies 里：宿主按这份声明把它们接到自己那一份上
（实测：没声明的，插件放在宿主目录以外时导入失败、整个插件加载不了）。上传时查一遍，漏了当场说明。

静态扫描只看插件自己的代码（不看它带的 node_modules），按关键字找它用到的能力，结果给上传的人和管理员看：只提示、不拦。
压过或混淆过的代码可能扫不全，所以它不是安全边界：空间插件靠空间管理员审核后才进共享宿主，个人插件只在本人的电脑上跑。

插件页上给人看的标题、一句话说明、说明文档、组件清单，照 DSH 官方插件页（dsh-client-ui-plugin-manager、
dsh-plugin-detail，0.2.2-rc.5）的取法从包里读，同样只读文件、不执行代码：
- 标题、说明取语言文件 locale/<语言>.json 的 meta.title、meta.description（先中文后英文），没有就用 package.json 的
  description 和包名；
- 说明文档：先中文后英文，哪个语言文件的 meta.detail 指了一份 Markdown 就用它，都没指就用包里的 README；指了但不合规矩
  或文件不在的，官方是报读取失败、不退回 README，我们同样不显示（不拦上传）；
- 组件清单：配置补丁里插入的那几行（cordis:group 分组展开），用包本身的就用上面的标题和说明，别的只写模块名
  （官方对子路径插件读它导出的语言文件，要执行代码才知道，这里不做）。

package.json 的 knowwork 字段（工具、后端）和官方客户端页面另在 page_manifest.py 读和检查。
"""

import hashlib
import io
import json
import posixpath
import re
import tarfile
import zlib
from collections.abc import Callable
from dataclasses import dataclass, field

import yaml

from .data_tables import TablesInvalid, parse_tables
from .page_manifest import PageInvalid, PageManifest, client_file, read_backend, read_client, read_tools
from .placement import foreign_modules

MAX_ARCHIVE_BYTES = 100 * 1024 * 1024
MAX_UNPACKED_BYTES = 400 * 1024 * 1024
MAX_ENTRIES = 30_000
MAX_MANIFEST_BYTES = 256 * 1024
MAX_SCANNED_FILE_BYTES = 8 * 1024 * 1024  # 打成一个文件的客户端代码有到 5MB 的
MAX_SCANNED_TOTAL_BYTES = 32 * 1024 * 1024
MAX_DESCRIPTION_CHARS = 500
MAX_TITLE_CHARS = 80
MAX_DOC_BYTES = 256 * 1024  # 单个语言文件、说明文档、补丁文件
MAX_DOCS_TOTAL_BYTES = 4 * 1024 * 1024
MAX_DETAIL_CHARS = 64 * 1024  # 存库的说明文档，超了截断
MAX_COMPONENTS = 64
LANGUAGES = ("zh", "en")  # 界面只有中文；官方的语言链最后是英文
_README = ("README.md", "readme.md", "Readme.md", "README.markdown", "README")
# 要留下来读的文本：语言文件、Markdown、补丁（YAML）、没有后缀的 README
_DOC = re.compile(r"^(?:locale/[A-Za-z0-9-]+\.json|.+\.(?:md|markdown|ya?ml)|README)$")
_DETAIL_PATH = re.compile(r"^[^\\:]+\.(?:md|markdown)$")

# npm 包名：可带 @scope/，小写字母、数字、点、下划线、连字符
NAME_PATTERN = re.compile(r"^(?:@[a-z0-9][a-z0-9._-]{0,48}/)?[a-z0-9][a-z0-9._-]{0,63}$")
VERSION_PATTERN = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]{0,40}$")
_CODE_SUFFIXES = (".js", ".mjs", ".cjs", ".ts", ".mts", ".cts")

OFFICIAL_CONFIG = "official-config"
# 官方客户端里有配置页的插件：往官方插件管理页的配置插槽，或官方设置里登记了自己的（桌面端单页模式能单独打开）
_CONFIG_SEAT = re.compile(r"""['"`](?:plugins\.(?:bundle|row)\.config|settings\.section)['"`]""")

# 能力 → 命中的写法。键的顺序就是界面上的顺序
_CAPABILITIES: tuple[tuple[str, re.Pattern[str] | None], ...] = (
    ("fs", re.compile(r"""['"](?:node:)?fs(?:/promises)?['"]""")),
    ("fs-write", None),  # 导入了 fs 又用到写的方法，见 _writes_files
    ("process", re.compile(r"""['"](?:node:)?(?:child_process|cluster)['"]""")),
    ("threads", re.compile(r"""['"](?:node:)?worker_threads['"]""")),
    ("all-sessions", None),  # 能读到宿主上全部会话，见 _ALL_SESSIONS
    ("network", re.compile(r"""['"](?:node:)?(?:https?|http2|net|dgram|tls|dns)['"]|\bfetch\s*\(|\bWebSocket\b"""
                           r"""|['"](?:undici|axios|node-fetch|got|ws)['"]""")),
    ("env", re.compile(r"\bprocess\.env\b")),
    ("llm-stream", re.compile(r"""['"]llm/stream['"]""")),
    # 用调它的智能体调这段对话里的工具（知识库、MCP）、派子智能体：权限不超过用的人，列出来给审批的人看
    ("agent-tools", re.compile(r"\.tools\.execute\s*\(")),
    ("subagents", re.compile(r"\bstartActivation\s*\(")),
    (OFFICIAL_CONFIG, _CONFIG_SEAT),
)
CAPABILITY_KEYS = tuple(key for key, _ in _CAPABILITIES)
# 读宿主上全部会话的写法：DSH 官方专管全部会话的服务（查询、持久化、会话控制、跨会话引用），或把会话、智能体整个列出来。
# 桌面端的宿主只有一个人的会话；共享宿主上是所有人的，官方服务不分是谁的。按编号取自己这段会话（sessions.get）不算
_ALL_SESSIONS = re.compile(r"\b(?:sessionQuery|sessionPersistence|sessionController|sessionReferenceResolver"
                           r"|listSessions|searchSessions)\b|\b(?:sessions|agents)(?:\?\.|\.)list\s*\(")
_FS_IMPORT = next(pattern for key, pattern in _CAPABILITIES if key == "fs")
# 只认 Node 才有这么叫的写法，不认 rm、cp、rename 这类太短的；经官方 ctx.fs 写的落在会话的执行环境里，不算
_FS_WRITE = re.compile(r"(?<!ctx\.fs\.)\b(?:writeFile|appendFile|mkdir|mkdtemp|unlink|copyFile|rmdir)(?:Sync)?\b"
                       r"|\b(?:createWriteStream|rmSync|renameSync|cpSync)\b")
# 代码里导入的官方包：import … from '@deepseek-ai/x'、import('@deepseek-ai/x/y')、require('@deepseek-ai/x')
_OFFICIAL_IMPORT = re.compile(r"""(?:from\s*|import\s*\(?\s*|require\s*\(\s*)['"](@deepseek-ai/[a-z0-9][a-z0-9._-]*)""")
_BUNDLED_OFFICIAL = re.compile(r"^node_modules/(@deepseek-ai/[a-z0-9][a-z0-9._-]*)/")
# 代码里的相对引用（import … from './x'、import('../x')、require('./x')）：宿主代码不许引 ui/ 下的文件（见 _scannable）
# startActivation({ … outputSchema … })：只看调用附近，别的地方（带进来的 MCP 库等）出现 outputSchema 不算
_OLD_SUBAGENT_RESULT = re.compile(r"\bstartActivation\s*\([\s\S]{0,1500}?\boutputSchema\s*[:,}]")
_IMPORT = re.compile(r"""(?:from\s*|import\s*\(?\s*|require\s*\(\s*)['"]([^'"]+)['"]""")
_RELATIVE_IMPORT = re.compile(r"""(?:from\s*|import\s*\(?\s*|require\s*\(\s*)['"](\.{1,2}/[^'"]*)['"]""")


class ArchiveInvalid(ValueError):
    """压缩包不能当插件装；message 直接给人看。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Component:
    """组件清单里的一行：包里配置补丁插入的一个插件。"""

    id: str
    module: str
    title: str
    description: str = ""


@dataclass(frozen=True)
class InspectedArchive:
    name: str
    version: str
    description: str
    digest: str  # 整个压缩包的 SHA-256，对象存储与宿主上的缓存目录都按它寻址
    size: int
    capabilities: tuple[str, ...]
    title: str = ""  # 作者在语言文件里写的标题；没写为空，界面上显示包名
    detail: str = ""  # 说明文档（Markdown）
    components: tuple[Component, ...] = ()
    tools: tuple[str, ...] = ()  # 清单里声明的工具名（knowwork.tools）
    # 配置补丁里插入新条目以外的操作（停用、改动别的条目、往别的分组里插），按条目编号列；空间插件要进共享宿主，有这些不收
    other_patches: tuple[str, ...] = ()
    # 配置补丁插入的、不是加载本包代码的模块（包名或包名/子路径以外的，分组展开）；空间插件要进共享宿主，有这些不能给云端对话用
    foreign_modules: tuple[str, ...] = ()
    # 清单里声明的数据表（knowwork.data.tables，data_tables.py 规整过的样子：表名 → 声明）
    data_tables: dict = field(default_factory=dict)
    page: PageManifest = field(default_factory=PageManifest)  # 后端与页面（page_manifest.py）


def safe_path(raw: str) -> str:
    if not raw or "\x00" in raw or "\\" in raw or raw.startswith("/"):
        raise ArchiveInvalid("unsafe_path", "压缩包里有不安全的路径")
    # 带 .. 的一律不收（不先规整再判断：package/../x 规整后看着在里面，解开时却落在插件目录外）
    if ".." in raw.split("/"):
        raise ArchiveInvalid("unsafe_path", "压缩包里的路径越出了插件目录")
    normalized = posixpath.normpath(raw)
    if normalized in ("", "."):
        raise ArchiveInvalid("unsafe_path", "压缩包里有不安全的路径")
    return normalized


def _manifest(raw: bytes) -> dict:
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ArchiveInvalid("invalid_manifest", "package.json 不是合法的 JSON") from error
    if not isinstance(manifest, dict):
        raise ArchiveInvalid("invalid_manifest", "package.json 不是合法的 JSON")
    return manifest


def _identity(manifest: dict) -> tuple[str, str, str, str]:
    name, version = manifest.get("name"), manifest.get("version")
    if not isinstance(name, str) or not NAME_PATTERN.fullmatch(name):
        raise ArchiveInvalid("invalid_name", "package.json 里的 name 不是合法的包名")
    if not isinstance(version, str) or not VERSION_PATTERN.fullmatch(version):
        raise ArchiveInvalid("invalid_version", "package.json 里的 version 要写成 1.2.3 这样的版本号")
    dsh = manifest.get("dsh")
    bundle = dsh.get("bundle") if isinstance(dsh, dict) else None
    patch = bundle.get("patch") if isinstance(bundle, dict) else None
    if not isinstance(patch, str) or not patch.strip():
        raise ArchiveInvalid("not_a_bundle", "这不是 DSH 的插件包：package.json 里没有 dsh.bundle.patch")
    description = manifest.get("description")
    return name, version, safe_path(patch), (description if isinstance(description, str) else "")[:MAX_DESCRIPTION_CHARS]


def inspect_archive(data: bytes) -> InspectedArchive:
    """同步、吃 CPU：调用方放到线程里跑。"""
    if not data:
        raise ArchiveInvalid("empty_archive", "上传的文件是空的")
    if len(data) > MAX_ARCHIVE_BYTES:
        raise ArchiveInvalid("archive_too_large", f"压缩包超过 {MAX_ARCHIVE_BYTES // (1024 * 1024)}MB 上限")
    try:
        return _inspect(data)
    except (tarfile.TarError, EOFError, OSError) as error:
        raise ArchiveInvalid("invalid_archive", "上传的文件不是合法的 .tgz 或 .zip 压缩包") from error


def _inspect(data: bytes) -> InspectedArchive:
    roots: set[str] = set()
    sizes: dict[str, int] = {}  # 包里每个文件的大小（核对清单里写的文件在不在包里用）
    manifest: dict | None = None
    found: dict[str, set[str]] = {}  # 文件 → 在里面扫到的能力
    reads_all: set[str] = set()  # 有读全部会话的写法的文件
    imported: set[str] = set()
    imports: dict[str, set[str]] = {}  # 文件 → 它引用的模块、文件（照写法原样）
    bundled: set[str] = set()
    docs: dict[str, str] = {}
    clients: dict[str, str] = {}  # 可能是页面代码的文件（package.json 不一定先出现，读完再认）
    unpacked = scanned = entries = kept = 0
    # 流式读（r|gz）：一边解压一边看条目，不把解开的内容留在内存里；解开的总量按条目头里声明的大小先算、超了就停
    with tarfile.open(fileobj=io.BytesIO(data), mode="r|gz") as archive:
        for member in archive:
            entries += 1
            if entries > MAX_ENTRIES:
                raise ArchiveInvalid("too_many_files", f"压缩包里的条目超过 {MAX_ENTRIES} 个")
            path = safe_path(member.name)
            root, _, inner = path.partition("/")
            roots.add(root)
            if len(roots) > 1:
                raise ArchiveInvalid("unexpected_layout", "压缩包里只能有一个顶层目录（用 npm pack 打出来的就是）")
            if member.isdir():
                continue
            if not member.isfile():
                raise ArchiveInvalid("link_not_allowed", "压缩包里不能有符号链接、硬链接或设备文件；依赖请打成普通文件")
            unpacked += member.size
            if unpacked > MAX_UNPACKED_BYTES:
                raise ArchiveInvalid("unpacked_too_large", f"解开后超过 {MAX_UNPACKED_BYTES // (1024 * 1024)}MB 上限")
            sizes[inner] = member.size
            own = _BUNDLED_OFFICIAL.match(inner)
            if own:
                bundled.add(own.group(1))
            if inner == "package.json":
                if member.size > MAX_MANIFEST_BYTES:
                    raise ArchiveInvalid("invalid_manifest", "package.json 太大")
                manifest = _manifest(_read(archive, member))
            elif _keepable(inner, member.size) and kept + member.size <= MAX_DOCS_TOTAL_BYTES:
                kept += member.size
                docs[inner] = _read(archive, member).decode("utf-8", errors="replace")
            elif _scannable(inner, member.size) and scanned + member.size <= MAX_SCANNED_TOTAL_BYTES:
                scanned += member.size
                text = _read(archive, member).decode("utf-8", errors="ignore")
                hits = found.setdefault(inner, set())
                hits.update(key for key, pattern in _CAPABILITIES if pattern is not None and pattern.search(text))
                if _FS_IMPORT.search(text) and _FS_WRITE.search(text):
                    hits.add("fs-write")
                if _ALL_SESSIONS.search(text):
                    reads_all.add(inner)
                if "slots" in text:
                    clients[inner] = text
                imported.update(_OFFICIAL_IMPORT.findall(text))
                imports[inner] = set(_IMPORT.findall(text))
                _refuse_ui_imports(inner, text)
                _refuse_old_subagent_results(inner, text)
    if manifest is None:
        raise ArchiveInvalid("missing_manifest", "压缩包里没有 package.json（要在顶层目录下）")
    name, version, patch, description = _identity(manifest)
    if patch not in sizes:
        raise ArchiveInvalid("missing_patch", f"package.json 里 dsh.bundle.patch 指向的 {patch} 不在压缩包里")
    peers = manifest.get("peerDependencies")
    missing = sorted(imported - bundled - set(peers if isinstance(peers, dict) else ()))
    if missing:
        raise ArchiveInvalid("undeclared_peer", "代码里用到的官方包没有写进 package.json 的 peerDependencies，装上后会加载失败："
                             + "、".join(missing[:5]))
    try:
        tools = read_tools(manifest)
    except PageInvalid as error:
        raise ArchiveInvalid("invalid_tools", str(error)) from error
    _require_rows(docs.get(patch), name, bool(tools))
    data_tables = _data_tables(manifest)
    title, description = _presentation(docs, name, description)
    # 只在浏览器里跑的代码碰不到宿主：扫到的能力只留「有配置页」
    components = _components(docs.get(patch), name, title, description)
    client_only = _client_only(manifest)
    if _host_loads(client_only, name, imports, {item.module for item in components}):
        client_only = set()
    capabilities = {key for inner, hits in found.items() for key in hits
                    if inner not in client_only or key == OFFICIAL_CONFIG}
    if reads_all - client_only:
        capabilities.add("all-sessions")
    try:
        page = PageManifest(backend=read_backend(manifest, (item.module for item in components)),
                            client=read_client(manifest, sizes, clients.get(client_file(manifest) or "", "")))
    except PageInvalid as error:
        raise ArchiveInvalid("invalid_page", str(error)) from error
    return InspectedArchive(name=name, version=version, description=description,
                            digest=hashlib.sha256(data).hexdigest(), size=len(data),
                            capabilities=_capabilities(capabilities, page.client is not None),
                            title=title, detail=_detail(docs),
                            components=components, page=page,
                            tools=tools, other_patches=_other_patches(docs.get(patch)),
                            foreign_modules=_foreign_modules(docs.get(patch), name),
                            data_tables=data_tables)


def _capabilities(found: set[str], has_client: bool) -> tuple[str, ...]:
    if not has_client:  # 没声明官方客户端界面的，代码里碰巧有这几个词
        found = found - {OFFICIAL_CONFIG}
    return tuple(key for key in CAPABILITY_KEYS if key in found)


def _data_tables(manifest: dict) -> dict:
    own = manifest.get("knowwork")
    try:
        tables = parse_tables(own.get("data") if isinstance(own, dict) else None)
    except TablesInvalid as error:
        raise ArchiveInvalid("invalid_data_tables", f"清单里的数据表写得不对：{error}") from error
    return {name: table.to_json() for name, table in tables.items()}


def _refuse_ui_imports(inner: str, text: str) -> None:
    """ui/ 下是页面的源码，不扫能力（见 _scannable），宿主代码要是引用它们，扫描就被绕过去了：直接拒绝。"""
    for spec in _RELATIVE_IMPORT.findall(text):
        target = posixpath.normpath(posixpath.join(posixpath.dirname(inner), spec))
        if target == "ui" or target.startswith("ui/"):
            raise ArchiveInvalid("host_imports_ui", f"宿主代码 {inner} 引用了 ui/ 下的 {spec}：ui/ 下只放页面的源码，"
                                 "宿主代码要用的放到别的目录")


def _refuse_old_subagent_results(inner: str, text: str) -> None:
    """派子智能体时用 outputSchema 要结构化结果：DSH 0.4 去掉了，装上后每次都当没办完。直接拒绝，说清怎么改。"""
    if _OLD_SUBAGENT_RESULT.search(text):
        raise ArchiveInvalid("old_subagent_result", f"{inner} 派子智能体时用了 outputSchema，这个写法已经不支持，装上后拿不到结果。"
                             "请让智能体按现在的插件开发说明改（登记一个交结果的工具，让子智能体调它）后重新上传")


def _client_only(manifest: dict) -> set[str]:
    """官方客户端界面的入口文件（exports 的 ./client）：只在浏览器里跑，不进共享宿主；它同时是宿主入口的不算。"""
    exports = manifest.get("exports")
    if not isinstance(exports, dict):
        return set()

    def files(entry: object) -> set[str]:
        if isinstance(entry, str):
            return {entry.removeprefix("./")}
        return set().union(*(files(item) for item in entry.values())) if isinstance(entry, dict) else set()

    host = files({key: value for key, value in exports.items() if key != "./client"}) | files(manifest.get("main"))
    return files(exports.get("./client")) - host


def _host_loads(client: set[str], name: str, imports: dict[str, set[str]], modules: set[str]) -> bool:
    """页面入口也会在宿主里跑：配置补丁直接加载它，或宿主代码引用了它（按路径，可以不写后缀；或按包名的 ./client）。"""
    own = f"{name}/client"
    if own in modules:
        return True
    paths = client | {posixpath.splitext(path)[0] for path in client}
    return any(spec == own or (spec.startswith(".") and posixpath.normpath(posixpath.join(posixpath.dirname(inner), spec)) in paths)
               for inner, specs in imports.items() if inner not in client for spec in specs)


def _scannable(inner: str, size: int) -> bool:
    """ui/ 下是页面的源码（含库的浏览器版），编好的在 exports 的 ./client 里，装上后不跑它，不扫。
    宿主代码引用 ui/ 下的文件会被拒（_refuse_ui_imports），扫描绕不过去。"""
    return (inner.endswith(_CODE_SUFFIXES) and size <= MAX_SCANNED_FILE_BYTES
            and "node_modules/" not in f"/{inner}" and not inner.startswith("ui/"))


def _read(archive: tarfile.TarFile, member: tarfile.TarInfo) -> bytes:
    handle = archive.extractfile(member)
    return handle.read() if handle is not None else b""


def _keepable(inner: str, size: int) -> bool:
    return size <= MAX_DOC_BYTES and "node_modules/" not in f"/{inner}" and bool(_DOC.fullmatch(inner))


def _meta(docs: dict[str, str], language: str) -> dict:
    """locale/<语言>.json 的 meta；没有或不合法时为空。"""
    raw = docs.get(f"locale/{language}.json")
    if raw is None:
        return {}
    try:
        meta = json.loads(raw).get("meta")
    except (json.JSONDecodeError, AttributeError):
        return {}
    return meta if isinstance(meta, dict) else {}


def _text(value: object, limit: int) -> str:
    return " ".join(value.split())[:limit] if isinstance(value, str) else ""


def _presentation(docs: dict[str, str], name: str, fallback: str) -> tuple[str, str]:
    """标题和一句话说明：语言文件里先中文后英文，说明最后退回 package.json 的 description。"""
    metas = [_meta(docs, language) for language in LANGUAGES]
    title = next((text for meta in metas if (text := _text(meta.get("title"), MAX_TITLE_CHARS))), "")
    description = next((text for meta in metas if (text := _text(meta.get("description"), MAX_DESCRIPTION_CHARS))),
                       fallback)
    return title, description


def _detail_path(value: object) -> str | None:
    if not isinstance(value, str) or not _DETAIL_PATH.fullmatch(value):
        return None
    parts = value.split("/")
    return None if any(part in ("", ".", "..") for part in parts) else value


def _detail(docs: dict[str, str]) -> str:
    """说明文档：先中文后英文，语言文件的 meta.detail 指的那份；都没指就用 README。"""
    for language in LANGUAGES:
        meta = _meta(docs, language)
        if "detail" in meta:
            path = _detail_path(meta["detail"])
            return _clean(docs[path]) if path and path in docs else ""
    return next((_clean(docs[name]) for name in _README if name in docs), "")


def _clean(text: str) -> str:
    """去掉开头的 BOM 和 YAML 头（官方同样去掉），太长的截断。"""
    text = text.removeprefix("\ufeff")
    if text.startswith(("---\n", "---\r\n")):
        end = re.search(r"\r?\n---[ \t]*(?:\r?\n|$)", text[3:])
        if end:
            text = text[3 + end.end():]
    return text.strip()[:MAX_DETAIL_CHARS]


def _rows(items: object, depth: int = 0) -> list[tuple[str, str]]:
    """补丁里插入的插件行：(id, 模块名)；分组（cordis:group）展开它下面的行。"""
    found: list[tuple[str, str]] = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        module = item.get("name")
        if module == "cordis:group" or item.get("group") is True:
            if depth < 4:
                found.extend(_rows(item.get("config"), depth + 1))
        elif isinstance(module, str) and module:
            row_id = item.get("id")
            found.append((row_id[:64] if isinstance(row_id, str) else "", module[:200]))
    return found


class _PatchLoader(yaml.SafeLoader):
    """读配置补丁：cordis 的自定义标签（!!js 这类，宿主加载时才求值）在这里只当普通值，不报错、不求值。"""


def _any_tag(loader: yaml.SafeLoader, _suffix: str, node: yaml.Node) -> object:
    if isinstance(node, yaml.ScalarNode):
        return loader.construct_scalar(node)
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_mapping(node, deep=True) if isinstance(node, yaml.MappingNode) else None


_PatchLoader.add_multi_constructor("!", _any_tag)
_PatchLoader.add_multi_constructor("tag:yaml.org,2002:js", _any_tag)

UNREADABLE_PATCH = "（读不出来）"


def _operations(patch: str) -> list | None:
    """配置补丁的操作列表；读不出来是 None"""
    try:
        operations = yaml.load(patch, Loader=_PatchLoader)
    except yaml.YAMLError:
        return None
    return operations if isinstance(operations, list) else None


def _other_patches(patch: str | None) -> tuple[str, ...]:
    """插入新条目（顶层 `- insert: [...]`）以外的操作，同宿主 uploaded-plugins.mjs 的 rowsOf：那边只装插入行、其余跳过，
    这边上传空间插件时就说清楚。"""
    if not patch:
        return ()
    operations = _operations(patch)
    if operations is None:
        return (UNREADABLE_PATCH,)
    found = []
    for operation in operations:
        if isinstance(operation, dict) and isinstance(operation.get("insert"), list) and "id" not in operation:
            continue
        label = operation.get("id") if isinstance(operation, dict) else None
        found.append(str(label)[:64] if label is not None
                     else ",".join(map(str, operation))[:64] if isinstance(operation, dict) else str(operation)[:64])
    return tuple(found)


def _require_rows(patch: str | None, name: str, has_code: bool) -> None:
    """照官方 Creator 装包时的规矩（dsh-creation-recommendations：补丁添加该新包自身的条目）：补丁至少插入一行，不然什么都
    不加载；声明了工具的插件，要有一行加载本包自己的代码（行的 name 是包名或它的子路径）。只装官方包的配置包
    （接 MCP 这类）不要求自己的行。出过：补丁编成别的样子、行的 name 写成标题，装上了插件代码却从来没加载。"""
    try:
        operations = yaml.load(patch, Loader=_PatchLoader) if patch else None
    except yaml.YAMLError:
        return  # YAML 本身坏了不在这里判（空间插件那条规则会拒；个人插件装上后宿主核对它跑没跑起来）
    # 读得出来但不是操作列表（编成 cordis: plugins: 这类样子）照样算没有插入行
    rows = [row for operation in operations if isinstance(operation, dict) for row in _rows(operation.get("insert"))] \
        if isinstance(operations, list) else []
    template = f"照模板写成「- insert:」下面一行，id 是 '{name}:main'，name 是 '{name}'"
    if not rows:
        raise ArchiveInvalid("no_rows", f"配置补丁 cordis.patch.yml 没有插入任何插件行，装上后什么都不会加载：{template}")
    if has_code and not any(module == name or module.startswith(f"{name}/") for _row, module in rows):
        raise ArchiveInvalid("no_own_row", f"配置补丁里没有加载本插件代码的行（行的 name 要是包名 {name}），装上后工具都用不了："
                             + template)


def _foreign_modules(patch: str | None, name: str) -> tuple[str, ...]:
    """补丁插入的别的模块（照官方 Creator 的打包规则，插入的只能是本包或本包导出的）：去重，按出现的先后。"""
    operations = _operations(patch) if patch else None
    return foreign_modules(name, (module for operation in operations or () if isinstance(operation, dict)
                                  for _row, module in _rows(operation.get("insert"))))[:MAX_COMPONENTS]


def _components(patch: str | None, name: str, title: str, description: str) -> tuple[Component, ...]:
    if not patch:
        return ()
    operations = _operations(patch)
    if operations is None:
        return ()
    rows = [row for operation in (operations if isinstance(operations, list) else [])
            if isinstance(operation, dict) for row in _rows(operation.get("insert"))]
    return tuple(
        Component(id=row_id, module=module, title=title or name, description=description) if module == name
        else Component(id=row_id, module=module, title=module)
        for row_id, module in rows[:MAX_COMPONENTS])


def read_files(data: bytes, limit: Callable[[str], int | None]) -> dict[str, bytes]:
    """一趟读完压缩包里要的文件：limit(相对包根的路径) 给这个文件的大小上限，不要的给 None；超过上限的、找不到的
    不在结果里。上传时已经检查过布局。同步、吃 CPU：调用方放到线程里跑。"""
    found: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r|gz") as archive:
        for member in archive:
            path = member.name.partition("/")[2]
            cap = limit(path) if member.isfile() else None
            if cap is not None and member.size <= cap:
                found[path] = _read(archive, member)
    return found


@dataclass(frozen=True)
class Survey:
    """补齐依赖前后要看的几样（npm_fetch.py）。"""

    names: frozenset[str]  # 全部普通文件相对包根的路径
    manifest: bytes | None  # 包自己的 package.json
    imports: frozenset[str]  # 插件自己的代码导入的官方包（同上传检查的看法：不看它带的依赖和 ui/）
    platform_only: frozenset[str]  # 带着的依赖里声明了只能装在某些系统、处理器上的


# 员工电脑和服务器可能是的：带着的依赖要每一种都能用
_SYSTEMS, _PROCESSORS = ("darwin", "linux", "win32"), ("x64", "arm64")


def survey(data: bytes) -> Survey:
    """一趟看完。包是从外面取来的，上限同上传检查：边解压边数，超了就停。同步、吃 CPU：调用方放到线程里跑。"""
    names: set[str] = set()
    imports: set[str] = set()
    platform_only: set[str] = set()
    manifest: bytes | None = None
    entries = unpacked = scanned = 0
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r|gz") as archive:
            for member in archive:
                entries += 1
                unpacked += member.size
                if entries > MAX_ENTRIES:
                    raise ArchiveInvalid("too_many_files", f"压缩包里的条目超过 {MAX_ENTRIES} 个")
                if unpacked > MAX_UNPACKED_BYTES:
                    raise ArchiveInvalid("unpacked_too_large", f"解开后超过 {MAX_UNPACKED_BYTES // (1024 * 1024)}MB 上限")
                if not member.isfile():
                    continue
                inner = member.name.partition("/")[2]
                names.add(inner)
                dependency = _DEPENDENCY_MANIFEST.search(inner)
                if inner == "package.json" and member.size <= MAX_MANIFEST_BYTES:
                    manifest = _read(archive, member)
                elif dependency and member.size <= MAX_MANIFEST_BYTES:
                    if _platform_only(_read(archive, member)):
                        platform_only.add(dependency.group(1))
                elif _scannable(inner, member.size) and scanned + member.size <= MAX_SCANNED_TOTAL_BYTES:
                    scanned += member.size
                    imports.update(_OFFICIAL_IMPORT.findall(_read(archive, member).decode("utf-8", errors="ignore")))
    except (tarfile.TarError, EOFError, OSError, zlib.error) as error:
        raise ArchiveInvalid("invalid_archive", "取回来的不是完整的 .tgz 压缩包") from error
    return Survey(frozenset(names), manifest, frozenset(imports), frozenset(platform_only))


_DEPENDENCY_MANIFEST = re.compile(r"(?:^|/)node_modules/((?:@[^/]+/)?[^/]+)/package\.json$")


def _platform_only(raw: bytes) -> bool:
    """package.json 的 os、cpu 有没有把哪种系统、处理器排除在外（写法同 npm：列出来的才行，带 ! 的不行）。"""
    try:
        manifest = json.loads(raw)
    except ValueError:
        return False
    return isinstance(manifest, dict) and (_excludes(manifest.get("os"), _SYSTEMS)
                                           or _excludes(manifest.get("cpu"), _PROCESSORS))


def _excludes(declared: object, needed: tuple[str, ...]) -> bool:
    listed = [declared] if isinstance(declared, str) else declared
    if not isinstance(listed, list) or not listed or listed == ["any"]:
        return False
    allowed = {item for item in listed if isinstance(item, str) and not item.startswith("!")}
    return any(f"!{one}" in listed or (allowed and one not in allowed) for one in needed)
