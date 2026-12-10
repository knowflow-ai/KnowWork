"""从模型的回答里取 JSON（后台按格式要结论的几处共用：答上没有的判断、核实、归主题、读说法）。

提示词要的是 {"results": [...]} 这种带外层的对象，模型却常省掉外层直接回数组、包一层 ```json 代码块、前后加几句话。
原来每处都只找第一个 { 到最后一个 } 解析，回数组时整批看不懂，又不报错，下次照样重来（2026-12-09 端到端时 qwen3.8
这样回，核实一直没做成）。这里从第一个 { 或 [ 起按 JSON 读一个完整的值；回的是数组时当成外层那个列表。
"""

import json
from typing import Any

_DECODER = json.JSONDecoder()


def json_value(text: str) -> Any:
    """回答里第一个完整的 JSON 对象或数组；没有、读不出来是 None。"""
    for start, char in enumerate(text):
        if char in "{[":
            try:
                value, _ = _DECODER.raw_decode(text, start)
            except ValueError:
                continue
            return value
    return None


def json_list(text: str, key: str) -> list[Any] | None:
    """要的是 {key: [...]}：带外层的取 key 那一项，直接回数组的就是它；都不是返回 None。"""
    value = json_value(text)
    if isinstance(value, dict):
        value = value.get(key)
    return value if isinstance(value, list) else None
