"""插件清单里声明的数据表（package.json 的 knowwork.data.tables）：上传时读清楚、校验好，存进安装记录，读写记录时按它判。

形态照 DSH 官方存储（dsh-storage-domain 的 defineDomain：表名 + 记录结构），但写在清单里而不是代码里：业务服务不执行
插件代码，上传时只能从清单读到结构（方案 tech-design-shared-host-plugins 3.5.2）。

- 每张表一个归属：person 按人（只有本人看得到，不看档位）；space 空间共享（按 access 里的规则分权）。
- 字段类型收一个小集合；可写 required、maxLength、default，枚举写 values。
- 规则（3.5.3）：共享表对读、新建、改、删各一条，取值是 owner（这条记录的创建人）、use、edit、manage（对插件的档位，
  高档含低档）用 | 组合；不写时读 use，其余 edit。新建规则里不能有 owner（还没有记录）。
- 字段级：write 写谁能改这个字段（默认同表的「改」）；枚举字段可以写 transitions（从哪些值到哪些值、谁能做、uiOnly 只认
  界面上点的）。写了流转的字段只能按流转改，新建时只能是默认值，不再写 write。
"""

import math
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any

FIELD_TYPES = ("text", "number", "boolean", "date", "datetime", "enum", "person", "json")
SCOPES = ("person", "space")
OPERATIONS = ("read", "create", "update", "delete")
TIER_WORDS = ("use", "edit", "manage")  # 档位从低到高
RULE_WORDS = ("owner", *TIER_WORDS)
DEFAULT_ACCESS = {"read": frozenset({"use"}), "create": frozenset({"edit"}), "update": frozenset({"edit"}),
                  "delete": frozenset({"edit"})}

MAX_TABLES = 20
MAX_FIELDS = 64
MAX_ENUM_VALUES = 100
MAX_TEXT_LENGTH = 10_000
_TABLE_NAME = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_FIELD_NAME = re.compile(r"^[a-zA-Z][a-zA-Z0-9_]{0,39}$")

Rule = frozenset[str]


class TablesInvalid(ValueError):
    """声明写得不对；message 直接给上传的人看。"""


@dataclass(frozen=True)
class Transition:
    sources: tuple[str, ...]  # 从哪些值
    targets: tuple[str, ...]  # 到哪些值
    by: Rule
    ui_only: bool = False


@dataclass(frozen=True)
class FieldSpec:
    name: str
    type: str
    required: bool = False
    max_length: int | None = None
    default: Any = None
    values: tuple[str, ...] = ()
    write: Rule | None = None
    transitions: tuple[Transition, ...] = ()


@dataclass(frozen=True)
class TableSpec:
    name: str
    scope: str
    fields: dict[str, FieldSpec]
    access: dict[str, Rule] = field(default_factory=dict)

    def to_json(self) -> dict[str, Any]:
        """存进安装记录的样子（读回来用 tables_from_json）：就是规整过的声明。"""
        return {"scope": self.scope,
                "fields": {name: _field_json(spec) for name, spec in self.fields.items()},
                **({"access": {op: "|".join(sorted(rule)) for op, rule in self.access.items()}} if self.access else {})}


def _field_json(spec: FieldSpec) -> dict[str, Any]:
    out: dict[str, Any] = {"type": spec.type}
    if spec.required:
        out["required"] = True
    if spec.max_length is not None:
        out["maxLength"] = spec.max_length
    if spec.default is not None:
        out["default"] = spec.default
    if spec.values:
        out["values"] = list(spec.values)
    if spec.write is not None:
        out["write"] = "|".join(sorted(spec.write))
    if spec.transitions:
        out["transitions"] = [{"from": list(t.sources), "to": list(t.targets), "by": "|".join(sorted(t.by)),
                               **({"uiOnly": True} if t.ui_only else {})} for t in spec.transitions]
    return out


def allows(rule: Rule, tier: str | None, *, owner: bool) -> bool:
    """规则放不放行：tier 是这个人对插件的档位（use / edit / manage，用不了是 None），owner 是不是这条记录的创建人。"""
    if tier not in TIER_WORDS:
        return False
    rank = TIER_WORDS.index(tier)
    return (owner and "owner" in rule) or any(word in rule and TIER_WORDS.index(word) <= rank for word in TIER_WORDS)


def _rule(raw: Any, where: str, *, creating: bool = False) -> Rule:
    if not isinstance(raw, str) or not raw.strip():
        raise TablesInvalid(f"{where} 的规则要写成 owner、use、edit、manage 用 | 连起来")
    words = frozenset(word.strip() for word in raw.split("|"))
    unknown = sorted(words - set(RULE_WORDS))
    if unknown:
        raise TablesInvalid(f"{where} 的规则里有认不出的词：{'、'.join(unknown)}（只能是 owner、use、edit、manage）")
    if creating and "owner" in words:
        raise TablesInvalid(f"{where}：新建时还没有记录，规则里不能有 owner")
    return words


def _values(raw: Any, where: str) -> tuple[str, ...]:
    items = raw if isinstance(raw, list) else [raw]
    if not items or not all(isinstance(item, str) and item for item in items):
        raise TablesInvalid(f"{where} 要写成一个取值或取值的列表")
    return tuple(items)


def _check_value(spec: FieldSpec, value: Any, where: str) -> None:
    if not valid_value(spec, value):
        raise TablesInvalid(f"{where} 的默认值和类型 {spec.type} 对不上")


def valid_value(spec: FieldSpec, value: Any) -> bool:
    """值和声明的类型对不对得上（写记录时也用这个）。None 由调用方按 required 判。"""
    kind = spec.type
    if kind in ("text", "person"):
        return isinstance(value, str) and (spec.max_length is None or len(value) <= spec.max_length)
    if kind == "number":
        return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)
    if kind == "boolean":
        return isinstance(value, bool)
    if kind == "enum":
        return isinstance(value, str) and value in spec.values
    if kind == "date":
        return isinstance(value, str) and _parses(date.fromisoformat, value) and len(value) == 10
    if kind == "datetime":
        return isinstance(value, str) and _parses(datetime.fromisoformat, value)
    return True  # json：什么都行，大小另算


def _parses(parse: Any, value: str) -> bool:
    try:
        parse(value)
    except ValueError:
        return False
    return True


def _field(name: str, raw: Any, table: str) -> FieldSpec:
    where = f"表 {table} 的字段 {name}"
    if not _FIELD_NAME.fullmatch(name):
        raise TablesInvalid(f"表 {table} 的字段名 {name} 不合规：字母开头，字母、数字、下划线，最多 40 个字符（_ 开头的留给系统字段）")
    if not isinstance(raw, dict):
        raise TablesInvalid(f"{where} 要是一个对象")
    kind = raw.get("type")
    if kind not in FIELD_TYPES:
        raise TablesInvalid(f"{where} 的类型只能是 {'、'.join(FIELD_TYPES)}")
    values: tuple[str, ...] = ()
    if kind == "enum":
        listed = raw.get("values")
        if (not isinstance(listed, list) or not listed or len(listed) > MAX_ENUM_VALUES
                or not all(isinstance(item, str) and 0 < len(item) <= 64 for item in listed)
                or len(set(listed)) != len(listed)):
            raise TablesInvalid(f"{where} 是枚举，要在 values 里列出取值（1～{MAX_ENUM_VALUES} 个、不重复）")
        values = tuple(listed)
    max_length = raw.get("maxLength")
    if max_length is not None and (not isinstance(max_length, int) or not 0 < max_length <= MAX_TEXT_LENGTH
                                   or kind not in ("text",)):
        raise TablesInvalid(f"{where} 的 maxLength 只给文本字段，1～{MAX_TEXT_LENGTH}")
    if kind == "text" and max_length is None:
        max_length = MAX_TEXT_LENGTH
    write = _rule(raw["write"], f"{where} 的 write") if "write" in raw else None
    spec = FieldSpec(name=name, type=kind, required=bool(raw.get("required", False)), max_length=max_length,
                     default=raw.get("default"), values=values, write=write)
    if spec.default is not None:
        _check_value(spec, spec.default, where)
    if "transitions" in raw:
        transitions = raw["transitions"]
        if kind != "enum" or not isinstance(transitions, list) or not transitions:
            raise TablesInvalid(f"{where}：流转只给枚举字段，写成一个非空列表")
        if write is not None:
            raise TablesInvalid(f"{where}：写了流转就按流转判谁能改，不要再写 write")
        if spec.default is None:
            raise TablesInvalid(f"{where}：写了流转要有默认值（新建时就是它）")
        parsed = []
        for index, item in enumerate(transitions):
            at = f"{where} 的第 {index + 1} 条流转"
            if not isinstance(item, dict):
                raise TablesInvalid(f"{at} 要是一个对象")
            sources, targets = _values(item.get("from"), f"{at} 的 from"), _values(item.get("to"), f"{at} 的 to")
            unknown = sorted(set(sources + targets) - set(values))
            if unknown:
                raise TablesInvalid(f"{at} 里有不在取值里的：{'、'.join(unknown)}")
            parsed.append(Transition(sources=sources, targets=targets, by=_rule(item.get("by"), at),
                                     ui_only=bool(item.get("uiOnly", False))))
        spec = FieldSpec(**{**spec.__dict__, "transitions": tuple(parsed)})
    return spec


def _table(name: str, raw: Any) -> TableSpec:
    if not _TABLE_NAME.fullmatch(name):
        raise TablesInvalid(f"表名 {name} 不合规：小写字母开头，小写字母、数字、下划线，最多 40 个字符")
    if name.startswith(("sqlite", "pragma_")) or name in ("json_each", "json_tree"):
        raise TablesInvalid(f"表名 {name} 是 SQLite 保留的，换一个（SQL 查询在 SQLite 里跑）")
    if not isinstance(raw, dict):
        raise TablesInvalid(f"表 {name} 要是一个对象")
    scope = raw.get("scope")
    if scope not in SCOPES:
        raise TablesInvalid(f"表 {name} 的 scope 只能是 person（按人）或 space（空间共享）")
    fields_raw = raw.get("fields")
    if not isinstance(fields_raw, dict) or len(fields_raw) > MAX_FIELDS:
        raise TablesInvalid(f"表 {name} 的 fields 要是一个对象，最多 {MAX_FIELDS} 个字段")
    fields = {field_name: _field(field_name, spec, name) for field_name, spec in fields_raw.items()}
    access_raw = raw.get("access")
    if scope == "person":
        if access_raw is not None:
            raise TablesInvalid(f"表 {name} 是按人的，只有本人能看能改，不写 access")
        return TableSpec(name=name, scope=scope, fields=fields)
    if access_raw is None:
        access_raw = {}
    if not isinstance(access_raw, dict) or not set(access_raw) <= set(OPERATIONS):
        raise TablesInvalid(f"表 {name} 的 access 只能写 {'、'.join(OPERATIONS)}")
    access = {op: (_rule(access_raw[op], f"表 {name} 的{_OP_TEXT[op]}", creating=op == "create")
                   if op in access_raw else DEFAULT_ACCESS[op]) for op in OPERATIONS}
    return TableSpec(name=name, scope=scope, fields=fields, access=access)


_OP_TEXT = {"read": "读", "create": "新建", "update": "改", "delete": "删"}


def parse_tables(raw: Any) -> dict[str, TableSpec]:
    """knowwork.data 的内容（{"tables": {...}}）→ 表名 → 声明。没写是空的。"""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise TablesInvalid("knowwork.data 要是一个对象")
    tables = raw.get("tables", {})
    if not isinstance(tables, dict) or len(tables) > MAX_TABLES:
        raise TablesInvalid(f"knowwork.data.tables 要是一个对象（表名 → 声明），最多 {MAX_TABLES} 张表")
    return {name: _table(name, spec) for name, spec in tables.items()}


def tables_from_json(stored: Mapping[str, Any] | None) -> dict[str, TableSpec]:
    """安装记录里存的（各表 to_json 的结果）读回来。"""
    return parse_tables({"tables": dict(stored or {})})
