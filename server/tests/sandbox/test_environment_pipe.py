"""官方执行环境的守护进程管道：先确认镜像支持、带占位符起守护进程、双向转发、持有容器、关掉后刷新活动标记；
内部接口的握手与部署不支持时的关闭码。"""

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from knowwork_server.sandbox import build_sandbox, environment_pipe
from knowwork_server.sandbox.containers import SandboxKey
from knowwork_server.sandbox.contract import SandboxError
from knowwork_server.sandbox.environment_pipe import (
    DAEMON,
    DAEMON_CHECK,
    TOUCH,
    EnvironmentUnavailable,
    InvalidDigest,
)
from knowwork_server.sandbox.internal_api import build_internal_router

from .fake_docker import Behavior, FakeDocker
from .helpers import SID, WS, settings
from .test_internal_api import FakeSandbox, FakeTokens
from .test_ssh_pipe import Peer

pytestmark = pytest.mark.anyio
PREFIX = "/internal/extensions/sandbox"
CA = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----"


def _module(tmp_path, fake: FakeDocker, **overrides):
    ca_file = tmp_path / "egress-ca.pem"
    ca_file.write_text(CA + "\n")
    module = build_sandbox(settings(egress_proxy="egress-proxy:8080", egress_ca_file=str(ca_file), **overrides),
                           factory=fake.factory, egress_key=b"k" * 32)
    assert module is not None
    return module


def _responder(check_exit: int = 0, *, check_hangs: bool = False):
    def respond(argv: list[str], _user: str) -> Behavior:
        return Behavior(exit_code=check_exit, hang=check_hangs) if argv[2:3] == [DAEMON_CHECK] else Behavior()
    return respond


async def test_daemon_runs_with_the_session_placeholders_and_forwards_bytes_while_holding_the_container(tmp_path):
    fake = FakeDocker(responder=_responder())
    module = _module(tmp_path, fake)
    busy: list[bool] = []

    async def check_busy() -> None:
        busy.append(module.containers.is_busy(SandboxKey.of(WS, SID)))

    try:
        peer = Peer(on_receive=check_busy)
        relay = asyncio.create_task(module.environment.relay(WS, SID, {"CRM_TOKEN": "kwph_x"}, peer))
        await peer.inbound.put(b"frame")
        await asyncio.wait_for(peer.got.wait(), 5)
        assert bytes(peer.received) == b"echo:frame"
        await peer.inbound.put(None)  # 宿主断开：关守护进程的 stdin，它退出，管道收尾
        await asyncio.wait_for(relay, 10)
        assert busy[0] is True, "管道开着期间持有容器，空闲清扫不会收走"
        assert not module.containers.is_busy(SandboxKey.of(WS, SID))
        daemon = next(r for r in fake.execs.values() if DAEMON in r.cmd)
        assert daemon.cmd == ["/usr/bin/env", "CRM_TOKEN=kwph_x", "node", DAEMON, "serve", "--stdio"]
        assert daemon.stdin is True and daemon.user == "root" and daemon.workdir == "/workspace"
        commands = [r.argv[2:3] for r in fake.execs.values() if r.argv[:2] == ["sh", "-c"]]
        assert [DAEMON_CHECK] in commands and commands[-1] == [TOUCH], "关掉后刷新活动标记，空闲清扫从这时算起"
    finally:
        await module.aclose()


async def test_the_host_digest_reaches_the_check_and_a_malformed_one_is_refused(tmp_path):
    fake = FakeDocker(responder=_responder())
    module = _module(tmp_path, fake)
    digest = "ab" * 32
    try:
        peer = Peer()
        relay = asyncio.create_task(module.environment.relay(WS, SID, {}, peer, digest=digest))
        await peer.inbound.put(None)
        await asyncio.wait_for(relay, 10)
        check = next(r for r in fake.execs.values() if r.argv[2:3] == [DAEMON_CHECK])
        assert check.argv[3:] == ["kw", digest], "宿主那份守护进程的摘要交给容器里比对"
        with pytest.raises(InvalidDigest):
            await module.environment.relay(WS, SID, {}, Peer(), digest="not-a-digest")
    finally:
        await module.aclose()


@pytest.mark.parametrize("exit_code,hangs", [(1, False), (0, True)], ids=["check-crashed", "check-timed-out"])
async def test_a_check_that_did_not_finish_is_transient_not_unsupported(tmp_path, monkeypatch, exit_code, hangs):
    """检查超时、Node 自己崩了：按一时的故障报（宿主先退回老路、过会儿再试），不当成部署不支持（那会让整个宿主停用执行环境）。"""
    monkeypatch.setattr(environment_pipe, "CHECK_TIMEOUT_SECONDS", 0.3)
    fake = FakeDocker(responder=_responder(exit_code, check_hangs=hangs))
    module = _module(tmp_path, fake)
    try:
        with pytest.raises(SandboxError) as raised:
            await module.environment.relay(WS, SID, {}, Peer())
        assert not isinstance(raised.value, EnvironmentUnavailable)
        assert not any(DAEMON in r.cmd for r in fake.execs.values())
    finally:
        await module.aclose()


async def test_old_images_are_reported_unavailable_without_starting_anything(tmp_path):
    fake = FakeDocker(responder=_responder(check_exit=3))
    module = _module(tmp_path, fake)
    try:
        with pytest.raises(EnvironmentUnavailable):
            await module.environment.relay(WS, SID, {}, Peer())
        assert not any(DAEMON in r.cmd for r in fake.execs.values())
    finally:
        await module.aclose()


async def test_pipes_do_not_need_the_egress_proxy(tmp_path, make):
    _, plain = make()
    assert plain.environment is not None, "没配出网代理也提供执行环境：要注入凭据的对话由宿主切回老路"
    off = _module(tmp_path, FakeDocker(), environment_enabled=False)
    try:
        assert off.environment is None
    finally:
        await off.aclose()


class FakeEnvironment:
    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.digests: list[str | None] = []

    async def relay(self, ws, sid, env, peer, still_allowed=None, *, digest=None):
        if digest == "bad":
            raise InvalidDigest("守护进程摘要格式不对")
        self.calls.append((ws, sid, dict(env), still_allowed()))
        self.digests.append(digest)
        while (data := await peer.receive()) is not None:
            await peer.send(b"echo:" + data)


def _client(environment, *, member: bool = True, skill_env=None) -> TestClient:
    app = FastAPI()
    app.include_router(build_internal_router(FakeSandbox(), FakeTokens(), lambda _u, _w: member,
                                             max_timeout_seconds=600, environment=environment, skill_env=skill_env))
    return TestClient(app)


def _close_code(client: TestClient, headers: dict[str, str]) -> int:
    with pytest.raises(WebSocketDisconnect) as closed, \
            client.websocket_connect(f"{PREFIX}/environment", headers=headers) as ws:
        ws.receive_bytes()
    return closed.value.code


def test_handshake_checks_the_token_membership_and_deployment():
    good = {"authorization": "Bearer good"}
    assert _close_code(_client(FakeEnvironment()), {}) == 4401
    assert _close_code(_client(FakeEnvironment(), member=False), good) == 4403
    assert _close_code(_client(None), good) == 4409, "不提供执行环境的部署：宿主据此只走老路"
    assert _close_code(_client(FakeEnvironment()), {**good, "x-knowwork-environment-digest": "bad"}) == 4400


def test_pipe_starts_the_daemon_with_only_the_placeholders():
    environment = FakeEnvironment()
    asked = []

    async def skill_env(ws, user, session, loaded):
        asked.append(tuple(loaded))
        return {"CRM_TOKEN": "kwph_x"}, ()

    with _client(environment, skill_env=skill_env).websocket_connect(
            f"{PREFIX}/environment", headers={"authorization": "Bearer good"}) as ws:
        ws.send_bytes(b"hello")
        assert ws.receive_bytes() == b"echo:hello"
    assert environment.calls == [("ws1", "s1", {"CRM_TOKEN": "kwph_x"}, True)]
    assert environment.digests == [None], "老宿主不带摘要：只查有没有守护进程"
    assert asked == [()], "不报加载过的技能：后备凭据不进守护进程"
