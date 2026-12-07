"""会话容器的出网口令：容器的 HTTP(S)_PROXY 里带着它，出网代理拿它来问「这个容器能用哪些凭据」。

口令 = 空间与会话（base64url）+ 签名，签名密钥由部署主密钥派生，不存表、多副本一致。它只代表这一个容器：拿到了也只能让
代理替这段会话办事，而这段会话的凭据在容器里只是占位符，只有代理往绑定的域名才换成真值。
"""

import base64
import binascii
import hashlib
import hmac

_MAC_BYTES = 18


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


class ContainerTokens:
    def __init__(self, key: bytes) -> None:
        if len(key) < 32:
            raise ValueError("签名密钥至少 32 字节")
        self._key = key

    def issue(self, workspace_id: str, session_id: str) -> str:
        payload = _b64(f"{workspace_id}\n{session_id}".encode())
        return f"{payload}.{self._mac(payload)}"

    def verify(self, token: str) -> tuple[str, str] | None:
        """认出来返回（空间, 会话），否则 None。"""
        payload, sep, mac = token.partition(".")
        if not sep or not hmac.compare_digest(mac, self._mac(payload)):
            return None
        try:
            workspace_id, newline, session_id = _unb64(payload).decode("utf-8").partition("\n")
        except (binascii.Error, UnicodeDecodeError, ValueError):
            return None
        return (workspace_id, session_id) if newline and workspace_id and session_id else None

    def _mac(self, payload: str) -> str:
        return _b64(hmac.new(self._key, payload.encode("ascii"), hashlib.sha256).digest()[:_MAC_BYTES])
