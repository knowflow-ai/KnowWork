"""文档解析的部署方式。内置的一种是本地部署的 MinerU（SELF_HOSTED），扩展可以登记别的，例如某个在线解析服务。

扩展在业务服务和 worker 里各登记一次（ApiContext.parser_kinds、WorkerContext.parser_kinds）：业务服务这边要名字、
提示文字和测试连接，worker 这边要它造客户端。登记的部署方式地址固定、只填令牌；它造出来的客户端和本地部署的
MinerU 客户端对外一样（parse、parse_full，结果是 MinerUResult），会话附件和知识库不用分辨是哪一种。
"""

import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Protocol

import httpx

# 内置的那一种：本地部署的 MinerU。定义在客户端那边，它只在类型检查时引用这里，不会循环导入
from ..attachments.mineru import SELF_HOSTED, MinerUOptions

KIND_PATTERN = re.compile(r"^[a-z][a-z0-9_]{1,15}$")  # 存进 document_parser.kind（String(16)）


class ParserConnection(Protocol):
    """一个令牌对应的连接：按每次调用的参数给出客户端，关停时一起关。"""

    def client(self, options: MinerUOptions) -> Any: ...

    async def aclose(self) -> None: ...


@dataclass(frozen=True)
class ParserKind:
    kind: str
    label: str                 # 「部署方式」里显示的名字
    base_url: str              # 固定的服务地址，界面里不让填
    # 按令牌造连接；transport 只给测试用
    connect: Callable[[str, httpx.AsyncBaseTransport | None], ParserConnection]
    # 测试连接：给令牌，回（通不通，给管理员看的话）；不上传文件、不耗额度
    probe: Callable[[str], Awaitable[tuple[bool, str]]]
    notice: str = ""           # 选它时界面上要写明的事，例如文件会上传到哪里
    token_help: str = ""       # 令牌那一栏的说明，例如去哪里申请


class ParserKinds:
    """扩展登记的部署方式（按登记顺序）。同一个实例交给配置服务和取客户端的一方。"""

    def __init__(self) -> None:
        self._kinds: dict[str, ParserKind] = {}

    def add(self, kind: ParserKind) -> None:
        if kind.kind == SELF_HOSTED or not KIND_PATTERN.match(kind.kind):
            raise ValueError(f"部署方式的名字不合规：{kind.kind}")
        if kind.kind in self._kinds:
            raise ValueError(f"部署方式重复登记：{kind.kind}")
        self._kinds = {**self._kinds, kind.kind: kind}

    def get(self, kind: str) -> ParserKind | None:
        return self._kinds.get(kind)

    def all(self) -> tuple[ParserKind, ...]:
        return tuple(self._kinds.values())
