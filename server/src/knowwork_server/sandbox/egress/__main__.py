"""出网代理的启动入口（compose 的 egress-proxy、K8s 的 Deployment 用同一个业务服务镜像跑它）。

- `python -m knowwork_server.sandbox.egress init-ca <目录>`：在目录里生成部署的出网 CA（已有就不动），格式照 mitmproxy：
  `mitmproxy-ca.pem` 是私钥加证书（只给代理），`mitmproxy-ca-cert.pem` 是证书（交给业务服务，再交给会话容器装进信任库）。
  K8s 有多个代理副本，必须共用一张 CA，所以由安装脚本先生成好放进 Secret；
- `python -m knowwork_server.sandbox.egress run`：起代理（CA 不在就先生成，单机部署第一次起来自己就有）。配置见 addon.py，
  另有 KNOWWORK_EGRESS_CONFDIR（CA 所在目录）、KNOWWORK_EGRESS_PORT（默认 8080）、
  KNOWWORK_EGRESS_UPSTREAM_CA（可选：客户内网 HTTPS 服务用私有 CA 签的证书时，代理认它）、
  KNOWWORK_EGRESS_CA_SOURCE（可选：CA 放在只读的地方，例如 K8s 的 Secret，里面的 mitmproxy-ca.pem 与 ca.crt 先拷进
  CA 所在目录再起；mitmproxy 起来时还要往这个目录里写别的文件，所以它要可写）。
"""

import datetime
import os
import sys
from pathlib import Path

KEY_AND_CERT = "mitmproxy-ca.pem"
CERT = "mitmproxy-ca-cert.pem"
VALID_DAYS = 3650


def init_ca(directory: Path) -> Path:
    """生成出网 CA；已有就原样返回证书路径（换 CA 要会话容器全部重建，不随手换）。"""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    directory.mkdir(parents=True, exist_ok=True)
    cert_path = directory / CERT
    if (directory / KEY_AND_CERT).exists() and cert_path.exists():
        return cert_path
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)  # 同 mitmproxy 自己生成的 CA
    name = x509.Name([x509.NameAttribute(NameOID.ORGANIZATION_NAME, "KnowWork"),
                      x509.NameAttribute(NameOID.COMMON_NAME, "KnowWork sandbox egress CA")])
    now = datetime.datetime.now(datetime.UTC)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1)).not_valid_after(now + datetime.timedelta(days=VALID_DAYS))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(x509.KeyUsage(digital_signature=True, key_cert_sign=True, crl_sign=True,
                                         content_commitment=False, key_encipherment=False, data_encipherment=False,
                                         key_agreement=False, encipher_only=False, decipher_only=False), critical=True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
            .sign(key, hashes.SHA256()))
    cert_pem = cert.public_bytes(serialization.Encoding.PEM)
    key_pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption())
    secret = directory / KEY_AND_CERT
    secret.write_bytes(key_pem + cert_pem)
    secret.chmod(0o600)
    cert_path.write_bytes(cert_pem)
    return cert_path


def copy_ca(source: Path, confdir: Path) -> None:
    """把只读处的 CA（私钥加证书、证书）拷进可写的 CA 目录，文件名照 mitmproxy 的。"""
    confdir.mkdir(parents=True, exist_ok=True)
    secret = confdir / KEY_AND_CERT
    secret.write_bytes((source / KEY_AND_CERT).read_bytes())
    secret.chmod(0o600)
    (confdir / CERT).write_bytes((source / "ca.crt").read_bytes())


def run() -> None:
    from mitmproxy.tools.main import mitmdump

    confdir = Path(os.environ.get("KNOWWORK_EGRESS_CONFDIR", "/var/lib/knowwork-egress"))
    if source := os.environ.get("KNOWWORK_EGRESS_CA_SOURCE"):
        copy_ca(Path(source), confdir)
    init_ca(confdir)
    args = ["--listen-port", os.environ.get("KNOWWORK_EGRESS_PORT", "8080"),
            "-s", str(Path(__file__).with_name("addon.py")),
            "--set", f"confdir={confdir}",
            "--set", "flow_detail=0", "--set", "termlog_verbosity=info",
            # 大的响应边收边转，不整个攒在内存里（这类响应不再做回显遮挡）
            "--set", "stream_large_bodies=5m"]
    if upstream := os.environ.get("KNOWWORK_EGRESS_UPSTREAM_CA"):
        args += ["--set", f"ssl_verify_upstream_trusted_ca={upstream}"]
    mitmdump(args)


def main(argv: list[str]) -> None:
    if argv[:1] == ["init-ca"] and len(argv) == 2:
        print(init_ca(Path(argv[1])))
    elif argv[:1] == ["run"] or not argv:
        run()
    else:
        sys.exit("用法：python -m knowwork_server.sandbox.egress [run | init-ca <目录>]")


if __name__ == "__main__":
    main(sys.argv[1:])
