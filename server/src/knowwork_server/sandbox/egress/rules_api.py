"""出网代理来要规则的内部接口：代理带自己的服务口令（Authorization），再带会话容器的口令（X-Container-Token）。

给出这段会话的：允不允许上网、额外放行的内网域名或网段、凭据（占位符、真值、允许发往的域名）。凭据范围是这段对话的
主人能用的全部技能（skills/environment.py 的 egress）；对话没了、主人不在空间里了，就当口令无效（代理回 407）。
代理按口令缓存一小会儿（addon.py），管理员改了值或域名最多这么久生效。
"""

import hmac
from collections.abc import Awaitable, Callable, Sequence
from typing import Any, Protocol

from fastapi import APIRouter, Header
from fastapi.responses import JSONResponse

from .tokens import ContainerTokens

RULES_PATH = "/internal/egress/v1/rules"


class Credential(Protocol):
    placeholder: str
    value: str
    hosts: tuple[str, ...]


OwnerOf = Callable[[str, str], Awaitable[str | None]]  # (空间, 会话即对话 id) → 对话主人；不在这个空间的对话为 None
MemberCheck = Callable[[str, str], bool]  # (用户, 空间) → 还是不是成员
Credentials = Callable[[str, str, str], Awaitable[Sequence[Credential]]]  # (空间, 用户, 会话) → 凭据


def build_egress_router(tokens: ContainerTokens, secret: str, owner_of: OwnerOf, is_member: MemberCheck,
                        credentials: Credentials, *, allow_internet: bool, allow: Sequence[str]) -> APIRouter:
    router = APIRouter()
    expected = f"Bearer {secret}"

    @router.get(RULES_PATH, include_in_schema=False)
    async def rules(authorization: str | None = Header(default=None),
                    x_container_token: str | None = Header(default=None)) -> Any:
        """出网代理按会话容器的口令取规则"""
        if not secret or not hmac.compare_digest((authorization or "").encode(), expected.encode()):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        key = tokens.verify(x_container_token or "")
        owner = await owner_of(key[0], key[1]) if key is not None else None
        if key is None or owner is None or not is_member(owner, key[0]):
            return JSONResponse({"error": "unknown_container"}, status_code=404)
        workspace_id, session_id = key
        found = await credentials(workspace_id, owner, session_id)
        return {"allowInternet": allow_internet, "allow": list(allow),
                "secrets": [{"placeholder": item.placeholder, "value": item.value, "hosts": list(item.hosts)}
                            for item in found]}

    return router
