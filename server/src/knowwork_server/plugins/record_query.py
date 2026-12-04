"""插件数据表的结构化查询（ctx.pluginData.table(名字).query({...})，方案 tech-design-shared-host-plugins 3.5.4）：
按表的声明校验插件给的 JSON 查询，翻成主库上的参数化查询（SQLAlchemy 表达式，不拼字符串）。权限条件由调用方
（records.py 的「按权限取可见行」）先套上，这里只在那之上再收窄。

查询：
- where：{字段: 值}（等于）或 {字段: {运算符: 值}}，多个键是「并且」；{"and": [...]}、{"or": [...]} 可以嵌套。
  运算符：eq、ne、gt、gte、lt、lte、in、between、contains（文本包含）、isNull。
- orderBy：[{field, desc}]，最多一个字段，记录编号兜底；默认按创建时间倒序。
- limit（默认 50，最多 500）、after（上一页给的游标）：按「排序字段 + 记录编号」往下翻，智能体一页页往下读用它。
- offset（跳过前面几条，和 after 二选一）：界面的表格按页码翻、能跳到第 N 页，用它；每张表有行数上限，跳过的代价有限。
  总数用不分组的汇总（aggregate {n: {count: "*"}}，不写 groupBy）。
- 汇总：groupBy（最多 3 个字段）+ aggregate {别名: {count|sum|avg|min|max: 字段}}，count 可以写 "*"；不翻页，最多 500 组。

字段取值按声明的类型转换；存进来的值写入时校验过，但插件升级改了类型的旧值可能对不上，所以转换前先按格式判一下，
对不上的当作空，查询不会因为一条旧数据报错。
"""

import base64
import binascii
import json
import re
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from typing import Any

from sqlalchemy import Boolean, Date, Numeric, and_, case, cast, func, literal, not_, or_, true
from sqlalchemy.dialects.postgresql import TIMESTAMP
from sqlalchemy.sql.elements import ColumnElement

from .data_tables import FieldSpec, TableSpec
from .models import PluginRecord

DEFAULT_LIMIT = 50
MAX_LIMIT = 500
MAX_OFFSET = 50_000  # 和每张表的行数上限（records.RecordLimits.rows_per_table 默认值）一致：再往后没有记录
MAX_GROUPS = 500
MAX_CONDITIONS = 50
MAX_DEPTH = 4
MAX_IN = 100
COMPARABLE = ("number", "date", "datetime", "text", "enum", "person")
_ALIAS = re.compile(r"^[a-zA-Z][a-zA-Z0-9_]{0,39}$")
_NUMBER = r"^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$"
_DATE = r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"
_DATETIME = r"^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}"

# 系统字段：插件看得到、能查能排，不能写
SYSTEM_FIELDS: dict[str, tuple[Any, str]] = {
    "_id": (PluginRecord.id, "text"),
    "_owner": (PluginRecord.owner_user_id, "person"),
    "_created_at": (PluginRecord.created_at, "datetime"),
    "_updated_at": (PluginRecord.updated_at, "datetime"),
    "_revision": (PluginRecord.revision, "number"),
}


class QueryInvalid(ValueError):
    """查询写得不对；message 交给插件（插件再交给用户或智能体）。"""


@dataclass(frozen=True)
class Compiled:
    where: ColumnElement[bool]
    order: tuple[ColumnElement[Any], ...]
    limit: int
    sort: tuple[str, ColumnElement[Any], bool] | None  # 排序字段（名字、表达式、是否倒序），翻页游标用
    after: ColumnElement[bool] | None
    offset: int
    fields: tuple[str, ...] | None  # 只要这几个字段（不写是全部）


def field_expr(table: TableSpec, name: str) -> tuple[ColumnElement[Any], str]:
    """字段 → （按声明类型转换过的表达式, 类型）。"""
    if name in SYSTEM_FIELDS:
        column, kind = SYSTEM_FIELDS[name]
        return column, kind
    spec = table.fields.get(name) if isinstance(name, str) else None
    if spec is None:
        raise QueryInvalid(f"表 {table.name} 没有字段 {name}")
    return _typed(spec), spec.type


def _typed(spec: FieldSpec) -> ColumnElement[Any]:
    raw = PluginRecord.data[spec.name].astext
    if spec.type == "number":
        return case((raw.op("~")(_NUMBER), cast(raw, Numeric)), else_=None)
    if spec.type == "date":
        return case((raw.op("~")(_DATE), cast(raw, Date)), else_=None)
    if spec.type == "datetime":
        return case((raw.op("~")(_DATETIME), cast(raw, TIMESTAMP(timezone=True))), else_=None)
    if spec.type == "boolean":
        return case((raw.in_(("true", "false")), cast(raw, Boolean)), else_=None)
    return raw


def typed_value(kind: str, value: Any, name: str) -> ColumnElement[Any]:
    """插件给的比较值 → 同类型的参数（按 ? 绑定，不进语句文本）。"""
    try:
        if kind == "number":
            if isinstance(value, bool) or not isinstance(value, int | float | str):
                raise TypeError
            return literal(Decimal(str(value)), Numeric)
        if kind == "date":
            return literal(date.fromisoformat(value), Date)
        if kind == "datetime":
            return literal(datetime.fromisoformat(value), TIMESTAMP(timezone=True))
        if kind == "boolean":
            if not isinstance(value, bool):
                raise TypeError
            return literal(value, Boolean)
        if not isinstance(value, str):
            raise TypeError
        return literal(value)
    except (TypeError, ValueError, InvalidOperation) as error:
        raise QueryInvalid(f"字段 {name} 是 {kind}，给的值 {value!r} 对不上") from error


def _escape_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class _Budget:
    def __init__(self) -> None:
        self.left = MAX_CONDITIONS

    def spend(self) -> None:
        self.left -= 1
        if self.left < 0:
            raise QueryInvalid(f"条件太多了（最多 {MAX_CONDITIONS} 个）")


def _operator(table: TableSpec, name: str, op: str, value: Any, budget: _Budget) -> ColumnElement[bool]:
    budget.spend()
    expr, kind = field_expr(table, name)
    if op == "isNull":
        if not isinstance(value, bool):
            raise QueryInvalid(f"{name} 的 isNull 要写 true 或 false")
        return expr.is_(None) if value else expr.is_not(None)
    if kind == "json":
        raise QueryInvalid(f"字段 {name} 是 json，只能查 isNull")
    if op in ("eq", "ne"):
        test = expr == typed_value(kind, value, name)
        return test if op == "eq" else or_(expr.is_(None), not_(test))
    if op in ("gt", "gte", "lt", "lte"):
        if kind not in COMPARABLE:
            raise QueryInvalid(f"字段 {name} 是 {kind}，不能比大小")
        bound = typed_value(kind, value, name)
        return {"gt": expr > bound, "gte": expr >= bound, "lt": expr < bound, "lte": expr <= bound}[op]
    if op == "in":
        if not isinstance(value, list) or not 0 < len(value) <= MAX_IN:
            raise QueryInvalid(f"{name} 的 in 要给 1～{MAX_IN} 个值的列表")
        return expr.in_([typed_value(kind, item, name) for item in value])
    if op == "between":
        if kind not in COMPARABLE or not isinstance(value, list) or len(value) != 2:
            raise QueryInvalid(f"{name} 的 between 要给 [起, 止] 两个值")
        return expr.between(typed_value(kind, value[0], name), typed_value(kind, value[1], name))
    if op == "contains":
        if kind not in ("text", "enum", "person") or not isinstance(value, str) or not value:
            raise QueryInvalid(f"{name} 的 contains 只给文本字段，写一段文字")
        return expr.ilike("%" + _escape_like(value) + "%", escape="\\")
    raise QueryInvalid(f"认不出运算符 {op}（能用 eq、ne、gt、gte、lt、lte、in、between、contains、isNull）")


def condition(table: TableSpec, raw: Any, budget: _Budget | None = None, depth: int = 0) -> ColumnElement[bool]:
    """where 的一层。"""
    budget = budget or _Budget()
    if depth > MAX_DEPTH:
        raise QueryInvalid(f"条件嵌套太深（最多 {MAX_DEPTH} 层）")
    if not isinstance(raw, dict):
        raise QueryInvalid("where 要是一个对象：{字段: 值} 或 {字段: {运算符: 值}}")
    parts: list[ColumnElement[bool]] = []
    for key, value in raw.items():
        if key in ("and", "or"):
            if not isinstance(value, list) or not value:
                raise QueryInvalid(f"{key} 要给一个非空的条件列表")
            inner = [condition(table, item, budget, depth + 1) for item in value]
            parts.append(and_(*inner) if key == "and" else or_(*inner))
        elif isinstance(value, dict):
            if not value:
                raise QueryInvalid(f"{key} 的条件是空的")
            parts.extend(_operator(table, key, op, operand, budget) for op, operand in value.items())
        elif value is None:
            parts.append(_operator(table, key, "isNull", True, budget))
        else:
            parts.append(_operator(table, key, "eq", value, budget))
    return and_(*parts) if parts else true()


def _cursor_value(kind: str, value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, date | datetime):
        return value.isoformat()
    return value


def encode_cursor(kind: str, value: Any, record_id: str) -> str:
    raw = json.dumps([_cursor_value(kind, value), record_id], ensure_ascii=False).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_cursor(token: str) -> tuple[Any, str]:
    try:
        value, record_id = json.loads(base64.urlsafe_b64decode(token + "=" * (-len(token) % 4)))
    except (ValueError, TypeError, binascii.Error) as error:
        raise QueryInvalid("after 不是这个查询给的游标") from error
    if not isinstance(record_id, str):
        raise QueryInvalid("after 不是这个查询给的游标")
    return value, record_id


def _after(expr: ColumnElement[Any], kind: str, desc: bool, token: str, name: str) -> ColumnElement[bool]:
    """接着上一页往下：排序字段为空的排在最后，同值按记录编号。"""
    value, record_id = _decode_cursor(token)
    later = PluginRecord.id > record_id
    if value is None:
        return and_(expr.is_(None), later)
    bound = typed_value(kind, value if kind != "number" else str(value), name)
    beyond = expr < bound if desc else expr > bound
    return or_(beyond, and_(expr == bound, later), expr.is_(None))


def compile_query(table: TableSpec, spec: dict[str, Any]) -> Compiled:
    """列表查询（不汇总的）。"""
    unknown = set(spec) - {"where", "orderBy", "limit", "after", "offset", "select"}
    if unknown:
        raise QueryInvalid(f"查询里有认不出的项：{'、'.join(sorted(unknown))}")
    where = condition(table, spec["where"]) if spec.get("where") is not None else true()
    limit = spec.get("limit", DEFAULT_LIMIT)
    if isinstance(limit, bool) or not isinstance(limit, int) or not 0 < limit <= MAX_LIMIT:
        raise QueryInvalid(f"limit 要在 1～{MAX_LIMIT} 之间")
    offset = spec.get("offset", 0)
    if isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= MAX_OFFSET:
        raise QueryInvalid(f"offset 要是 0～{MAX_OFFSET} 的整数")
    if offset and spec.get("after"):
        raise QueryInvalid("offset 和 after 不能同时用：按页码翻用 offset，接着上一页往下用 after")
    order_by = spec.get("orderBy") or [{"field": "_created_at", "desc": True}]
    if not isinstance(order_by, list) or len(order_by) != 1 or not isinstance(order_by[0], dict):
        raise QueryInvalid("orderBy 要写成 [{field, desc}]，最多一个字段")
    name, desc = order_by[0].get("field"), bool(order_by[0].get("desc", False))
    expr, kind = field_expr(table, name)
    if kind == "json":
        raise QueryInvalid(f"字段 {name} 是 json，不能排序")
    ordered = expr.desc().nulls_last() if desc else expr.asc().nulls_last()
    after = _after(expr, kind, desc, spec["after"], name) if spec.get("after") else None
    fields = spec.get("select")
    if fields is not None:
        if not isinstance(fields, list) or not all(isinstance(item, str) for item in fields):
            raise QueryInvalid("select 要写字段名的列表")
        for item in fields:
            field_expr(table, item)
    return Compiled(where=where, order=(ordered, PluginRecord.id.asc()), limit=limit, sort=(name, expr, desc),
                    after=after, offset=offset, fields=tuple(fields) if fields is not None else None)


@dataclass(frozen=True)
class Grouped:
    where: ColumnElement[bool]
    keys: tuple[tuple[str, ColumnElement[Any]], ...]
    values: tuple[tuple[str, ColumnElement[Any]], ...]


def compile_groups(table: TableSpec, spec: dict[str, Any]) -> Grouped:
    """汇总查询：groupBy + aggregate。"""
    unknown = set(spec) - {"where", "groupBy", "aggregate"}
    if unknown:
        raise QueryInvalid(f"汇总查询里有认不出的项：{'、'.join(sorted(unknown))}（汇总不翻页、不排序）")
    where = condition(table, spec["where"]) if spec.get("where") is not None else true()
    group_by = spec.get("groupBy") or []
    if not isinstance(group_by, list) or len(group_by) > 3:
        raise QueryInvalid("groupBy 要写字段名的列表，最多 3 个")
    keys = []
    for name in group_by:
        expr, kind = field_expr(table, name)
        if kind == "json":
            raise QueryInvalid(f"字段 {name} 是 json，不能分组")
        keys.append((name, expr))
    aggregate = spec.get("aggregate")
    if not isinstance(aggregate, dict) or not 0 < len(aggregate) <= 10:
        raise QueryInvalid("aggregate 要写 {别名: {count|sum|avg|min|max: 字段}}，1～10 项")
    values = [(alias, _aggregate(table, alias, how)) for alias, how in aggregate.items()]
    return Grouped(where=where, keys=tuple(keys), values=tuple(values))


def _aggregate(table: TableSpec, alias: str, how: Any) -> ColumnElement[Any]:
    if not isinstance(alias, str) or not _ALIAS.fullmatch(alias) or alias in SYSTEM_FIELDS:
        raise QueryInvalid(f"汇总的别名 {alias} 不合规：字母开头，字母、数字、下划线")
    if not isinstance(how, dict) or len(how) != 1:
        raise QueryInvalid(f"{alias} 要写成 {{count|sum|avg|min|max: 字段}}")
    (op, name), = how.items()
    if op == "count":
        return func.count() if name == "*" else func.count(field_expr(table, name)[0])
    if op not in ("sum", "avg", "min", "max"):
        raise QueryInvalid(f"{alias} 的汇总方式只能是 count、sum、avg、min、max")
    expr, kind = field_expr(table, name)
    if op in ("sum", "avg") and kind != "number":
        raise QueryInvalid(f"{alias}：{op} 只给数字字段，{name} 是 {kind}")
    if kind not in COMPARABLE:
        raise QueryInvalid(f"{alias}：字段 {name} 是 {kind}，不能求 {op}")
    return {"sum": func.sum, "avg": func.avg, "min": func.min, "max": func.max}[op](expr)
