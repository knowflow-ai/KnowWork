"""技能类型：扩展登记的一种技能包，在技能根目录（SKILL.md 旁边）多一份结构化定义。

装包、换草稿时，根目录下有某个类型认的那份文件，这个包就是这种类型：按登记的解析函数校验，不合格整包拒绝
（同 workflow.yaml）；解析结果和类型名、摘要一起写进清单，随发布冻结进 skill_release，运行时从发布版本取、不再读包。
一个包最多是一种类型；同时有两种类型的文件拒绝。没登记任何类型时什么都不做，文件只是包里的一份普通文件。

登记在扩展的 setup 里做（同一个实例交给技能服务与扩展上下文）；解析在线程里跑（同包校验），解析函数不能碰 IO。

带类型的技能就是技能：列表、授权、启停、发布、提交审核都和普通技能一样，界面上按登记的 label 标出是哪一种、
显示 title 给的名字（技能名常是自动生成的）；扩展只另给它的编辑页（经前端插槽在技能卡片和技能行上加入口）。
"""

import hashlib
import re
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from typing import Any

from .errors import PackageInvalid
from .manifest import SkillManifest

KIND_ID = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
KIND_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
RESERVED_FILES = frozenset({"SKILL.md", "workflow.yaml"})
MAX_KIND_BYTES = 1024 * 1024

# 解析函数：文件全文（UTF-8）与 SKILL.md 的清单 → 写进清单的定义（能 JSON 化的字典）；不合格抛 PackageInvalid
KindParser = Callable[[str, SkillManifest], Mapping[str, Any]]
# 从冻结的定义里取给人看的名字（菜单、审核页显示它）；技能名仍是认它的那个，取不到时退回技能名
KindTitle = Callable[[Mapping[str, Any]], str]


@dataclass(frozen=True)
class SkillKind:
    id: str  # 写进清单的类型名，例如 flow
    file: str  # 根目录下的文件名，例如 flow.yaml
    max_bytes: int
    parse: KindParser
    label: str = ""  # 给人看的类型名：列表里的标记、/ 菜单里单独一组用它；不给就和普通技能显示得一样
    title: KindTitle | None = None


@dataclass(frozen=True)
class KindDisplay:
    """一个带类型的技能给人看的样子：类型名和显示名。"""

    label: str
    title: str

    def to_json(self) -> dict[str, str]:
        return {"kindLabel": self.label, "title": self.title}


@dataclass(frozen=True)
class KindResult:
    """一个包解析出来的类型：写进清单的 kind、kindDefinition、kindDigest。"""

    id: str
    definition: dict[str, Any]
    digest: str  # 那份文件原文的 SHA-256

    def to_manifest(self) -> dict[str, Any]:
        return {"kind": self.id, "kindDefinition": self.definition, "kindDigest": self.digest}


class SkillKinds:
    """登记表：扩展加、技能包校验读。加和读不在同一时刻（加在启动时），不加锁。"""

    def __init__(self) -> None:
        self._items: dict[str, SkillKind] = {}

    def add(self, kind: SkillKind) -> None:
        if not KIND_ID.fullmatch(kind.id):
            raise ValueError(f"invalid skill kind id: {kind.id!r}")
        if not KIND_FILE.fullmatch(kind.file) or kind.file in RESERVED_FILES:
            raise ValueError(f"invalid skill kind file: {kind.file!r}")
        if not 0 < kind.max_bytes <= MAX_KIND_BYTES:
            raise ValueError(f"skill kind {kind.id} needs 0 < max_bytes <= {MAX_KIND_BYTES}")
        if kind.id in self._items or any(item.file == kind.file for item in self._items.values()):
            raise ValueError(f"skill kind already registered: {kind.id} ({kind.file})")
        self._items = {**self._items, kind.id: kind}

    def __iter__(self) -> Iterator[SkillKind]:
        return iter(tuple(self._items.values()))

    def __bool__(self) -> bool:
        return bool(self._items)

    def by_file(self, names: set[str]) -> list[SkillKind]:
        """根目录下出现的文件名里，哪些是登记过的类型文件。"""
        return [kind for kind in self._items.values() if kind.file in names]

    def display(self, manifest: Mapping[str, Any] | None) -> KindDisplay | None:
        """按技能清单给出类型名和显示名（审核页用提交时的清单快照）。"""
        manifest = manifest or {}
        definition = manifest.get("kindDefinition")
        return self.describe(manifest.get("kind"), definition if isinstance(definition, Mapping) else None,
                             str(manifest.get("name") or ""))

    def describe(self, kind_id: object, definition: Mapping[str, Any] | None, name: str) -> KindDisplay | None:
        """带 label 的类型给出类型名和显示名；普通技能、没给 label 的类型是 None（照普通技能显示）。"""
        kind = self._items.get(str(kind_id or ""))
        if kind is None or not kind.label:
            return None
        title = ""
        if kind.title is not None and definition is not None:
            try:
                title = str(kind.title(definition) or "").strip()
            except Exception:  # noqa: BLE001 - 显示名取不到不影响列表，退回技能名
                title = ""
        return KindDisplay(label=kind.label, title=title or name)


def too_large(kind: SkillKind) -> PackageInvalid:
    return PackageInvalid("invalid_kind", f"{kind.file} 不能超过 {kind.max_bytes} 字节", file=kind.file)


def parse_kind(kind: SkillKind, data: bytes, manifest: SkillManifest) -> KindResult:
    """按登记的类型解析一份文件（大小由调用方在读之前查过）。解析函数自己报 PackageInvalid，别的异常一律当定义不合格。"""
    if len(data) > kind.max_bytes:
        raise too_large(kind)
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise PackageInvalid("invalid_kind", f"{kind.file} 必须是 UTF-8 编码", file=kind.file) from error
    try:
        definition = dict(kind.parse(text, manifest))
    except PackageInvalid:
        raise
    except Exception as error:  # 解析函数是扩展写的：没想到的错也不能让装包变成 500
        raise PackageInvalid("invalid_kind", f"{kind.file} 的内容不合格", file=kind.file) from error
    return KindResult(id=kind.id, definition=definition, digest=hashlib.sha256(data).hexdigest())
