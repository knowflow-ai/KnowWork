"""授权服务器能不能用 http：内网 IP 放行（从发现到刷新整条走通），公网、域名、链路本地地址照旧要 https。"""

import json

import httpx2
import pytest

from knowwork_server.tools.mcp.oauth import PRIVATE_NETWORKS, OAuthFailure, OAuthProtocol


def service(base: str, *, token_base: str | None = None, registered: list | None = None, **options) -> OAuthProtocol:
    """base 这个地址上的 MCP 服务，兼它自己的授权服务器（支持自动注册）。"""
    def handle(request: httpx2.Request) -> httpx2.Response:
        path = request.url.path
        if path == "/.well-known/oauth-protected-resource/mcp":
            return httpx2.Response(200, json={"resource": f"{base}/mcp", "authorization_servers": [base]})
        if path == "/.well-known/oauth-authorization-server":
            return httpx2.Response(200, json={
                "issuer": base, "authorization_endpoint": f"{base}/authorize",
                "token_endpoint": f"{token_base or base}/token", "registration_endpoint": f"{base}/register",
                "response_types_supported": ["code"]})
        if path == "/register":
            if registered is not None:
                registered.append(json.loads(request.content))
            return httpx2.Response(201, json={"client_id": "c1", "redirect_uris": ["http://10.0.0.9/cb"],
                                              "token_endpoint_auth_method": "none"})
        if path == "/token":
            return httpx2.Response(200, json={"access_token": "a1", "token_type": "Bearer", "refresh_token": "r1"})
        return httpx2.Response(401)
    return OAuthProtocol(transport=httpx2.MockTransport(handle), **options)


@pytest.mark.anyio
@pytest.mark.parametrize("base", ["http://10.0.0.8:30188", "http://[fd00::8]:8080",
                                  *(f"http://{network[8]}:8080" for network in PRIVATE_NETWORKS if network.version == 4)])
async def test_private_addresses_may_use_http_all_the_way(base):
    protocol = service(base)
    server = await protocol.discover(f"{base}/mcp")
    assert server is not None and server.cleartext, "登记时要提示明文传输"
    client = await protocol.register(server, "http://10.0.0.9/cb")
    tokens = await protocol.exchange(server, client, code="x", verifier="v", redirect_uri="http://10.0.0.9/cb")
    assert (tokens.access_token, tokens.refresh_token) == ("a1", "r1")
    assert (await protocol.refresh(server, client, "r1")).access_token == "a1"


@pytest.mark.anyio
@pytest.mark.parametrize("base", ["http://8.8.8.8", "http://172.32.0.1", "http://169.254.169.254",
                                  "http://mcp.corp.example", "http://10.evil.example"])
async def test_other_addresses_still_need_https(base):
    with pytest.raises(OAuthFailure, match="不是 https 地址.*只有内网 IP 能用 http"):
        await service(base).discover(f"{base}/mcp")


@pytest.mark.anyio
async def test_every_endpoint_is_checked_and_https_or_loopback_is_not_cleartext():
    with pytest.raises(OAuthFailure, match="对方的令牌地址不是 https"):
        await service("http://10.0.0.5", token_base="http://token.example").discover("http://10.0.0.5/mcp")
    for base in ("https://mcp.example.com", "http://127.0.0.1:9000", "http://localhost:9000"):
        server = await service(base).discover(f"{base}/mcp")
        assert server is not None and not server.cleartext


@pytest.mark.anyio
async def test_registers_under_the_platform_name_shown_on_their_consent_page():
    async def name() -> str:
        return "星河智能"

    registered: list[dict] = []
    protocol = service("http://10.0.0.8", registered=registered, client_name=name)
    await protocol.register(await protocol.discover("http://10.0.0.8/mcp"), "http://10.0.0.9/cb")
    assert registered[0]["client_name"] == "星河智能"
