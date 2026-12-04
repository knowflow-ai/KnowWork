"""插件数据表的记录（ctx.pluginData.table(名字)，方案 tech-design-shared-host-plugins 3.5.2～3.5.5）：按清单声明的表存取，
权限判定全在这里（宿主不判）。

- 谁在调、哪个插件：插件数据接口按令牌认出「空间 + 人」，包名由宿主从调用方插件的配置条目认出（同键值接口）；
  resolve 给出这个人此刻生效的那一份安装（空间插件优先于同名个人插件）、它声明的表和这个人的档位。
- 按权限取可见行：所有读（get、query、history）和改、删都先过这一段。按人的表只有本人；共享的表按读规则，
  档位够就是全部，规则里有 owner 就只看自己建的，都不够就拒绝。
- 写只走接口：新建、按字段改、删，校验类型、字段规则、状态流转，同一条记录锁住再改，每次写记一条改动记录。

档位用清单里的词：use、edit、manage（资源授权的 owner 档就是 manage）。
"""

import asyncio
import json
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import and_, delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.sql.elements import ColumnElement

from ..db.base import in_workspace
from .data_tables import FieldSpec, TableSpec, allows, valid_value
from .models import PluginRecord, PluginRecordChange
from .record_query import (
    MAX_GROUPS,
    QueryInvalid,
    compile_groups,
    compile_query,
    encode_cursor,
    field_expr,
)
from .record_sql import SqlLimits, SqlRefused, referenced
from .record_sql import run as run_sql
from .refusals import DataRefused


@dataclass(frozen=True)
class DataTarget:
    """这个人此刻用的那一份插件安装：编号、声明的表、他的档位（use / edit / manage，个人插件的本人是 manage）。"""

    installation_id: str
    tables: dict[str, TableSpec]
    tier: str | None


# (空间, 人, 插件包名) → 这个人此刻生效的那一份安装；不生效（删了、关了、没给他）是 None
Resolve = Callable[[str, str, str], Awaitable[DataTarget | None]]


@dataclass(frozen=True)
class RecordLimits:
    rows_per_table: int = 50_000
    record_bytes: int = 32 * 1024
    history: int = 200
    sql_rows: int = 20_000  # SQL 用到的每张表最多装这么多可见行，多了请插件先用结构化查询缩小
    sql: SqlLimits = field(default_factory=SqlLimits)


@dataclass(frozen=True)
class _Call:
    """一次调用的上下文：谁、哪个插件、哪张表、他的档位。"""

    workspace_id: str
    user_id: str
    plugin: str
    target: DataTarget
    table: TableSpec
    ui: bool = False


def _json_value(value: Any) -> Any:
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, date | datetime):
        return value.isoformat()
    return value


def record_json(row: PluginRecord, fields: Sequence[str] | None = None) -> dict[str, Any]:
    data = row.data if fields is None else {key: value for key, value in row.data.items() if key in fields}
    return {"_id": row.id, "_owner": row.owner_user_id, "_created_at": _json_value(row.created_at),
            "_updated_at": _json_value(row.updated_at), "_revision": row.revision, **data}


def _size(data: dict[str, Any]) -> int:
    return len(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


class Records:
    def __init__(self, sessionmaker: async_sessionmaker, resolve: Resolve, *,
                 limits: RecordLimits | None = None) -> None:
        """sessionmaker 用按空间的那个（行级安全）。"""
        self._sessions = sessionmaker
        self._resolve = resolve
        self._limits = limits or RecordLimits()

    # ---- 认人、认表、可见行 ----

    async def _call(self, workspace_id: str, user_id: str, plugin: str, table: str, *, ui: bool = False) -> _Call:
        target = await self._resolve(workspace_id, user_id, plugin)
        if target is None or target.tier is None:
            raise DataRefused(403, f"插件 {plugin} 对这个人不生效，不能读写它的数据")
        spec = target.tables.get(table)
        if spec is None:
            raise DataRefused(404, f"插件没有在清单里声明表 {table}")
        return _Call(workspace_id, user_id, plugin, target, spec, ui)

    @staticmethod
    def _scope(call: _Call) -> ColumnElement[bool]:
        """这张表的固定条件：空间 + 插件 + 表；按人的表还要是本人、共享的表要是这一份安装。"""
        base = and_(PluginRecord.workspace_id == call.workspace_id, PluginRecord.plugin == call.plugin,
                    PluginRecord.table_name == call.table.name)
        if call.table.scope == "person":
            return and_(base, PluginRecord.installation_id.is_(None), PluginRecord.owner_user_id == call.user_id)
        return and_(base, PluginRecord.installation_id == call.target.installation_id)

    @staticmethod
    def _visible(call: _Call) -> ColumnElement[bool]:
        """按权限取可见行：按人的表只有本人（scope 里已经是）；共享的表按读规则。"""
        scope = Records._scope(call)
        if call.table.scope == "person":
            return scope
        rule = call.table.access["read"]
        if allows(rule, call.target.tier, owner=False):
            return scope
        if "owner" in rule:
            return and_(scope, PluginRecord.owner_user_id == call.user_id)
        raise DataRefused(403, f"没有权限看表 {call.table.name}")

    def _may(self, call: _Call, op: str, row: PluginRecord | None = None) -> bool:
        if call.table.scope == "person":
            return True
        return allows(call.table.access[op], call.target.tier,
                      owner=row is not None and row.owner_user_id == call.user_id)

    # ---- 校验 ----

    def _checked(self, call: _Call, name: str, value: Any) -> Any:
        spec = call.table.fields.get(name)
        if spec is None or name.startswith("_"):
            raise DataRefused(422, f"表 {call.table.name} 没有字段 {name}（_ 开头的是系统字段，不能写）")
        if value is None:
            if spec.required:
                raise DataRefused(422, f"字段 {name} 必填")
            return None
        if not valid_value(spec, value):
            hint = f"，取值只能是 {'、'.join(spec.values)}" if spec.type == "enum" else ""
            raise DataRefused(422, f"字段 {name} 是 {spec.type}，给的值对不上{hint}")
        return value

    def _sized(self, data: dict[str, Any]) -> int:
        size = _size(data)
        if size > self._limits.record_bytes:
            raise DataRefused(413, f"一条记录不能超过 {self._limits.record_bytes // 1024}KB（这条 {size // 1024}KB）")
        return size

    # ---- 读 ----

    async def get(self, workspace_id: str, user_id: str, plugin: str, table: str, record_id: str) -> dict | None:
        call = await self._call(workspace_id, user_id, plugin, table)
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                row = await session.scalar(select(PluginRecord).where(self._visible(call), PluginRecord.id == record_id))
        return record_json(row) if row is not None else None

    async def query(self, workspace_id: str, user_id: str, plugin: str, table: str, spec: dict[str, Any]) -> dict:
        call = await self._call(workspace_id, user_id, plugin, table)
        visible = self._visible(call)
        try:
            if "groupBy" in spec or "aggregate" in spec:
                return {"groups": await self._groups(call, visible, spec)}
            compiled = compile_query(call.table, spec)
        except QueryInvalid as error:
            raise DataRefused(422, str(error)) from error
        query = select(PluginRecord, compiled.sort[1]).where(visible, compiled.where)
        if compiled.after is not None:
            query = query.where(compiled.after)
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = (await session.execute(
                    query.order_by(*compiled.order).offset(compiled.offset).limit(compiled.limit + 1))).all()
        page = rows[:compiled.limit]
        kind = field_expr(call.table, compiled.sort[0])[1]
        following = encode_cursor(kind, page[-1][1], page[-1][0].id) if len(rows) > compiled.limit else None
        return {"records": [record_json(row, compiled.fields) for row, _ in page], "next": following}

    async def _groups(self, call: _Call, visible: ColumnElement[bool], spec: dict[str, Any]) -> list[dict]:
        grouped = compile_groups(call.table, spec)
        keys = [expr.label(f"k{index}") for index, (_, expr) in enumerate(grouped.keys)]
        values = [expr.label(f"v{index}") for index, (_, expr) in enumerate(grouped.values)]
        query = select(*keys, *values).where(visible, grouped.where)
        if keys:
            query = query.group_by(*keys).order_by(*keys)
        with in_workspace(call.workspace_id):
            async with self._sessions() as session:
                rows = (await session.execute(query.limit(MAX_GROUPS))).all()
        names = [name for name, _ in grouped.keys] + [alias for alias, _ in grouped.values]
        return [{name: _json_value(value) for name, value in zip(names, row, strict=True)} for row in rows]

    async def history(self, workspace_id: str, user_id: str, plugin: str, table: str, record_id: str) -> list[dict]:
        """一条记录的经过（审批留痕）：看得到这条记录才给。"""
        call = await self._call(workspace_id, user_id, plugin, table)
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                if await session.scalar(select(PluginRecord.id).where(self._visible(call),
                                                                       PluginRecord.id == record_id)) is None:
                    raise DataRefused(404, "没有这条记录，或你看不到它")
                changes = await session.scalars(
                    select(PluginRecordChange).where(PluginRecordChange.workspace_id == workspace_id,
                                                     PluginRecordChange.record_id == record_id)
                    .order_by(PluginRecordChange.at, PluginRecordChange.id).limit(self._limits.history))
        return [{"actor": change.actor_user_id, "op": change.op, "changes": change.changes,
                 "at": _json_value(change.at)} for change in changes]

    async def sql(self, workspace_id: str, user_id: str, plugin: str, statement: str, params: Sequence[Any]) -> dict:
        """跑插件写的只读 SQL（record_sql.py）：先看语句读了哪些表、哪些列，按权限只取调用人看得到的那些行装进内存 SQLite，
        再在里面跑。用到哪张表看不了就拒，说清是哪张。"""
        target = await self._resolve(workspace_id, user_id, plugin)
        if target is None or target.tier is None:
            raise DataRefused(403, f"插件 {plugin} 对这个人不生效，不能读写它的数据")
        if not target.tables:
            raise DataRefused(404, "插件没有在清单里声明数据表")
        limits = self._limits.sql
        try:
            reads = await asyncio.to_thread(referenced, target.tables, statement, params, limits)
        except SqlRefused as error:
            raise DataRefused(422, str(error)) from error
        rows = {}
        for name, columns in reads.items():
            call = _Call(workspace_id, user_id, plugin, target, target.tables[name])
            rows[name] = await self._load(call, self._visible(call), columns)
        try:
            return await asyncio.to_thread(run_sql, target.tables, rows, statement, params, limits)
        except SqlRefused as error:
            raise DataRefused(422, str(error)) from error

    async def _load(self, call: _Call, visible: ColumnElement[bool], columns: set[str]) -> list[dict[str, Any]]:
        """SQL 用到的一张表：调用人看得到的行，只取用到的列。"""
        fields = [name for name in call.table.fields if name in columns]
        with in_workspace(call.workspace_id):
            async with self._sessions() as session:
                count = await session.scalar(select(func.count()).select_from(PluginRecord).where(visible)) or 0
                if count > self._limits.sql_rows:
                    raise DataRefused(413, f"表 {call.table.name} 你看得到的有 {count} 条，SQL 一次最多装 "
                                           f"{self._limits.sql_rows} 条；先用结构化查询缩小范围")
                found = (await session.execute(select(
                    PluginRecord.id, PluginRecord.owner_user_id, PluginRecord.created_at, PluginRecord.updated_at,
                    PluginRecord.revision, *(PluginRecord.data[name] for name in fields)).where(visible))).all()
        return [{"_id": row[0], "_owner": row[1], "_created_at": _json_value(row[2]),
                 "_updated_at": _json_value(row[3]), "_revision": row[4],
                 **dict(zip(fields, row[5:], strict=True))} for row in found]

    async def me(self, workspace_id: str, user_id: str, plugin: str) -> dict:
        target = await self._resolve(workspace_id, user_id, plugin)
        return {"userId": user_id, "tier": target.tier if target is not None else None}

    # ---- 写 ----

    async def insert(self, workspace_id: str, user_id: str, plugin: str, table: str, values: dict[str, Any]) -> dict:
        call = await self._call(workspace_id, user_id, plugin, table)
        if not self._may(call, "create"):
            raise DataRefused(403, f"没有权限往表 {table} 里新建记录")
        if not isinstance(values, dict):
            raise DataRefused(422, "要新建的记录要是一个对象")
        unknown = sorted(set(values) - set(call.table.fields))
        if unknown:
            raise DataRefused(422, f"表 {table} 没有字段 {'、'.join(unknown)}")
        data = {}
        for name, spec in call.table.fields.items():
            value = self._checked(call, name, values.get(name, spec.default))
            if spec.transitions and value != spec.default:
                raise DataRefused(422, f"字段 {name} 新建时只能是 {spec.default}，之后按流转改")
            if value is not None:
                data[name] = value
        size = self._sized(data)
        row = PluginRecord(id=f"rec_{uuid.uuid4().hex}", workspace_id=workspace_id, plugin=plugin,
                           installation_id=None if call.table.scope == "person" else call.target.installation_id,
                           table_name=table, owner_user_id=user_id, data=data, size=size, revision=1,
                           updated_by=user_id)
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                count = await session.scalar(select(func.count()).select_from(PluginRecord).where(self._scope(call)))
                if (count or 0) >= self._limits.rows_per_table:
                    raise DataRefused(413, f"表 {table} 最多 {self._limits.rows_per_table} 条记录，删掉一些再建")
                session.add(row)
                await session.flush()
                self._log(session, call, row.id, "insert", {name: [None, value] for name, value in data.items()})
                await session.flush()
                await session.refresh(row)
        return record_json(row)

    async def update(self, workspace_id: str, user_id: str, plugin: str, table: str, record_id: str,
                     values: dict[str, Any], *, revision: int | None = None, ui: bool = False) -> dict:
        call = await self._call(workspace_id, user_id, plugin, table, ui=ui)
        if not isinstance(values, dict) or not values:
            raise DataRefused(422, "要改的字段要是一个非空对象")
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                row = await self._locked(session, call, record_id)
                if revision is not None and revision != row.revision:
                    raise DataRefused(409, "这条记录刚被别人改过，刷新后再改")
                data = dict(row.data)
                changes = {}
                for name, value in values.items():
                    checked = self._checked(call, name, value)
                    before = data.get(name)
                    if checked == before:
                        continue
                    self._may_change(call, row, call.table.fields[name], before, checked)
                    changes[name] = [before, checked]
                    if checked is None:
                        data.pop(name, None)
                    else:
                        data[name] = checked
                if changes:
                    row.data, row.size, row.revision = data, self._sized(data), row.revision + 1
                    row.updated_by, row.updated_at = user_id, func.now()
                    self._log(session, call, row.id, "update", changes)
                    await session.flush()
                    await session.refresh(row)
        return record_json(row)

    def _may_change(self, call: _Call, row: PluginRecord, spec: FieldSpec, before: Any, after: Any) -> None:
        """改一个字段的权限：写了流转的按流转判，否则按字段的 write，再否则按表的「改」。按人的表本人全权。"""
        if call.table.scope == "person":
            return
        mine = row.owner_user_id == call.user_id
        if spec.transitions:
            current = before if before is not None else spec.default
            matched = [t for t in spec.transitions if current in t.sources and after in t.targets
                       and allows(t.by, call.target.tier, owner=mine)]
            if not matched:
                raise DataRefused(403, f"不能把 {spec.name} 从 {current} 改成 {after}")
            if not call.ui and all(t.ui_only for t in matched):
                raise DataRefused(403, f"把 {spec.name} 改成 {after} 只能由用户在插件界面上操作")
            return
        rule = spec.write if spec.write is not None else call.table.access["update"]
        if not allows(rule, call.target.tier, owner=mine):
            raise DataRefused(403, f"没有权限改字段 {spec.name}")

    async def delete(self, workspace_id: str, user_id: str, plugin: str, table: str, record_id: str) -> bool:
        call = await self._call(workspace_id, user_id, plugin, table)
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                row = await self._locked(session, call, record_id)
                if not self._may(call, "delete", row):
                    raise DataRefused(403, f"没有权限删表 {table} 里的这条记录")
                self._log(session, call, row.id, "delete", {name: [value, None] for name, value in row.data.items()})
                await session.execute(delete(PluginRecord).where(PluginRecord.id == row.id))
        return True

    async def _locked(self, session: AsyncSession, call: _Call, record_id: str) -> PluginRecord:
        """看得到才能改、删；锁住这一条，同一条记录的写排队。"""
        row = await session.scalar(select(PluginRecord).where(self._visible(call), PluginRecord.id == record_id)
                                   .with_for_update())
        if row is None:
            raise DataRefused(404, "没有这条记录，或你看不到它")
        return row

    @staticmethod
    def _log(session: AsyncSession, call: _Call, record_id: str, op: str, changes: dict[str, Any]) -> None:
        session.add(PluginRecordChange(workspace_id=call.workspace_id, record_id=record_id, plugin=call.plugin,
                                       table_name=call.table.name, actor_user_id=call.user_id, op=op,
                                       changes=changes))
