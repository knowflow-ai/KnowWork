"""给用户看的字里不写死产品名：换了品牌的部署不该在报错、标题里露出 KnowWork。确实要名字时读平台名称（system.read_name）。"""

import ast
from pathlib import Path

import knowwork_server

ROOT = Path(knowwork_server.__file__).parent
# 默认品牌本身；内部端口的应用名、安装时的日志、沙箱代理证书的签发者：只有运维看得到
ALLOWED = {"system/brand.py": {"KnowWork"}, "app.py": {"KnowWork", "KnowWork internal"},
           "ops/bootstrap.py": {"KnowWork 部署密钥已就绪。"}, "ops/model_gateway.py": {"KnowWork model gateway"},
           # 宿主与内部接口约定的协议头，不能随部署品牌更名。
           "sandbox/egress/__main__.py": {"KnowWork", "KnowWork sandbox egress CA"}}


def _texts(tree: ast.AST) -> set[str]:
    """代码里的文字，不算说明（docstring）。"""
    docs = {id(node.value) for node in ast.walk(tree) if isinstance(node, ast.Expr)}
    return {node.value for node in ast.walk(tree)
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docs}


def test_product_name_is_not_written_into_texts():
    found = {}
    for path in ROOT.rglob("*.py"):
        name = path.relative_to(ROOT).as_posix()
        left = {text for text in _texts(ast.parse(path.read_text())) if "KnowWork" in text} - ALLOWED.get(name, set())
        if left:
            found[name] = left
    assert found == {}
