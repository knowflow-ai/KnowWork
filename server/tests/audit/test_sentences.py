"""登记了动作名的写接口在审计页都有一句话：actions.py 的登记表里每个动作名，前端句子表（web 的
features/admin/audit/sentence.ts）都要配一句。之前登记表加了 skill_submission.approve 这类动作却忘了配句子，
页面只能写「调用了接口 skill_submission.approve」；两边一起改，漏了这里红。"""

import re
from pathlib import Path

from knowwork_server.audit.actions import ROUTE_ACTIONS

SENTENCES = Path(__file__).resolve().parents[3] / "web" / "src" / "features" / "admin" / "audit" / "sentence.ts"


def test_every_registered_action_has_a_sentence():
    text = SENTENCES.read_text(encoding="utf-8")
    table = text[text.index("const SENTENCES"):text.index("};", text.index("const SENTENCES"))]
    have = set(re.findall(r"^\s+'([a-z_.]+)':", table, re.MULTILINE))
    assert sorted({spec.action for spec in ROUTE_ACTIONS.values()} - have) == []
