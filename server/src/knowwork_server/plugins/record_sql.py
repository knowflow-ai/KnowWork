"""插件数据表的 SQL（ctx.pluginData.sql(语句, 参数)，方案 tech-design-shared-host-plugins 3.5.4）：每次查询起一个内存 SQLite。

业务服务先按权限取出调用人能看的行（records.py），装进这里的内存库：每张声明的表一张同名表，列按声明的类型，加系统字段；
插件写的 SQL 只在里面跑，碰不到主库。权限在装数据那一步就做完了，SQL 怎么写都越不了权。用的是 Python 标准库 sqlite3，
不加依赖；方言就是 SQLite（连表、汇总、窗口函数、json_extract 都有）。

沙箱收紧：
- 只许一条语句；授权回调只许 SELECT、读列、白名单里的函数、递归 CTE，拒绝 ATTACH、PRAGMA 和一切写；只读声明过的表；
- 扩展加载默认关；值的长度、语句长度设上限；进度回调做超时（递归 CTE 死循环也掐得掉）；结果行数设上限；
- 参数一律按 ? 绑定。
只装用到的：先在空表上跑一遍，授权回调报出这条语句读了哪些表、哪些列，调用方只取这些。
"""

import json
import sqlite3
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from .data_tables import TableSpec

SYSTEM_COLUMNS = (("_id", "TEXT"), ("_owner", "TEXT"), ("_created_at", "TEXT"), ("_updated_at", "TEXT"),
                  ("_revision", "INTEGER"))
_AFFINITY = {"text": "TEXT", "number": "REAL", "boolean": "INTEGER", "date": "TEXT", "datetime": "TEXT",
             "enum": "TEXT", "person": "TEXT", "json": "TEXT"}
# 能用的函数：标量、汇总、窗口、日期、JSON。不在里面的一律拒（例如 load_extension、randomblob 这类）
ALLOWED_FUNCTIONS = frozenset({
    "abs", "avg", "char", "coalesce", "count", "date", "datetime", "format", "glob", "group_concat", "hex", "ifnull",
    "iif", "instr", "julianday", "length", "like", "lower", "ltrim", "max", "min", "nullif", "printf", "quote",
    "replace", "round", "rtrim", "sign", "strftime", "substr", "substring", "sum", "time", "total", "trim", "typeof",
    "unicode", "upper", "unixepoch", "floor", "ceil", "ceiling",
    "row_number", "rank", "dense_rank", "percent_rank", "cume_dist", "ntile", "lag", "lead", "first_value",
    "last_value", "nth_value",
    "json", "json_array", "json_array_length", "json_extract", "json_group_array", "json_group_object",
    "json_object", "json_type", "json_valid",
})
_READS = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE}
# 能读的表值函数（拆 JSON 数组、对象）；声明表时不能用这些名字（data_tables.py 的保留名）
TABLE_FUNCTIONS = frozenset({"json_each", "json_tree"})


class SqlRefused(ValueError):
    """这条 SQL 不能跑或跑出错；message 交给插件。"""


@dataclass(frozen=True)
class SqlLimits:
    statement_chars: int = 10_000
    params: int = 100
    rows: int = 1_000
    seconds: float = 3.0
    value_bytes: int = 1_000_000


def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _schema(conn: sqlite3.Connection, tables: Mapping[str, TableSpec]) -> None:
    for name, spec in tables.items():
        columns = [*SYSTEM_COLUMNS, *((field, _AFFINITY[field_spec.type]) for field, field_spec in spec.fields.items())]
        conn.execute(f"CREATE TABLE {_quote(name)} ({', '.join(f'{_quote(c)} {t}' for c, t in columns)})")


def _check(statement: str, params: Sequence[Any], limits: SqlLimits) -> None:
    if not isinstance(statement, str) or not statement.strip():
        raise SqlRefused("要给一条 SELECT 语句")
    if len(statement) > limits.statement_chars:
        raise SqlRefused(f"语句太长（最多 {limits.statement_chars} 个字符）")
    if len(params) > limits.params or not all(v is None or isinstance(v, str | int | float | bool) for v in params):
        raise SqlRefused(f"参数要是文字、数字、真假或空，最多 {limits.params} 个")


def _guard(tables: Mapping[str, TableSpec], reads: dict[str, set[str]] | None):
    """授权回调：只许读声明过的表、白名单里的函数；reads 给了就记下读了哪些表、哪些列。"""

    def authorize(action: int, first: str | None, second: str | None, database: str | None, _source: str | None) -> int:
        if action not in _READS:
            return sqlite3.SQLITE_DENY
        if action == sqlite3.SQLITE_FUNCTION:
            return sqlite3.SQLITE_OK if (second or "").lower() in ALLOWED_FUNCTIONS else sqlite3.SQLITE_DENY
        if action != sqlite3.SQLITE_READ:
            return sqlite3.SQLITE_OK
        if first in tables:
            if reads is not None:
                reads.setdefault(first, set()).add(second or "")
            return sqlite3.SQLITE_OK
        if first in TABLE_FUNCTIONS:
            return sqlite3.SQLITE_OK
        if (first or "").lower().startswith(("sqlite_", "pragma_")):
            return sqlite3.SQLITE_DENY  # 系统表（sqlite_master 等）、pragma_* 表值函数
        # 别的名字：没有库名的是 CTE、子查询自己的（实测：count(*)、SELECT 1 这类整表读也不带库名，但真表的名字都在上面
        # 认过了）；带库名的是没声明的真表，拒
        return sqlite3.SQLITE_OK if database is None else sqlite3.SQLITE_DENY

    return authorize


def _connect(tables: Mapping[str, TableSpec], limits: SqlLimits) -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:", isolation_level=None, check_same_thread=False)
    conn.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, limits.value_bytes)
    conn.setlimit(sqlite3.SQLITE_LIMIT_SQL_LENGTH, limits.statement_chars + 1_000)
    conn.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
    _schema(conn, tables)
    return conn


def _explain(error: sqlite3.Error) -> SqlRefused:
    text = str(error)
    if "not authorized" in text or "prohibited" in text:
        return SqlRefused("这条 SQL 只许读本插件声明的表，函数只能用常见的标量、汇总、窗口、日期与 JSON 函数")
    if "interrupted" in text:
        return SqlRefused("SQL 跑得太久，已经停下；缩小范围或换个写法再试")
    return SqlRefused(f"SQL 出错：{text}")


def _bounded(conn: sqlite3.Connection, statement: str, params: Sequence[Any], limits: SqlLimits) -> sqlite3.Cursor:
    """跑这条语句，到点掐掉（进度回调，递归 CTE 死循环也掐得掉）。调用方按行数上限取结果。"""
    deadline = time.monotonic() + limits.seconds
    conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 10_000)
    return conn.execute(statement, tuple(params))


def referenced(tables: Mapping[str, TableSpec], statement: str, params: Sequence[Any],
               limits: SqlLimits | None = None) -> dict[str, set[str]]:
    """这条语句读了哪些表、哪些列：在空表上跑一遍，授权回调记下来。语句不合规矩的这一步就拒。空表上死循环的语句照样死循环，
    这一步同样到点掐掉、按行数上限取。CPU 活，调用方放到线程里跑。"""
    limits = limits or SqlLimits()
    _check(statement, params, limits)
    reads: dict[str, set[str]] = {}
    conn = _connect(tables, limits)
    try:
        conn.set_authorizer(_guard(tables, reads))
        _bounded(conn, statement, params, limits).fetchmany(limits.rows + 1)
    except sqlite3.ProgrammingError as error:
        raise SqlRefused("一次只能跑一条 SELECT 语句") if "one statement" in str(error) else _explain(error) from error
    except sqlite3.Error as error:
        raise _explain(error) from error
    finally:
        conn.close()
    return reads


def _cell(kind: str, value: Any) -> Any:
    if value is None:
        return None
    if kind == "boolean":
        return 1 if value else 0
    if kind == "json":
        return json.dumps(value, ensure_ascii=False)
    return value


def run(tables: Mapping[str, TableSpec], rows: Mapping[str, Sequence[Mapping[str, Any]]], statement: str,
        params: Sequence[Any], limits: SqlLimits | None = None) -> dict[str, Any]:
    """装进可见行（表名 → 记录，记录是系统字段加声明的字段）再跑。CPU 活，调用方放到线程里。"""
    limits = limits or SqlLimits()
    _check(statement, params, limits)
    conn = _connect(tables, limits)
    try:
        for name, records in rows.items():
            spec = tables[name]
            columns = [column for column, _ in SYSTEM_COLUMNS] + list(spec.fields)
            kinds = ["text"] * len(SYSTEM_COLUMNS) + [spec.fields[field].type for field in spec.fields]
            conn.executemany(
                f"INSERT INTO {_quote(name)} VALUES ({', '.join('?' * len(columns))})",
                ([_cell(kind, record.get(column)) for column, kind in zip(columns, kinds, strict=True)]
                 for record in records))
        conn.set_authorizer(_guard(tables, None))
        cursor = _bounded(conn, statement, params, limits)
        fetched = cursor.fetchmany(limits.rows + 1)
        columns = [item[0] for item in cursor.description or ()]
    except sqlite3.ProgrammingError as error:
        raise SqlRefused("一次只能跑一条 SELECT 语句") if "one statement" in str(error) else _explain(error) from error
    except sqlite3.Error as error:
        raise _explain(error) from error
    finally:
        conn.close()
    return {"columns": columns, "rows": [list(row) for row in fetched[:limits.rows]],
            "truncated": len(fetched) > limits.rows}
