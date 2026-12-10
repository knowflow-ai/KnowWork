"""从模型回答里取 JSON（models/replies.py）：后台按格式要结论的几处共用。模型常省掉外层直接回数组、包代码块、前后加话。"""

from knowwork_server.models.replies import json_list, json_value


def test_reads_the_first_complete_json_value_wherever_it_starts():
    assert json_value('好的：{"results": [1]} 以上') == {"results": [1]}
    assert json_value("```json\n[1, 2]\n```") == [1, 2]
    assert json_value("说明：见 [注 1。然后 {\"a\": 1}") == {"a": 1}, "读不出来的 [ 跳过，接着找"
    assert json_value("没有 JSON") is None


def test_a_list_comes_back_with_or_without_the_outer_object():
    assert json_list('{"results": [{"id": "v0"}]}', "results") == [{"id": "v0"}]
    assert json_list('[{"id": "v0"}]', "results") == [{"id": "v0"}], "省掉外层直接回数组"
    assert json_list('{"items": []}', "results") is None
    assert json_list('{"results": "不是列表"}', "results") is None
