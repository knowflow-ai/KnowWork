"""出网代理插件（sandbox/egress/addon.py）：认口令、按域名解不解 TLS、代填、拒发往别处、挡内网、遮回显、规则缓存。
这里只测插件本身；真起代理、真起会话容器的验证在私有仓库的实验目录里。"""

import base64
from types import SimpleNamespace

import httpx
import pytest
from mitmproxy import connection, http
from mitmproxy.proxy import server_hooks
from mitmproxy.test import tflow, tutils

from knowwork_server.sandbox.egress.addon import CredentialProxy, Rules, RulesSource, Secret, host_matches, private

pytestmark = pytest.mark.anyio
PH, VALUE = "kwph_aaaaaaaaaaaaaaaaaaaaaaaa", "sk-live-123456"
RULES = Rules(allow_internet=True, secrets=(Secret(PH, VALUE, ("api.example.com", "*.corp.example.com")),),
              allow_hosts=("erp.intra",))


class FixedSource:
    def __init__(self, rules: dict[str, Rules]) -> None:
        self.rules = rules

    async def get(self, token):
        return self.rules.get(token or "")


def proxy_auth(token: str) -> str:
    return "Basic " + base64.b64encode(f"kw:{token}".encode()).decode()


def flow(host: str, *, path: str = "/", headers: dict[str, str] | None = None, scheme: bytes = b"https",
         port: int = 443) -> http.HTTPFlow:
    request = tutils.treq(host=host, port=port, scheme=scheme, path=path.encode(),
                          headers=http.Headers(**{k.replace("-", "_"): v for k, v in (headers or {}).items()}))
    return tflow.tflow(req=request)


async def tunnel(addon: CredentialProxy, host: str, token: str = "good") -> http.HTTPFlow:
    connect = flow(host, headers={"proxy-authorization": proxy_auth(token)})
    await addon.http_connect(connect)
    return connect


async def test_tunnels_need_a_known_token_and_respect_the_internet_switch():
    offline = Rules(allow_internet=False, secrets=RULES.secrets)
    addon = CredentialProxy(FixedSource({"good": RULES, "offline": offline}))
    assert (await tunnel(addon, "api.example.com", token="forged")).response.status_code == 407
    no_token = flow("api.example.com")
    await addon.http_connect(no_token)
    assert no_token.response.status_code == 407
    assert (await tunnel(addon, "example.org")).response is None, "允许上网：没有规则的域名也能过（原样直通）"
    assert (await tunnel(addon, "example.org", token="offline")).response.status_code == 403
    assert (await tunnel(addon, "api.example.com", token="offline")).response is None, "不许上网也能到凭据绑定的域名"


async def test_only_bound_hosts_are_intercepted_judged_by_the_connect_target():
    addon = CredentialProxy(FixedSource({"good": RULES}))
    for target, sni, intercepted in (("api.example.com", "api.example.com", True),
                                     ("example.org", "example.org", False),
                                     ("example.org", "api.example.com", False)):  # 域前置：SNI 冒充绑定域名
        connect = await tunnel(addon, target)
        data = SimpleNamespace(context=SimpleNamespace(client=connect.client_conn,
                                                       server=SimpleNamespace(address=(target, 443))),
                               client_hello=SimpleNamespace(sni=sni), ignore_connection=False)
        addon.tls_clienthello(data)
        assert data.ignore_connection is (not intercepted), (target, sni)


async def test_placeholders_are_filled_only_for_bound_hosts():
    addon = CredentialProxy(FixedSource({"good": RULES}))
    connect = await tunnel(addon, "api.example.com")
    basic = base64.b64encode(f"kw:{PH}".encode()).decode()
    inside = flow("api.example.com", path=f"/v1?key={PH}",
                  headers={"authorization": f"Bearer {PH}", "x-other": f"Basic {basic}"})
    inside.client_conn = connect.client_conn
    await addon.request(inside)
    assert inside.response is None
    assert inside.request.headers["authorization"] == f"Bearer {VALUE}"
    assert inside.request.path == f"/v1?key={VALUE}"
    assert base64.b64decode(inside.request.headers["x-other"][6:]).decode() == f"kw:{VALUE}"
    wildcard = flow("hr.corp.example.com", headers={"authorization": f"Bearer {PH}"})
    wildcard.client_conn = (await tunnel(addon, "hr.corp.example.com")).client_conn
    await addon.request(wildcard)
    assert wildcard.request.headers["authorization"] == f"Bearer {VALUE}"
    # 明文 HTTP：每个请求自己带口令；带着占位符发往别的域名，拒
    leak = flow("evil.example.net", scheme=b"http", port=80,
                headers={"proxy-authorization": proxy_auth("good"), "authorization": f"Bearer {PH}"})
    await addon.request(leak)
    assert leak.response.status_code == 403 and VALUE not in leak.request.headers["authorization"]
    plain = flow("api.example.com", scheme=b"http", port=80,
                 headers={"proxy-authorization": proxy_auth("good"), "x-api-key": PH})
    await addon.request(plain)
    assert plain.request.headers["x-api-key"] == VALUE and "proxy-authorization" not in plain.request.headers
    body = flow("api.example.com", scheme=b"http", port=80, headers={"proxy-authorization": proxy_auth("good")})
    body.request.content = PH.encode()
    await addon.request(body)
    assert body.request.content == PH.encode(), "请求体不代填（这类凭据走后备）"


async def test_echoed_values_go_back_to_placeholders():
    addon = CredentialProxy(FixedSource({"good": RULES}))
    echo = flow("api.example.com", scheme=b"http", port=80, headers={"proxy-authorization": proxy_auth("good")})
    await addon.request(echo)
    echo.response = http.Response.make(200, f'{{"token": "{VALUE}"}}'.encode(),
                                       {"content-type": "application/json", "x-echo": VALUE})
    addon.response(echo)
    assert VALUE not in echo.response.text and PH in echo.response.text
    assert echo.response.headers["x-echo"] == PH


async def test_private_addresses_are_refused_unless_bound_or_allowed():
    addon = CredentialProxy(FixedSource({"good": RULES}))

    async def connect_to(host: str, port: int = 80) -> connection.Server:
        tunneled = await tunnel(addon, host)
        server = connection.Server(address=(host, port))
        await addon.server_connect(server_hooks.ServerConnectionHookData(server=server, client=tunneled.client_conn))
        return server

    assert (await connect_to("localhost")).error is not None
    assert (await connect_to("127.0.0.1")).error is not None
    assert (await connect_to("169.254.169.254")).error is not None, "云厂商元数据"
    assert (await connect_to("10.0.0.3")).error is not None
    assert (await connect_to("erp.intra")).error is None, "放行名单里的内网系统照常连"
    allowed = Rules(allow_internet=True, secrets=(), allow_networks=(Rules.parse({"allow": ["10.0.0.0/8"]}).allow_networks))
    addon.source = FixedSource({"good": allowed})
    assert (await connect_to("10.0.0.3")).error is None, "放行网段"
    public = await connect_to("1.1.1.1", 443)
    assert public.error is None and public.address == ("1.1.1.1", 443)
    assert private("::ffff:127.0.0.1") and not private("8.8.8.8") and host_matches("A.corp.example.com.", "*.corp.example.com")


async def test_rules_are_asked_once_and_cached():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.headers["authorization"], request.headers["x-container-token"]))
        if request.headers["x-container-token"] == "gone":
            return httpx.Response(404, json={"error": "unknown_container"})
        return httpx.Response(200, json={"allowInternet": False, "allow": ["erp.intra", "10.0.0.0/8"],
                                         "secrets": [{"placeholder": PH, "value": VALUE, "hosts": ["API.example.com"]}]})

    source = RulesSource(url="http://api:8001/internal/egress/v1/rules", secret="proxy-secret",
                         client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    first = await source.get("tok")
    assert await source.get("tok") is first and len(calls) == 1, "缓存里有就不再问"
    assert first.allow_internet is False and first.binds("api.example.com") and first.allowed_host("erp.intra")
    assert first.allowed_ip("10.0.0.9") and not first.allowed_ip("172.30.240.9")
    assert await source.get("gone") is None and await source.get("gone") is None and len(calls) == 2
    assert calls[0] == ("Bearer proxy-secret", "tok")
    assert await source.get(None) is None
    await source.client.aclose()
