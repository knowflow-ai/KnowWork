"""插件清单里声明的数据表（plugins/data_tables.py，方案 tech-design-shared-host-plugins 3.5.2、3.5.3）：
上传时就把声明读清楚、校验好，存进安装记录；写错的当场说明哪里错。"""

import pytest

from knowwork_server.plugins.data_tables import TablesInvalid, allows, parse_tables, tables_from_json

EXPENSES = {
    "scope": "space",
    "fields": {
        "title": {"type": "text", "required": True, "maxLength": 200},
        "amount": {"type": "number", "required": True},
        "dept": {"type": "text"},
        "date": {"type": "date", "required": True},
        "payer": {"type": "person"},
        "status": {"type": "enum", "values": ["待审", "通过", "退回", "已撤回"], "default": "待审",
                   "transitions": [
                       {"from": "待审", "to": ["通过", "退回"], "by": "manage", "uiOnly": True},
                       {"from": ["待审", "退回"], "to": "已撤回", "by": "owner"}]},
        "note": {"type": "text", "write": "owner"},
    },
    "access": {"read": "owner|manage", "create": "use", "update": "owner|edit", "delete": "edit"},
}


def test_reads_tables_fields_rules_and_transitions():
    tables = parse_tables({"tables": {"expenses": EXPENSES, "drafts": {"scope": "person", "fields": {"text": {"type": "text"}}}}})
    expenses = tables["expenses"]
    assert expenses.scope == "space" and list(expenses.fields) == ["title", "amount", "dept", "date", "payer", "status", "note"]
    assert expenses.access["read"] == frozenset({"owner", "manage"}) and expenses.access["create"] == frozenset({"use"})
    status = expenses.fields["status"]
    assert status.default == "待审" and status.values == ("待审", "通过", "退回", "已撤回")
    assert [(t.sources, t.targets, t.by, t.ui_only) for t in status.transitions] == [
        (("待审",), ("通过", "退回"), frozenset({"manage"}), True),
        (("待审", "退回"), ("已撤回",), frozenset({"owner"}), False)]
    assert expenses.fields["note"].write == frozenset({"owner"})
    drafts = tables["drafts"]
    assert drafts.scope == "person" and drafts.access == {}, "按人的表不写规则"
    assert tables_from_json(tables_to_json := {name: table.to_json() for name, table in tables.items()}) == tables
    assert isinstance(tables_to_json["expenses"], dict)


def test_default_rules_for_shared_tables():
    table = parse_tables({"tables": {"t": {"scope": "space", "fields": {"a": {"type": "text"}}}}})["t"]
    assert table.access == {"read": frozenset({"use"}), "create": frozenset({"edit"}), "update": frozenset({"edit"}),
                            "delete": frozenset({"edit"})}, "不写时：用的人能看，编辑档能改"


@pytest.mark.parametrize(("raw", "words"), ids=str, argvalues=[
    ({"tables": []}, "tables"),
    ({"tables": {"Bad-Name": {"scope": "space", "fields": {}}}}, "表名"),
    ({"tables": {"sqlite_x": {"scope": "space", "fields": {}}}}, "保留"),
    ({"tables": {"t": {"scope": "team", "fields": {}}}}, "scope"),
    ({"tables": {"t": {"scope": "space", "fields": {"_id": {"type": "text"}}}}}, "字段名"),
    ({"tables": {"t": {"scope": "space", "fields": {"a": {"type": "money"}}}}}, "类型"),
    ({"tables": {"t": {"scope": "space", "fields": {"a": {"type": "enum"}}}}}, "values"),
    ({"tables": {"t": {"scope": "space", "fields": {"a": {"type": "number", "default": "x"}}}}}, "默认值"),
    ({"tables": {"t": {"scope": "space", "fields": {"a": {"type": "text"}}, "access": {"create": "owner"}}}}, "新建"),
    ({"tables": {"t": {"scope": "space", "fields": {"a": {"type": "text"}}, "access": {"read": "boss"}}}}, "规则"),
    ({"tables": {"t": {"scope": "space", "fields": {"a": {"type": "text"}}, "access": {"peek": "use"}}}}, "access"),
    ({"tables": {"t": {"scope": "space", "fields": {"a": {"type": "text", "transitions": []}}}}}, "流转"),
    ({"tables": {"t": {"scope": "space", "fields": {"s": {"type": "enum", "values": ["a"], "default": "a",
                                                          "transitions": [{"from": "a", "to": "z", "by": "use"}]}}}}},
     "取值"),
    ({"tables": {"t": {"scope": "space", "fields": {"s": {"type": "enum", "values": ["a", "b"], "default": "a",
                                                          "write": "edit",
                                                          "transitions": [{"from": "a", "to": "b", "by": "use"}]}}}}},
     "write"),
    ({"tables": {"t": {"scope": "person", "fields": {"a": {"type": "text"}}, "access": {"read": "use"}}}}, "按人"),
])
def test_rejects_what_is_written_wrong(raw, words):
    with pytest.raises(TablesInvalid) as caught:
        parse_tables(raw)
    assert words in str(caught.value)


def test_rules_check_tier_and_ownership():
    """规则里的词：owner 是这条记录的创建人；use、edit、manage 是对插件的档位，高档含低档。"""
    assert allows(frozenset({"use"}), "use", owner=False)
    assert allows(frozenset({"use"}), "manage", owner=False), "高档含低档"
    assert not allows(frozenset({"edit"}), "use", owner=True)
    assert allows(frozenset({"owner", "manage"}), "use", owner=True)
    assert not allows(frozenset({"owner", "manage"}), "use", owner=False)
    assert not allows(frozenset({"use"}), None, owner=True), "用不了这个插件就什么都不行"
