"""插件数据表的记录（plugins/records.py、record_query.py）：用报销台账走一遍，和生产一样用不是表主人的应用账号连库。
- 按权限取可见行：读规则 owner|manage 时普通人只看到自己建的，管理档看全部；按人的表只有本人；
- 写：类型、必填、没声明的字段、新建时流转字段只能是默认值、单条大小与表的条数上限；
- 改：看得到才能改；字段级 write；状态流转按档位，uiOnly 的只认界面；带 revision 时被别人改过就拒；
- 每次写记改动记录，history 取得到经过；
- 结构化查询：条件、排序、游标翻页、汇总，写错的说明原因。"""

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.db.base import make_engine, make_workspace_sessionmaker
from knowwork_server.db.migrate import MAIN_LINE, upgrade_to_head
from knowwork_server.kernel.tokens import TokenOwner, TokenSigner, derive_key
from knowwork_server.plugins.data import PLUGIN_DATA_AUDIENCE, DataRefused, PluginData, build_plugin_data_router
from knowwork_server.plugins.data_tables import parse_tables
from knowwork_server.plugins.records import DataTarget, RecordLimits, Records

pytestmark = pytest.mark.anyio
WS, PLUGIN = "ws_rec", "kw-expense"
TABLES = parse_tables({"tables": {
    "expenses": {
        "scope": "space",
        "fields": {
            "title": {"type": "text", "required": True, "maxLength": 200},
            "amount": {"type": "number", "required": True},
            "dept": {"type": "text"},
            "date": {"type": "date", "required": True},
            "note": {"type": "text", "write": "owner"},
            "status": {"type": "enum", "values": ["待审", "通过", "退回", "已撤回"], "default": "待审",
                       "transitions": [
                           {"from": "待审", "to": ["通过", "退回"], "by": "manage", "uiOnly": True},
                           {"from": ["待审", "退回"], "to": "已撤回", "by": "owner"}]},
        },
        "access": {"read": "owner|manage", "create": "use", "update": "owner|edit", "delete": "manage"},
    },
    "drafts": {"scope": "person", "fields": {"text": {"type": "text"}}},
    "budgets": {"scope": "space", "fields": {"dept": {"type": "text"}, "limit": {"type": "number"}},
                "access": {"read": "manage", "create": "manage"}},
}})
# 档位：alice、bob 普通人（使用），carol 主管（管理），dave 编辑，eve 用不了
TIERS = {"alice": "use", "bob": "use", "carol": "manage", "dave": "edit", "eve": None}


@pytest.fixture
async def records(app_db):
    await upgrade_to_head(app_db.owner_url, app_role=app_db.role, branches=MAIN_LINE)
    engine = make_engine(app_db.app_url)

    async def resolve(workspace_id: str, user_id: str, plugin: str) -> DataTarget | None:
        if plugin != PLUGIN or user_id not in TIERS:
            return None
        return DataTarget(installation_id="pi_expense", tables=TABLES, tier=TIERS[user_id])

    yield Records(make_workspace_sessionmaker(engine), resolve, limits=RecordLimits(rows_per_table=20, record_bytes=600))
    await engine.dispose()


async def refused(call) -> tuple[int, str]:
    with pytest.raises(DataRefused) as caught:
        await call
    return caught.value.status, str(caught.value)


def expense(title: str, amount: float, dept: str = "研发", day: str = "2026-11-03") -> dict:
    return {"title": title, "amount": amount, "dept": dept, "date": day}


async def test_who_sees_what_and_who_can_write(records):
    mine = await records.insert(WS, "alice", PLUGIN, "expenses", expense("打车", 52.5))
    assert (mine["_owner"], mine["status"], mine["_revision"]) == ("alice", "待审", 1), "流转字段取默认值"
    await records.insert(WS, "bob", PLUGIN, "expenses", expense("住宿", 680))
    titles = lambda result: sorted(item["title"] for item in result["records"])
    assert titles(await records.query(WS, "alice", PLUGIN, "expenses", {})) == ["打车"], "普通人只看到自己建的"
    assert titles(await records.query(WS, "carol", PLUGIN, "expenses", {})) == ["住宿", "打车"], "管理档看全部"
    assert await records.get(WS, "bob", PLUGIN, "expenses", mine["_id"]) is None
    assert (await refused(records.query(WS, "eve", PLUGIN, "expenses", {})))[0] == 403, "用不了插件就什么都不行"
    assert (await refused(records.query(WS, "zed", PLUGIN, "expenses", {})))[0] == 403

    # 写之前按声明校验
    for bad, words in (({"title": "x", "date": "2026-11-03"}, "必填"), ({**expense("x", 1), "amount": "一百"}, "number"),
                       ({**expense("x", 1), "date": "11月3日"}, "date"), ({**expense("x", 1), "boss": 1}, "没有字段"),
                       ({**expense("x", 1), "status": "通过"}, "只能是 待审"), ({**expense("x" * 600, 1)}, "text")):
        status, message = await refused(records.insert(WS, "alice", PLUGIN, "expenses", bad))
        assert status == 422 and words in message, (bad, message)
    assert (await refused(records.insert(WS, "alice", PLUGIN, "expenses", expense("x" * 190, 1, dept="y" * 400))))[0] == 413
    assert (await refused(records.insert(WS, "alice", PLUGIN, "nope", {})))[0] == 404

    # 改：看得到才能改；字段级 write：备注只有创建人能改
    assert (await refused(records.update(WS, "bob", PLUGIN, "expenses", mine["_id"], {"title": "改"})))[0] == 404
    edited = await records.update(WS, "alice", PLUGIN, "expenses", mine["_id"], {"title": "打车去机场", "note": "加班"})
    assert (edited["title"], edited["_revision"]) == ("打车去机场", 2)
    status, message = await refused(records.update(WS, "carol", PLUGIN, "expenses", mine["_id"], {"note": "改备注"}))
    assert status == 403 and "note" in message
    stale = records.update(WS, "alice", PLUGIN, "expenses", mine["_id"], {"title": "再改"}, revision=1)
    assert (await refused(stale))[0] == 409, "被别人改过就拒"
    assert (await records.update(WS, "alice", PLUGIN, "expenses", mine["_id"], {"title": "打车去机场"}))["_revision"] == 2, \
        "没变的不算一次改动"


async def test_approval_follows_the_transitions(records):
    made = await records.insert(WS, "alice", PLUGIN, "expenses", expense("出差", 1200))
    rid = made["_id"]
    status, message = await refused(records.update(WS, "alice", PLUGIN, "expenses", rid, {"status": "通过"}))
    assert status == 403 and "不能把 status 从 待审 改成 通过" in message, "自己批不了"
    status, message = await refused(records.update(WS, "carol", PLUGIN, "expenses", rid, {"status": "通过"}))
    assert status == 403 and "插件界面" in message, "主管也得在界面上点（挡被注入的模型）"
    approved = await records.update(WS, "carol", PLUGIN, "expenses", rid, {"status": "通过"}, ui=True)
    assert approved["status"] == "通过"
    assert (await refused(records.update(WS, "alice", PLUGIN, "expenses", rid, {"status": "已撤回"})))[0] == 403, \
        "通过了就撤不回"

    other = await records.insert(WS, "bob", PLUGIN, "expenses", expense("餐费", 80))
    withdrawn = await records.update(WS, "bob", PLUGIN, "expenses", other["_id"], {"status": "已撤回"})
    assert withdrawn["status"] == "已撤回", "创建人自己撤回，不用界面"

    history = await records.history(WS, "alice", PLUGIN, "expenses", rid)
    assert [(item["actor"], item["op"]) for item in history] == [("alice", "insert"), ("carol", "update")]
    assert history[1]["changes"] == {"status": ["待审", "通过"]}
    assert (await refused(records.history(WS, "bob", PLUGIN, "expenses", rid)))[0] == 404

    assert (await refused(records.delete(WS, "alice", PLUGIN, "expenses", rid)))[0] == 403, "删要管理档"
    assert await records.delete(WS, "carol", PLUGIN, "expenses", rid) is True
    assert await records.get(WS, "carol", PLUGIN, "expenses", rid) is None


async def test_person_tables_are_only_for_oneself(records):
    await records.insert(WS, "alice", PLUGIN, "drafts", {"text": "草稿"})
    assert [item["text"] for item in (await records.query(WS, "alice", PLUGIN, "drafts", {}))["records"]] == ["草稿"]
    assert (await records.query(WS, "carol", PLUGIN, "drafts", {}))["records"] == [], "管理档也看不到别人的"
    assert (await records.me(WS, "carol", PLUGIN)) == {"userId": "carol", "tier": "manage"}


async def test_structured_queries_filter_sort_page_and_group(records):
    for title, amount, dept, day in (("打车", 52.5, "研发", "2026-11-03"), ("住宿", 680, "销售", "2026-11-05"),
                                     ("机票", 1500, "销售", "2026-11-20"), ("会议室", 3000, "研发", "2026-12-01"),
                                     ("餐费", 80, "研发", "2026-11-28")):
        await records.insert(WS, "alice", PLUGIN, "expenses", expense(title, amount, dept, day))
    query = lambda spec: records.query(WS, "carol", PLUGIN, "expenses", spec)
    big = await query({"where": {"amount": {"gte": 600}, "date": {"between": ["2026-11-01", "2026-11-30"]}},
                       "orderBy": [{"field": "amount", "desc": True}]})
    assert [item["title"] for item in big["records"]] == ["机票", "住宿"] and big["next"] is None

    first = await query({"orderBy": [{"field": "amount"}], "limit": 2})
    second = await query({"orderBy": [{"field": "amount"}], "limit": 2, "after": first["next"]})
    third = await query({"orderBy": [{"field": "amount"}], "limit": 2, "after": second["next"]})
    assert [item["amount"] for page in (first, second, third) for item in page["records"]] == [52.5, 80, 680, 1500, 3000]
    assert third["next"] is None

    either = await query({"where": {"or": [{"title": {"contains": "车"}}, {"dept": "销售"}]}, "select": ["title"]})
    assert sorted(item["title"] for item in either["records"]) == ["住宿", "打车", "机票"]
    assert set(either["records"][0]) == {"_id", "_owner", "_created_at", "_updated_at", "_revision", "title"}

    groups = await query({"groupBy": ["dept"], "aggregate": {"total": {"sum": "amount"}, "n": {"count": "*"}}})
    assert sorted(groups["groups"], key=lambda item: item["n"]) == [{"dept": "销售", "total": 2180, "n": 2},
                                                                   {"dept": "研发", "total": 3132.5, "n": 3}]

    for bad, words in (({"where": {"boss": 1}}, "没有字段"), ({"where": {"amount": {"like": 1}}}, "运算符"),
                       ({"where": {"amount": {"gte": "多"}}}, "对不上"), ({"limit": 9999}, "limit"),
                       ({"orderBy": [{"field": "amount"}, {"field": "date"}]}, "orderBy"),
                       ({"after": "garbage"}, "游标"), ({"aggregate": {"t": {"sum": "title"}}}, "数字"),
                       ({"page": 2}, "认不出"), ({"offset": -1}, "offset"), ({"offset": 1.5}, "offset"),
                       ({"offset": 2, "after": first["next"]}, "不能同时")):
        status, message = await refused(query(bad))
        assert status == 422 and words in message, (bad, message)


async def test_numbered_pages_use_offset_and_an_ungrouped_count(records):
    """界面按页码翻（表格的分页条）：第 N 页是 offset (N-1)×每页条数，总数是不分组的 count 汇总。"""
    for index in range(7):
        await records.insert(WS, "alice", PLUGIN, "expenses", expense(f"第{index}笔", index * 10, "研发", "2026-11-03"))
    await records.insert(WS, "alice", PLUGIN, "expenses", expense("销售的", 999, "销售", "2026-11-03"))
    query = lambda spec: records.query(WS, "carol", PLUGIN, "expenses", spec)
    where = {"dept": "研发"}
    pages = [await query({"where": where, "orderBy": [{"field": "amount"}], "limit": 3, "offset": offset})
             for offset in (0, 3, 6, 9)]
    assert [[item["amount"] for item in page["records"]] for page in pages] == [[0, 10, 20], [30, 40, 50], [60], []]
    assert pages[1]["next"] is not None and pages[2]["next"] is None, "带 offset 也照样给下一页的游标"
    total = await query({"where": where, "aggregate": {"n": {"count": "*"}}})
    assert total == {"groups": [{"n": 7}]}
    nothing = await query({"where": {"dept": "财务"}, "aggregate": {"n": {"count": "*"}}})
    assert nothing == {"groups": [{"n": 0}]}, "没有记录时总数也有一行，是 0"


async def test_a_table_holds_a_limited_number_of_records(records):
    for index in range(20):
        await records.insert(WS, "alice", PLUGIN, "drafts", {"text": str(index)})
    status, message = await refused(records.insert(WS, "alice", PLUGIN, "drafts", {"text": "多一条"}))
    assert status == 413 and "20" in message
    assert len((await records.query(WS, "bob", PLUGIN, "drafts", {}))["records"]) == 0


SIGNER = TokenSigner(derive_key("r" * 40, "host-callback"))


def token(user: str) -> str:
    return SIGNER.issue(audience=PLUGIN_DATA_AUDIENCE, workspace_id=WS, ttl_seconds=60, owner=TokenOwner(WS, user))


async def test_record_routes_share_the_plugin_data_tokens_and_honour_the_ui_mark(records):
    """数据表的接口挂在插件数据接口下、同一套令牌；字段流转的 uiOnly 只认宿主带的「界面发起」请求头。"""

    async def nothing(workspace_id: str, user_id: str) -> frozenset[str]:
        return frozenset()

    app = FastAPI()
    app.include_router(build_plugin_data_router(PluginData(records._sessions, nothing), SIGNER, records=records))
    base = "/internal/extensions/plugin-data"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://internal") as http:
        def post(path: str, body: dict, user: str, **headers: str):
            return http.post(f"{base}{path}", json={"plugin": PLUGIN, **body},
                             headers={"authorization": f"Bearer {token(user)}", **headers})

        made = await post("/records/insert", {"table": "expenses", "values": expense("打车", 52.5)}, "alice")
        assert made.status_code == 200, made.text
        rid = made.json()["_id"]
        assert (await post("/records/query", {"table": "expenses"}, "alice")).json()["records"][0]["_id"] == rid
        approve = {"table": "expenses", "id": rid, "values": {"status": "通过"}}
        refused_by_model = await post("/records/update", approve, "carol")
        assert refused_by_model.status_code == 403 and "插件界面" in refused_by_model.json()["detail"]
        approved = await post("/records/update", approve, "carol", **{"x-knowwork-ui": "1"})
        assert approved.status_code == 200 and approved.json()["status"] == "通过"
        history = (await post("/records/history", {"table": "expenses", "id": rid}, "alice")).json()["history"]
        assert [item["op"] for item in history] == ["insert", "update"]
        assert (await post("/me", {}, "carol")).json() == {"userId": "carol", "tier": "manage"}
        assert (await post("/records/get", {"table": "expenses", "id": rid}, "bob")).json() == {"found": False,
                                                                                                "record": None}
        assert (await post("/records/insert", {"table": "Bad", "values": {}}, "alice")).status_code == 422
        unsigned = await http.post(f"{base}/records/query", json={"plugin": PLUGIN, "table": "expenses"})
        assert unsigned.status_code == 401


async def test_sql_runs_only_on_rows_the_caller_can_see(records):
    """SQL 在内存 SQLite 里跑，装进去的只有调用人看得到的行：普通人连表、汇总也只算自己的；看不了的表说清是哪张。"""
    for user, title, amount, dept in (("alice", "打车", 50, "研发"), ("alice", "住宿", 600, "研发"),
                                      ("bob", "机票", 1500, "销售")):
        await records.insert(WS, user, PLUGIN, "expenses", expense(title, amount, dept))
    await records.insert(WS, "carol", PLUGIN, "budgets", {"dept": "研发", "limit": 1000})
    total = "SELECT dept, sum(amount) FROM expenses GROUP BY dept ORDER BY dept"
    assert (await records.sql(WS, "alice", PLUGIN, total, []))["rows"] == [["研发", 650.0]], "只算自己的"
    assert len((await records.sql(WS, "carol", PLUGIN, total, []))["rows"]) == 2, "管理档算全部"
    over = ("SELECT e.dept, sum(e.amount) - b.\"limit\" FROM expenses e JOIN budgets b ON b.dept = e.dept "
            "WHERE e.amount > ? GROUP BY e.dept")
    assert (await records.sql(WS, "carol", PLUGIN, over, [10]))["rows"] == [["研发", -350.0]]
    status, message = await refused(records.sql(WS, "alice", PLUGIN, over, [10]))
    assert status == 403 and "budgets" in message, "用到看不了的表就拒，说清是哪张"
    assert (await refused(records.sql(WS, "alice", PLUGIN, "DELETE FROM expenses", [])))[0] == 422
    assert (await refused(records.sql(WS, "eve", PLUGIN, total, [])))[0] == 403


async def test_sql_refuses_tables_too_big_to_load(app_db, records):
    small = Records(records._sessions, records._resolve, limits=RecordLimits(sql_rows=2))
    for index in range(3):
        await small.insert(WS, "carol", PLUGIN, "budgets", {"dept": str(index), "limit": index})
    status, message = await refused(small.sql(WS, "carol", PLUGIN, "SELECT count(*) FROM budgets", []))
    assert status == 413 and "结构化查询" in message
