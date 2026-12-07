"""出网代理的 mitmproxy 插件。

- 认调用方：会话容器的 HTTP(S)_PROXY 里带着容器口令（Proxy-Authorization 的密码段），按口令向业务服务的规则接口要
  这段会话的规则，缓存一小会儿；认不出（伪造、对话没了）回 407；
- 判域名按 CONNECT 的目标（明文 HTTP 按请求的目标），不信 TLS 握手里的 SNI 和 Host 头，挡住域前置；
- 有凭据规则的域名才解开 TLS（代理用部署的出网 CA 现签证书）；没有规则的允许上网时原样直通（客户端看到对端自己的证书，
  钉证书的也不受影响），不许时拒（403）；
- 请求头、查询参数、路径、Basic 认证里的占位符换成真值（不改请求体，照 NVIDIA OpenShell、阿里云）；占位符出现在别的
  域名的、看得到内容的请求里拒（403）；对端回显的真值换回占位符；
- 挡内网：连对端之前自己解析、按真实 IP 判，回环、链路本地（含云厂商元数据）、私网等地址拒，除非是凭据绑定的域名或在
  放行名单里；判过的地址钉住再连，防 DNS 重绑定。

由 `python -m knowwork_server.sandbox.egress` 起（同一个业务服务镜像换启动命令）。配置（环境变量）：
KNOWWORK_EGRESS_RULES_URL（业务服务内部端口上的规则接口）、KNOWWORK_SANDBOX_EGRESS_SECRET（来要规则时带的服务口令）。
"""

import asyncio
import base64
import binascii
import ipaddress
import logging
import os
import socket
import time
from dataclasses import dataclass, field
from pathlib import Path

import httpx
from mitmproxy import connection, http, tls
from mitmproxy.proxy import server_hooks

log = logging.getLogger("knowwork.egress")
REALM = "knowwork-egress"
RULES_TTL_SECONDS = 30.0
UNKNOWN_TTL_SECONDS = 5.0


@dataclass(frozen=True)
class Secret:
    placeholder: str
    value: str
    hosts: tuple[str, ...]


@dataclass(frozen=True)
class Rules:
    allow_internet: bool
    secrets: tuple[Secret, ...]
    allow_hosts: tuple[str, ...] = ()
    allow_networks: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...] = ()

    def binds(self, host: str) -> bool:
        return any(host_matches(host, pattern) for secret in self.secrets for pattern in secret.hosts)

    def allowed_host(self, host: str) -> bool:
        return self.binds(host) or any(host_matches(host, pattern) for pattern in self.allow_hosts)

    def allowed_ip(self, address: str) -> bool:
        ip = ipaddress.ip_address(address)
        return any(ip in network for network in self.allow_networks)

    @classmethod
    def parse(cls, data: dict) -> "Rules":
        hosts, networks = [], []
        for item in data.get("allow", ()):
            try:
                networks.append(ipaddress.ip_network(item, strict=False))
            except ValueError:
                hosts.append(str(item).lower())
        return cls(allow_internet=bool(data.get("allowInternet")),
                   secrets=tuple(Secret(s["placeholder"], s["value"], tuple(h.lower() for h in s["hosts"]))
                                 for s in data.get("secrets", ())),
                   allow_hosts=tuple(hosts), allow_networks=tuple(networks))


def host_matches(host: str, pattern: str) -> bool:
    host = host.lower().rstrip(".")
    return host == pattern or (pattern.startswith("*.") and host.endswith(pattern[1:]))


def basic_credentials(value: str) -> str | None:
    """Authorization: Basic 里的「用户名:密码」（curl -u、requests 的 auth=(…) 都这样发）；不是 Basic 时为 None。"""
    scheme, _, encoded = value.partition(" ")
    if scheme.lower() != "basic" or not encoded:
        return None
    try:
        return base64.b64decode(encoded, validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError):
        return None


def token_of(headers: http.Headers) -> str | None:
    _, _, password = (basic_credentials(headers.get("proxy-authorization", "")) or "").partition(":")
    return password or None


def private(address: str) -> bool:
    """会话容器不该碰到的地址：回环、链路本地（云厂商元数据 169.254.169.254）、私网、保留、组播、未指定。"""
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return not ip.is_global or ip.is_multicast


def deny(flow: http.HTTPFlow, status: int, text: str) -> None:
    headers = {"content-type": "text/plain; charset=utf-8"}
    if status == 407:
        headers["proxy-authenticate"] = f'Basic realm="{REALM}"'
    flow.response = http.Response.make(status, text.encode("utf-8"), headers)


@dataclass
class RulesSource:
    """按口令向业务服务要规则，缓存一小会儿；同一口令同时来的请求只问一次。"""

    url: str
    secret: str
    client: httpx.AsyncClient = field(default_factory=lambda: httpx.AsyncClient(timeout=10.0, trust_env=False))
    _cache: dict[str, tuple[float, Rules | None]] = field(default_factory=dict)
    _pending: dict[str, asyncio.Future] = field(default_factory=dict)

    async def get(self, token: str | None) -> Rules | None:
        if not token:
            return None
        now = time.monotonic()
        cached = self._cache.get(token)
        if cached is not None and cached[0] > now:
            return cached[1]
        if token in self._pending:
            return await asyncio.shield(self._pending[token])
        future = asyncio.get_running_loop().create_future()
        self._pending[token] = future
        try:
            rules = await self._fetch(token)
            ttl = RULES_TTL_SECONDS if rules is not None else UNKNOWN_TTL_SECONDS
            self._cache[token] = (time.monotonic() + ttl, rules)
            future.set_result(rules)
            return rules
        except BaseException as error:
            future.set_exception(error)
            future.exception()  # 等着它的请求自己处理，这里不再报「没人取的异常」
            raise
        finally:
            self._pending.pop(token, None)

    async def _fetch(self, token: str) -> Rules | None:
        response = await self.client.get(self.url, headers={"authorization": f"Bearer {self.secret}",
                                                            "x-container-token": token})
        if response.status_code == 404:
            return None
        response.raise_for_status()
        return Rules.parse(response.json())


class CredentialProxy:
    def __init__(self, source: RulesSource) -> None:
        self.source = source
        # 隧道里的请求不再带 Proxy-Authorization：按客户端连接记下 CONNECT 时认出的规则
        self.tunnels: dict[str, Rules] = {}
        # 明文 HTTP 代理请求每个都自己带口令、自己判；认出来的记一下，给随后的 server_connect 判对端地址用
        self.plain: dict[str, Rules] = {}

    async def _rules(self, flow: http.HTTPFlow) -> Rules | None:
        try:
            return await self.source.get(token_of(flow.request.headers))
        except (httpx.HTTPError, ValueError, KeyError):
            log.warning("要不到出网规则（业务服务的规则接口）", exc_info=True)
            deny(flow, 503, "出网代理暂时要不到规则，请稍后重试")
            return None

    # ---- 认人与放行 ----

    async def http_connect(self, flow: http.HTTPFlow) -> None:
        rules = await self._rules(flow)
        if flow.response is not None:
            return
        if rules is None:
            deny(flow, 407, "缺少或认不出代理口令")
            return
        host = flow.request.host
        if not rules.allowed_host(host) and not rules.allow_internet:
            deny(flow, 403, f"不许访问 {host}：没有凭据规则，这个会话也不许上网")
            return
        self.tunnels[flow.client_conn.id] = rules

    def tls_clienthello(self, data: tls.ClientHelloData) -> None:
        rules = self.tunnels.get(data.context.client.id)
        # 按 CONNECT 的目标判（data.context.server.address），不信 SNI：没有凭据规则的域名不解 TLS，原样直通
        host = (data.context.server.address or ("",))[0]
        if rules is None or not rules.binds(host):
            data.ignore_connection = True

    async def server_connect(self, data: server_hooks.ServerConnectionHookData) -> None:
        rules = self.tunnels.get(data.client.id) or self.plain.get(data.client.id)
        if rules is None or data.server.address is None:
            return  # 没认出人的连不到这一步（http_connect、request 已经回了 407）
        host, port = data.server.address
        if rules.allowed_host(host):
            return  # 凭据绑定的、放行名单里的内网系统照常连
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as error:
            data.server.error = f"解析不了 {host}：{error}"
            return
        addresses = [info[4][0] for info in infos]
        blocked = [a for a in addresses if private(a) and not rules.allowed_ip(a)]
        if blocked or not addresses:
            data.server.error = f"不许访问内网地址 {host}（{', '.join(blocked)}）"
            log.warning("拦下到内网地址的连接：%s → %s", host, blocked)
            return
        data.server.address = (addresses[0], port)  # 判过的地址钉住再连，防两次解析之间被换成内网地址

    def client_disconnected(self, client: connection.Client) -> None:
        self.tunnels.pop(client.id, None)
        self.plain.pop(client.id, None)

    # ---- 代填与回显遮挡 ----

    async def request(self, flow: http.HTTPFlow) -> None:
        rules = self.tunnels.get(flow.client_conn.id)
        if rules is None:  # 明文 HTTP 代理请求：每个请求自己带口令，自己判
            rules = await self._rules(flow)
            if flow.response is not None:
                return
            if rules is None:
                deny(flow, 407, "缺少或认不出代理口令")
                return
            host = flow.request.host
            if not rules.allowed_host(host) and not rules.allow_internet:
                deny(flow, 403, f"不许访问 {host}：没有凭据规则，这个会话也不许上网")
                return
            self.plain[flow.client_conn.id] = rules
        flow.request.headers.pop("proxy-authorization", None)
        flow.metadata["kw_rules"] = rules
        self.fill(flow, rules)

    def fill(self, flow: http.HTTPFlow, rules: Rules) -> None:
        host = flow.request.host
        for secret in rules.secrets:
            where = self.places(flow, secret.placeholder)
            if not where:
                continue
            if not any(host_matches(host, pattern) for pattern in secret.hosts):
                deny(flow, 403, f"凭据不能发往 {host}（只能发往 {', '.join(secret.hosts)}）")
                log.warning("拦下占位符发往 %s（%s）", host, "、".join(where))
                return
            for name, value in list(flow.request.headers.items(multi=True)):
                if secret.placeholder in value:
                    flow.request.headers[name] = value.replace(secret.placeholder, secret.value)
                elif (decoded := basic_credentials(value)) is not None and secret.placeholder in decoded:
                    filled = decoded.replace(secret.placeholder, secret.value).encode("utf-8")
                    flow.request.headers[name] = "Basic " + base64.b64encode(filled).decode("ascii")
            if secret.placeholder in flow.request.path:
                flow.request.path = flow.request.path.replace(secret.placeholder, secret.value)

    @staticmethod
    def places(flow: http.HTTPFlow, placeholder: str) -> list[str]:
        where = [f"头 {name}" for name, value in flow.request.headers.items(multi=True)
                 if placeholder in value or placeholder in (basic_credentials(value) or "")]
        if placeholder in flow.request.path:
            where.append("路径或查询参数")
        return where

    def response(self, flow: http.HTTPFlow) -> None:
        rules = flow.metadata.get("kw_rules")
        if rules is None or flow.response is None:
            return
        kind = flow.response.headers.get("content-type", "")
        textual = kind.startswith("text/") or "json" in kind or "xml" in kind
        for secret in rules.secrets:
            for name, value in list(flow.response.headers.items(multi=True)):
                if secret.value in value:
                    flow.response.headers[name] = value.replace(secret.value, secret.placeholder)
            raw = flow.response.raw_content
            if textual and raw is not None and flow.response.content and secret.value.encode() in flow.response.content:
                flow.response.content = flow.response.content.replace(secret.value.encode(), secret.placeholder.encode())


def from_environment() -> CredentialProxy:
    """服务口令：KNOWWORK_SANDBOX_EGRESS_SECRET，或 bootstrap 写进出网卷的文件（KNOWWORK_EGRESS_SECRET_FILE）。"""
    secret = os.environ.get("KNOWWORK_SANDBOX_EGRESS_SECRET") or \
        Path(os.environ["KNOWWORK_EGRESS_SECRET_FILE"]).read_text(encoding="ascii").strip()
    return CredentialProxy(RulesSource(url=os.environ["KNOWWORK_EGRESS_RULES_URL"], secret=secret))


addons = [from_environment()] if "KNOWWORK_EGRESS_RULES_URL" in os.environ else []
