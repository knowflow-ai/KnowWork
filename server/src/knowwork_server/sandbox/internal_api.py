"""宿主回调的沙箱内部路由，只挂在内部端口。

宿主的官方 bash、文件工具与 present 跑在 DSH 里，宿主的 `ctx.fs`、`ctx.subprocess` 就是这段对话的会话容器：
它们经宿主的官方执行环境连到这里，再进本会话容器里的官方守护进程（执行只在业务服务调度的容器里，宿主不碰本机）：
- `WS /internal/extensions/sandbox/environment`：会话沙箱的字节管道，宿主的官方执行环境经它连进容器里的官方守护进程
  （令牌放 Authorization，宿主那份守护进程的摘要放 X-KnowWork-Environment-Digest，这段对话加载过的技能放 X-KnowWork-Skills，
  见 environment_pipe.py）。容器不在就这时建：宿主第一次文件操作或命令时才连，只问答的对话不起容器。镜像旧、守护进程和宿主
  不是同一版时以 4409 关掉，一时建不起来是 1011；
- `POST /internal/extensions/sandbox/ssh-identity`：流式执行的登录账号与本会话容器的主机公钥（打开流式执行才有）；
- `WS /internal/extensions/sandbox/ssh`：流式执行的字节管道，宿主的 ssh 客户端经它连进容器里的 `sshd -i`
  （令牌放 Authorization，本次的临时公钥放 X-KnowWork-SSH-Key，见 ssh_pipe.py）。执行中要来回通话的进程（PTC、终端）才走它。

鉴权沿用本会话的工具令牌（受众 tools），另按当前授权再判一次是不是空间成员，权限收回立即生效。
技能凭据：守护进程起的时候按宿主报的「本会话加载过的技能」取它们的环境变量放进守护进程（skill_env，技能那边判）：
配了出网代理时代填的是占位符，其余的是真值；命令输出不经过这里，不打码（12-16 定）。
"""

import asyncio
import contextlib
import logging
import re
import time
from collections.abc import Awaitable, Callable, Mapping
from typing import Any, Protocol

from fastapi import APIRouter, Header, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

from ..tools.service import HostDeadline, ToolAccessError, check_callback
from ..tools.tokens import ToolTokenClaims
from .contract import SandboxError
from .environment_pipe import EnvironmentPipes, EnvironmentUnavailable, InvalidDigest
from .ssh_pipe import InvalidKey, SshPipes, SshUnavailable

log = logging.getLogger(__name__)

PREFIX = "/internal/extensions/sandbox"
# 宿主报的技能名：同技能清单的写法，最多这么多个
SKILL_NAME = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
MAX_SKILLS = 64


class TokenVerifier(Protocol):
    def verify(self, token: str) -> ToolTokenClaims: ...


MemberCheck = Callable[[str, str], bool]
# (空间, 用户, 会话, 本会话加载过的技能名) → 守护进程的环境变量。配了出网代理时是代填凭据的占位符加上加载过的技能的后备凭据真值，
# 没配时是加载过的技能的凭据真值，见 skills/environment.py
SkillEnv = Callable[[str, str, str, list[str]], Awaitable[Mapping[str, str]]]


def loaded_skills(header: str | None) -> list[str]:
    """X-KnowWork-Skills：逗号分隔（宿主逐个转义过，技能名本来只有小写字母、数字和横线），认不出的丢掉。"""
    names = [name.strip() for name in (header or "").split(",")]
    return [name for name in dict.fromkeys(names) if SKILL_NAME.match(name)][:MAX_SKILLS]


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": {"code": code, "message": message}})


class _WebSocketPeer:
    def __init__(self, websocket: WebSocket, until: float) -> None:
        self._ws = websocket
        self._until = until

    @contextlib.asynccontextmanager
    async def watch(self, claims: ToolTokenClaims, deadline: HostDeadline | None):
        """同时约束管道准备和双向转发。空闲时也会过期，续期查询不能延长旧截止时间。"""
        if deadline is None:
            yield
            return
        loop = asyncio.get_running_loop()
        limit = asyncio.timeout(max(0, self._until - time.monotonic()))

        async def refresh():
            while True:
                await asyncio.sleep(min(2, max(0.25, (self._until - time.monotonic()) / 2)))
                try:
                    until = await check_callback(claims, deadline)
                except ToolAccessError:
                    until = 0
                if limit.expired() or time.monotonic() >= self._until:
                    return
                self._until = until
                limit.reschedule(loop.time() + max(0, until - time.monotonic()))
                if not until:
                    return

        try:
            async with limit:
                task = asyncio.create_task(refresh())
                try:
                    yield
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
        except TimeoutError:
            if not limit.expired():
                raise
            self._until = 0

    @property
    def expired(self) -> bool:
        return time.monotonic() >= self._until

    async def receive(self) -> bytes | None:
        while True:
            try:
                message = await self._ws.receive()
            except (WebSocketDisconnect, RuntimeError):
                return None
            # API 进程被暂停时定时器也会推迟，恢复后的第一帧不能越过旧截止时间。
            if self.expired or message["type"] == "websocket.disconnect":
                return None
            if message.get("bytes"):
                return message["bytes"]

    async def send(self, data: bytes) -> None:
        if self.expired:
            raise ConnectionError("宿主分区租约已失效")
        try:
            await self._ws.send_bytes(data)
        except (WebSocketDisconnect, RuntimeError) as error:
            raise ConnectionError("宿主已断开") from error


# 关闭码：握手阶段被拒用 4xxx（宿主据此区分「没有权限」与「部署不支持」），之后出错用 1011
WS_UNAUTHORIZED, WS_FORBIDDEN, WS_UNAVAILABLE, WS_INVALID = 4401, 4403, 4409, 4400


def build_internal_router(tokens: TokenVerifier, is_member: MemberCheck, *, skill_env: SkillEnv | None = None,
                          ssh: SshPipes | None = None, environment: EnvironmentPipes | None = None,
                          deadline: HostDeadline | None = None) -> APIRouter:
    router = APIRouter()

    def claims_of(authorization: str | None) -> ToolTokenClaims:
        if authorization is None or not authorization.startswith("Bearer "):
            raise ToolAccessError(401, "unauthorized", "令牌无效")
        claims = tokens.verify(authorization[7:])
        if not is_member(claims.user_id, claims.workspace_id):
            raise ToolAccessError(403, "forbidden", "没有使用沙箱的权限")
        return claims

    @router.post(f"{PREFIX}/ssh-identity")
    async def ssh_identity(request: Request, authorization: str | None = Header(default=None)) -> Any:
        """流式执行的登录身份
        登录账号与本会话容器的主机公钥（打开流式执行才有）。"""
        try:
            claims = claims_of(authorization)
            await check_callback(claims, deadline)
            if ssh is None:
                raise SshUnavailable("这个部署没有打开流式执行")
            identity = await ssh.identity(claims.workspace_id, claims.session_id)
            return {"user": identity.user, "hostKey": identity.host_key}
        except ToolAccessError as error:
            return _error(error.status, error.code, str(error))
        except SshUnavailable as error:
            return _error(409, "ssh_unavailable", str(error))
        except SandboxError as error:
            return _error(400, "sandbox_error", str(error))

    async def ssh_pipe(websocket: WebSocket) -> None:
        public_key = websocket.headers.get("x-knowwork-ssh-key", "")
        accepted = await _accept(websocket, available=ssh is not None)
        if accepted is None or ssh is None:
            return
        claims, peer = accepted
        try:
            async with peer.watch(claims, deadline):
                await ssh.relay(claims.workspace_id, claims.session_id, public_key, peer,
                                still_allowed=lambda: is_member(claims.user_id, claims.workspace_id))
        except SshUnavailable:
            code = WS_UNAVAILABLE
        except InvalidKey:
            code = WS_INVALID
        except SandboxError as error:
            log.warning("流式执行管道没有建起来：%s", error)
            code = 1011
        else:
            code = WS_FORBIDDEN if peer.expired else 1000
        with contextlib.suppress(Exception):
            await websocket.close(code=code)

    router.add_api_websocket_route(f"{PREFIX}/ssh", ssh_pipe)

    async def environment_pipe(websocket: WebSocket) -> None:
        digest = websocket.headers.get("x-knowwork-environment-digest") or None
        skills = loaded_skills(websocket.headers.get("x-knowwork-skills"))
        accepted = await _accept(websocket, available=environment is not None)
        if accepted is None or environment is None:
            return
        claims, peer = accepted
        try:
            async with peer.watch(claims, deadline):
                env = await skill_env(claims.workspace_id, claims.user_id, claims.session_id, skills) \
                    if skill_env is not None else {}
                await environment.relay(claims.workspace_id, claims.session_id, env, peer,
                                        still_allowed=lambda: is_member(claims.user_id, claims.workspace_id), digest=digest)
        except EnvironmentUnavailable:
            code = WS_UNAVAILABLE
        except InvalidDigest:
            code = WS_INVALID
        except SandboxError as error:
            log.warning("会话沙箱的管道没有建起来：%s", error)
            code = 1011
        else:
            code = WS_FORBIDDEN if peer.expired else 1000
        with contextlib.suppress(Exception):
            await websocket.close(code=code)

    async def _accept(websocket: WebSocket, *, available: bool) -> tuple[ToolTokenClaims, _WebSocketPeer] | None:
        """握手阶段认令牌、判成员、看部署支不支持。先接受再按关闭码关：没接受就关，服务器只回 HTTP 403，
        宿主分不清令牌不对、没权限还是部署不支持。"""
        authorization = websocket.headers.get("authorization", "")
        try:
            if not authorization.startswith("Bearer "):
                raise ToolAccessError(401, "unauthorized", "令牌无效")
            claims = tokens.verify(authorization[7:])
            until = await check_callback(claims, deadline)
            code = WS_FORBIDDEN if not is_member(claims.user_id, claims.workspace_id) else \
                WS_UNAVAILABLE if not available else None
        except ToolAccessError as error:
            code = {401: WS_UNAUTHORIZED, 403: WS_FORBIDDEN}.get(error.status, 1011)
        await websocket.accept()
        if code is not None:
            await websocket.close(code=code)
            return None
        return claims, _WebSocketPeer(websocket, until)

    router.add_api_websocket_route(f"{PREFIX}/environment", environment_pipe)
    return router
