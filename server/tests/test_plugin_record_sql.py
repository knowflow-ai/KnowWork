"""插件数据表的 SQL 沙箱（plugins/record_sql.py）：每次查询起一个内存 SQLite，只许读声明过的表。
- 认出语句读了哪些表、哪些列（count(*) 也算读了这张表）；
- 写、ATTACH、PRAGMA、读系统表、白名单以外的函数、多条语句一律拒；死循环到点掐掉；结果行数有上限。"""

import time

import pytest

from knowwork_server.plugins.data_tables import parse_tables
from knowwork_server.plugins.record_sql import SqlLimits, SqlRefused, referenced, run

TABLES = parse_tables({"tables": {
    "items": {"scope": "space", "fields": {"title": {"type": "text"}, "amount": {"type": "number"},
                                           "done": {"type": "boolean"}, "meta": {"type": "json"}}},
    "tags": {"scope": "space", "fields": {"item": {"type": "text"}, "tag": {"type": "text"}}},
}})
ROWS = {"items": [{"_id": f"r{i}", "_owner": "alice", "_created_at": "2026-12-01T00:00:00+00:00", "_revision": 1,
                   "title": f"第{i}条", "amount": i * 10, "done": i % 2 == 0, "meta": {"n": i}} for i in range(5)],
        "tags": [{"_id": "t1", "item": "r1", "tag": "急"}, {"_id": "t2", "item": "r3", "tag": "急"}]}


def test_knows_which_tables_and_columns_a_statement_reads():
    assert referenced(TABLES, "SELECT count(*) FROM items", []) == {"items": {""}}
    reads = referenced(TABLES, "SELECT i.title, t.tag FROM items i JOIN tags t ON t.item = i._id WHERE i.amount > ?", [5])
    assert reads == {"items": {"title", "_id", "amount"}, "tags": {"tag", "item"}}


def test_runs_joins_aggregates_windows_and_json():
    joined = run(TABLES, ROWS, "SELECT i.title FROM items i JOIN tags t ON t.item = i._id ORDER BY i.amount", [])
    assert joined == {"columns": ["title"], "rows": [["第1条"], ["第3条"]], "truncated": False}
    totals = run(TABLES, ROWS, "SELECT done, sum(amount) AS total FROM items GROUP BY done ORDER BY done", [])
    assert totals["rows"] == [[0, 40.0], [1, 60.0]], "布尔装成 0/1，数字是浮点"
    ranked = run(TABLES, ROWS, "SELECT title, rank() OVER (ORDER BY amount DESC) FROM items LIMIT 1", [])
    assert ranked["rows"] == [["第4条", 1]]
    assert run(TABLES, ROWS, "SELECT json_extract(meta, '$.n') FROM items WHERE _id = ?", ["r2"])["rows"] == [[2]]
    spread = "SELECT count(*) FROM items, json_each(json_array(1, 2)) WHERE items._id = 'r1'"
    assert run(TABLES, ROWS, spread, [])["rows"] == [[2]], "json_each 能用"
    monthly = ("WITH m AS (SELECT strftime('%Y-%m', _created_at) AS month, amount FROM items) "
               "SELECT month, count(*) FROM m GROUP BY month")
    assert run(TABLES, ROWS, monthly, [])["rows"] == [["2026-12", 5]], "CTE 能用"
    capped = run(TABLES, ROWS, "SELECT _id FROM items", [], SqlLimits(rows=3))
    assert len(capped["rows"]) == 3 and capped["truncated"] is True


@pytest.mark.parametrize(("statement", "words"), ids=str, argvalues=[
    ("INSERT INTO items (_id) VALUES ('x')", "只许读"),
    ("DELETE FROM items", "只许读"),
    ("UPDATE items SET title = 'x'", "只许读"),
    ("CREATE TABLE z (a)", "只许读"),
    ("ATTACH DATABASE '/tmp/x.db' AS x", "只许读"),
    ("PRAGMA table_info(items)", "只许读"),
    ("SELECT name FROM sqlite_master", "只许读"),
    ("SELECT * FROM pragma_table_info('items')", "只许读"),
    ("SELECT hex(randomblob(10))", "只许读"),
    ("SELECT load_extension('x')", "只许读"),
    ("SELECT 1; SELECT 2", "一条"),
    ("SELECT * FROM nope", "SQL 出错"),
    ("   ", "SELECT"),
])
def test_refuses_anything_but_reading_declared_tables(statement, words):
    with pytest.raises(SqlRefused) as caught:
        run(TABLES, ROWS, statement, [])
    assert words in str(caught.value)


def test_long_running_statements_are_stopped():
    endless = "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT count(*) FROM c"
    with pytest.raises(SqlRefused) as caught:
        run(TABLES, ROWS, endless, [], SqlLimits(seconds=0.2))
    assert "太久" in str(caught.value)
    with pytest.raises(SqlRefused):
        run(TABLES, ROWS, "SELECT ?", [object()])
    # 先在空表上跑一遍看读了哪些表（referenced）：死循环的递归 CTE 在空表上照样死循环，这一步也要到点掐掉，
    # 不然整个业务服务卡住（出过：只给后面装数据那一步设了超时）
    started = time.monotonic()
    with pytest.raises(SqlRefused) as early:
        referenced(TABLES, endless, [], SqlLimits(seconds=0.2))
    assert "太久" in str(early.value) and time.monotonic() - started < 5
