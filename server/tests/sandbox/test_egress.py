"""出网代理代填凭据的业务服务一侧：容器口令、会话容器的环境变量与 CA、代理来要规则的接口。代理插件本身见 test_egress_addon。"""

from dataclasses import dataclass

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.sandbox import build_sandbox
from knowwork_server.sandbox.containers import SandboxKey
from knowwork_server.sandbox.egress import CA_PATH, INSTALL_CA, ContainerTokens
from knowwork_server.sandbox.egress.rules_api import RULES_PATH, build_egress_router

from .fake_docker import FakeDocker
from .helpers import SID, WS, settings

pytestmark = pytest.mark.anyio
KEY = b"k" * 32
CA = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----"


def test_container_tokens_only_name_the_container_they_were_issued_for():
    tokens = ContainerTokens(KEY)
    token = tokens.issue(WS, SID)
    assert tokens.verify(token) == (WS, SID)
    assert all(ch.isalnum() or ch in "-_." for ch in token), "要能原样放进代理地址的用户名密码段"
    payload, _, mac = token.partition(".")
    forged = ContainerTokens(b"x" * 32).issue("ws2", SID).partition(".")[0]
    assert tokens.verify(f"{forged}.{mac}") is None, "换了空间签名对不上"
    assert ContainerTokens(b"x" * 32).verify(token) is None, "别的部署的密钥验不过"
    for bad in ("", "abc", "abc.", f"{payload}.", f"{payload}.{mac}x", "!!!.???"):
        assert tokens.verify(bad) is None


async def test_containers_get_the_proxy_and_the_ca_before_any_command(tmp_path):
    ca_file = tmp_path / "egress-ca.pem"
    ca_file.write_text(CA + "\n")
    fake = FakeDocker()
    module = build_sandbox(settings(egress_proxy="egress-proxy:8080", egress_ca_file=str(ca_file),
                                    egress_secret="s" * 32), factory=fake.factory, egress_key=KEY)
    try:
        await module.sandbox.exec(WS, SID, ["true"], timeout_seconds=5, max_output_bytes=100)
        container = fake.containers[SandboxKey.of(WS, SID).name]
        env = dict(item.split("=", 1) for item in container["Options"]["environment"])
        token = ContainerTokens(KEY).issue(WS, SID)
        assert env["HTTPS_PROXY"] == env["http_proxy"] == f"http://kw:{token}@egress-proxy:8080"
        assert env["NODE_USE_ENV_PROXY"] == "1" and env["NODE_EXTRA_CA_CERTS"] == CA_PATH
        assert env["REQUESTS_CA_BUNDLE"] == env["SSL_CERT_FILE"] == "/etc/ssl/certs/ca-certificates.crt"
        assert env["KW_EGRESS_CA_PEM"] == CA
        options = container["Options"]
        assert options["network"] == "knowwork_sandbox-egress" and "network_mode" not in options, "建在只通代理的内部网络上"
        assert container["Networks"] == ["bridge"], "直连默认开：再接上默认网络"
        commands = [record.argv for record in fake.execs.values()]
        assert commands[0] == ["/bin/sh", "-c", INSTALL_CA] and commands[1] == ["true"], "先装 CA，再交出去跑命令"
        assert next(iter(fake.execs.values())).user == "0"
    finally:
        await module.aclose()


async def test_no_proxy_configured_keeps_containers_as_before(make):
    fake, module = make()
    await module.sandbox.exec(WS, SID, ["true"], timeout_seconds=5, max_output_bytes=100)
    env = dict(item.split("=", 1) for item in fake.containers[SandboxKey.of(WS, SID).name]["Options"]["environment"])
    assert "HTTPS_PROXY" not in env and "KW_EGRESS_CA_PEM" not in env
    assert [record.argv for record in fake.execs.values()] == [["true"]]


async def test_direct_egress_off_leaves_only_the_proxy(tmp_path):
    ca_file = tmp_path / "egress-ca.pem"
    ca_file.write_text(CA + "\n")
    fake = FakeDocker()
    module = build_sandbox(settings(egress_proxy="egress-proxy:8080", egress_ca_file=str(ca_file), egress_secret="s" * 32,
                                    direct_egress=False), factory=fake.factory, egress_key=KEY)
    try:
        await module.sandbox.exec(WS, SID, ["true"], timeout_seconds=5, max_output_bytes=100)
        container = fake.containers[SandboxKey.of(WS, SID).name]
        assert container["Options"]["network"] == "knowwork_sandbox-egress" and "Networks" not in container
        assert "connect" not in fake.calls
    finally:
        await module.aclose()


def test_proxy_needs_a_certificate_without_its_private_key(tmp_path):
    with pytest.raises(ValueError):
        settings(egress_proxy="egress-proxy:8080")
    bad = tmp_path / "bundle.pem"
    bad.write_text(CA + "\nPRIVATE KEY material\n")  # 被测代码只认有没有 PRIVATE KEY 字样（证书按 ASCII 读，别写中文）
    with pytest.raises(ValueError, match="私钥"):
        build_sandbox(settings(egress_proxy="egress-proxy:8080", egress_ca_file=str(bad), egress_secret="s" * 32),
                      factory=FakeDocker().factory, egress_key=KEY)


@dataclass(frozen=True)
class Secret:
    placeholder: str
    value: str
    hosts: tuple[str, ...]


async def test_rules_only_for_the_proxy_and_a_live_container():
    tokens = ContainerTokens(KEY)
    owners = {SID: "carol", "gone-member": "dave"}
    asked = []

    async def owner_of(workspace_id, session_id):
        return owners.get(session_id) if workspace_id == WS else None

    async def credentials(workspace_id, user_id, session_id):
        asked.append((workspace_id, user_id, session_id))
        return [Secret("kwph_1", "sk-live-1", ("api.example.com",))]

    app = FastAPI()
    app.include_router(build_egress_router(tokens, "proxy-secret", owner_of, lambda user, _ws: user == "carol",
                                           credentials, allow_internet=True, allow=("10.0.0.0/8",)))
    proxy = {"authorization": "Bearer proxy-secret"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://internal") as client:
        ok = await client.get(RULES_PATH, headers={**proxy, "x-container-token": tokens.issue(WS, SID)})
        no_secret = await client.get(RULES_PATH, headers={"x-container-token": tokens.issue(WS, SID)})
        wrong_secret = await client.get(RULES_PATH, headers={"authorization": "Bearer nope",
                                                             "x-container-token": tokens.issue(WS, SID)})
        forged = await client.get(RULES_PATH, headers={**proxy, "x-container-token": "abc.def"})
        gone = await client.get(RULES_PATH, headers={**proxy, "x-container-token": tokens.issue(WS, "deleted")})
        left = await client.get(RULES_PATH, headers={**proxy, "x-container-token": tokens.issue(WS, "gone-member")})
    assert ok.status_code == 200 and ok.json() == {
        "allowInternet": True, "allow": ["10.0.0.0/8"],
        "secrets": [{"placeholder": "kwph_1", "value": "sk-live-1", "hosts": ["api.example.com"]}]}
    assert asked == [(WS, "carol", SID)], "按这段对话的主人取凭据"
    assert no_secret.status_code == wrong_secret.status_code == 401
    assert forged.status_code == gone.status_code == left.status_code == 404, "对话没了、主人不在空间里都当口令无效"


async def test_conversation_owner_is_read_in_the_token_workspace(app_db):
    """规则接口按口令里的空间查对话主人：用应用账号（不绕过行级安全）连库，不设空间读不到，别的空间也读不到。"""
    from knowwork_server.app import conversation_owner
    from knowwork_server.conversations.models import Conversation
    from knowwork_server.db.base import in_workspace, make_engine, make_workspace_sessionmaker
    from knowwork_server.db.migrate import MAIN_LINE, upgrade_to_head

    await upgrade_to_head(app_db.owner_url, app_role=app_db.role, branches=MAIN_LINE)
    engine = make_engine(app_db.app_url)
    try:
        scoped = make_workspace_sessionmaker(engine)
        with in_workspace(WS):
            async with scoped() as session, session.begin():
                session.add(Conversation(id=SID, workspace_id=WS, user_id="carol"))
        owner_in = conversation_owner(scoped)
        assert await owner_in(WS, SID) == "carol"
        assert await owner_in("ws-other", SID) is None, "别的空间的口令查不到这段对话"
        assert await owner_in(WS, "no-such-conversation") is None
    finally:
        await engine.dispose()
