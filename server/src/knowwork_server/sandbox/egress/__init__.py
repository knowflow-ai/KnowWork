"""出网代理代填凭据：容器里只有占位符，代理只往凭据绑定的域名代填真值。

- 会话容器：HTTP(S)_PROXY 指向代理、带这个容器的口令（tokens.py）；部署的出网 CA 在容器启动后装进系统信任库，
  requests、Node 这些不用系统信任库的客户端另外用环境变量指过去（实测缺一个就有客户端报证书错误）；
- 代理：mitmproxy 加我们的插件（addon.py），按口令向业务服务的规则接口（rules_api.py）要这段会话的占位符、真值、域名。
"""

from dataclasses import dataclass

from .tokens import ContainerTokens

# 代理来要规则时带的服务口令：业务服务由主密钥派生，代理读 bootstrap 写进出网卷的文件（同一个派生）
EGRESS_SECRET_PURPOSE = "egress-proxy-secret"
# 容器口令（tokens.py）的签名密钥由主密钥按这个用途派生。api 与 worker 都建会话容器（worker 往里放附件），口令要能互认，
# 两边都用它；worker 漏了这把密钥、开着代理时起不来（12-07 集群上 worker 一直崩）
EGRESS_TOKEN_PURPOSE = "sandbox-egress-token"
EGRESS_SECRET_FILE = "proxy_secret"
CA_PATH = "/usr/local/share/ca-certificates/knowwork-egress.crt"
SYSTEM_BUNDLE = "/etc/ssl/certs/ca-certificates.crt"
# 容器起来以后、第一条命令之前装 CA（以 root 跑）：镜像没有 update-ca-certificates 时只留文件，Node 照样认（NODE_EXTRA_CA_CERTS）
INSTALL_CA = (f'[ -n "$KW_EGRESS_CA_PEM" ] || exit 0; mkdir -p "$(dirname {CA_PATH})" && '
              f'printf "%s\\n" "$KW_EGRESS_CA_PEM" > {CA_PATH}.tmp && mv {CA_PATH}.tmp {CA_PATH} && '
              "{ command -v update-ca-certificates >/dev/null 2>&1 && update-ca-certificates >/dev/null 2>&1 || true; }")


@dataclass(frozen=True)
class EgressEnv:
    """会话容器出网要的环境变量。proxy 是容器连代理的地址（主机:端口）。"""

    proxy: str
    ca_pem: str
    tokens: ContainerTokens

    def env(self, workspace_id: str, session_id: str) -> dict[str, str]:
        url = f"http://kw:{self.tokens.issue(workspace_id, session_id)}@{self.proxy}"
        local = "localhost,127.0.0.1,::1"
        return {"HTTP_PROXY": url, "HTTPS_PROXY": url, "http_proxy": url, "https_proxy": url,
                "NO_PROXY": local, "no_proxy": local,
                # requests 默认用自带的 certifi、Node 默认用自带的根证书：都指到装了出网 CA 的地方
                "REQUESTS_CA_BUNDLE": SYSTEM_BUNDLE, "SSL_CERT_FILE": SYSTEM_BUNDLE, "NODE_EXTRA_CA_CERTS": CA_PATH,
                # Node 的 fetch 默认不认代理环境变量（Node 24 起可用这个开关打开）
                "NODE_USE_ENV_PROXY": "1",
                "KW_EGRESS_CA_PEM": self.ca_pem}


__all__ = ["CA_PATH", "EGRESS_SECRET_FILE", "EGRESS_SECRET_PURPOSE", "EGRESS_TOKEN_PURPOSE", "INSTALL_CA", "SYSTEM_BUNDLE", "ContainerTokens", "EgressEnv"]
