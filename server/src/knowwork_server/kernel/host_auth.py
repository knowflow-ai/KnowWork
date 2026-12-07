"""宿主回调业务服务时的认证：带宿主令牌（业务服务调宿主用的同一个）。内部端口本来只给宿主和 worker 连，令牌是第二道。"""

import hmac
from collections.abc import Callable
from typing import Annotated

from fastapi import Header, HTTPException


def host_token_check(host_token: str) -> Callable[..., None]:
    """给路由用的依赖：Authorization 里的 Bearer 令牌要等于宿主令牌，否则 401。"""
    expected = host_token.encode("utf-8")

    def require_host(authorization: Annotated[str, Header()] = "") -> None:
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not hmac.compare_digest(token.encode("utf-8"), expected):
            raise HTTPException(status_code=401, detail="宿主令牌无效")

    return require_host
