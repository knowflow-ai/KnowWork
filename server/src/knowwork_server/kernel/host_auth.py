"""只从内部回调的宿主令牌确定分区。主宿主沿用原有的键，其他宿主的前缀无法由合法的 DSH 键构造。"""

import hmac
from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import Header, HTTPException


def host_token_check(host_token: str, peers: dict[str, str] | None = None) -> Callable[..., Awaitable[str]]:
    expected = {name: token.encode() for name, token in {"primary": host_token, **(peers or {})}.items()}

    # 只做内存比较，异步依赖避免心跳排在同步依赖的线程池队列里。
    async def require_host(authorization: Annotated[str, Header()] = "") -> str:
        scheme, _, token = authorization.partition(" ")
        matches = [name for name, secret in expected.items() if hmac.compare_digest(token.encode(), secret)]
        if scheme.lower() != "bearer" or len(matches) != 1:
            raise HTTPException(status_code=401, detail="宿主令牌无效")
        return matches[0]

    return require_host


def storage_prefix(partition: str) -> str:
    return "" if partition == "primary" else f"@{partition}:"
