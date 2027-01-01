import logging
import socket
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar

import asyncpg
from sqlalchemy import event, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import InvalidatePoolError
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Session
from sqlalchemy.pool import NullPool

log = logging.getLogger(__name__)

WORKSPACE_SETTING = "app.workspace_id"

# 这次请求（或这条后台活）在哪个工作空间：按空间的会话工厂在每个事务开始时读它。
# 设它的入口：请求按路径里的空间（app 的全局依赖）、宿主回调按令牌里的空间、事件泵按会话所在的空间、
# 后台任务按任务行的空间。没设时什么都不声明，行级安全下读不到、写不进（失败即拒绝），不会落到别的空间。
current_workspace: ContextVar[str | None] = ContextVar("current_workspace", default=None)


def enter_workspace(workspace_id: str) -> None:
    """把当前空间设成它，直到这个任务（及之后从它派生的任务）结束。请求入口与令牌核验处用。"""
    if not workspace_id:
        raise ValueError("workspace_id is required")
    current_workspace.set(workspace_id)


@contextmanager
def in_workspace(workspace_id: str) -> Iterator[None]:
    """在这段代码里以某个空间读写，出来恢复原样。一个长期运行的任务要轮流处理几个空间时用（批量写入、后台任务）。"""
    if not workspace_id:
        raise ValueError("workspace_id is required")
    token = current_workspace.set(workspace_id)
    try:
        yield
    finally:
        current_workspace.reset(token)


class Base(DeclarativeBase):
    pass


# 连数据库的 TCP 连接多久判断开（照 libpq 的 tcp_user_timeout 与 keepalives_*）。K8s 上主库所在的机器停了，连着它的连接
# 不报错、一直挂到内核放弃重传（约 15 分钟）；取连接前的探活也挂在同一条上。12-05 停机演练里模型网关查库就这样卡了 13 分钟。
# 发出的数据 10 秒没被确认、或空闲时 10 秒起每 5 秒探一次连着 3 次没回，就判这条连接断了，连接池换一条连新主库。
# 起初是 30 秒：12-05 第二轮演练里切主后接口还报了约 1 分钟错（池里的死连接一条条撞超时），集群内网确认包几毫秒就回来，
# 10 秒足够宽。只管 TCP（本机开发、测试走 unix socket）；没有的选项跳过（macOS 没有 TCP_USER_TIMEOUT、TCP_KEEPIDLE）
TCP_USER_TIMEOUT_MS = 10_000
TCP_KEEPALIVE = (("TCP_KEEPIDLE", 10), ("TCP_KEEPINTVL", 5), ("TCP_KEEPCNT", 3))


def set_tcp_liveness(sock) -> None:
    """给一条 TCP 连接设上 keepalive 与 TCP_USER_TIMEOUT（见上）。"""
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    for name, value in (*TCP_KEEPALIVE, ("TCP_USER_TIMEOUT", TCP_USER_TIMEOUT_MS)):
        option = getattr(socket, name, None)
        if option is not None:
            sock.setsockopt(socket.IPPROTO_TCP, option, value)


def _on_connect(dbapi_connection, _record) -> None:
    """引擎每建一条新连接时调：取出 asyncpg 连接底下的套接字（SQLAlchemy 的 asyncpg 适配层）设上 TCP 存活检测。"""
    transport = getattr(getattr(dbapi_connection, "_connection", None), "_transport", None)
    sock = transport.get_extra_info("socket") if transport is not None else None
    if sock is None or sock.family not in (socket.AF_INET, socket.AF_INET6):
        return
    try:
        set_tcp_liveness(sock)
    except (OSError, AttributeError):  # 设不上只少了检测，连接照用
        log.warning("setting TCP liveness options on a database connection failed", exc_info=True)


def _with_tcp_liveness(engine: AsyncEngine) -> AsyncEngine:
    event.listen(engine.sync_engine, "connect", _on_connect)
    return engine


def _ping_on_checkout(connection, _record, _proxy) -> None:
    """借出前用 asyncpg 无参数简单查询探活，不跨事务复用预编译语句。"""
    try:
        # SQLAlchemy 默认的 asyncpg 探活在普通连接上先 BEGIN、再探测、最后 ROLLBACK。
        # 这里仍每次检查，但只需一次往返。空间设置与事务仍由 Session 在借出后管理。
        connection.run_async(lambda driver: driver.execute("SELECT 1", timeout=TCP_USER_TIMEOUT_MS / 1000))
    except (asyncpg.PostgresConnectionError, asyncpg.InterfaceError, asyncpg.AdminShutdownError,
            asyncpg.CrashShutdownError, OSError) as error:
        # 由连接池在业务 SQL 执行前重建。断线后的事务绝不能在这里重放。
        raise InvalidatePoolError("数据库探活失败") from error


def make_engine(url: str, *, pool_size: int = 5, max_overflow: int = 10, simple_ping: bool = False) -> AsyncEngine:
    simple_ping = simple_ping and make_url(url).drivername == "postgresql+asyncpg"
    engine = create_async_engine(url, pool_pre_ping=not simple_ping, pool_size=pool_size, max_overflow=max_overflow)
    if simple_ping:
        event.listen(engine.sync_engine, "checkout", _ping_on_checkout)
    return _with_tcp_liveness(engine)


def make_autocommit_engine(url: str, *, limit: int) -> AsyncEngine:
    """独立有界连接池，语句自动提交，调用外部服务期间不持有数据库事务。"""
    return _with_tcp_liveness(create_async_engine(
        url, pool_size=limit, max_overflow=0, pool_pre_ping=True, isolation_level="AUTOCOMMIT",
        connect_args={"timeout": 5},
    ))


def make_held_engine(url: str) -> AsyncEngine:
    """一直占着一条连接的用途（LISTEN 通知、按机器人的 advisory 锁）：每次单独建连接、用完就关，不进连接池。

    它们占着的连接数随机器人数量涨；以前从处理请求的池子里拿，默认 5 + 10 = 15 条，启用 14 个机器人再加权限规则的
    LISTEN 就占满，启动时写机器人状态等不到连接，公开端口一直不开（2026-11-03 CI 撞上）。"""
    return _with_tcp_liveness(create_async_engine(url, poolclass=NullPool))


def make_sessionmaker(engine: AsyncEngine) -> async_sessionmaker:
    """不声明工作空间的会话工厂：只用于全局表，或由调用方在事务里自行 set_workspace。

    普通账号下用它读行级安全表一行都看不到（策略不成立），这是有意的失败即拒绝。
    """
    return async_sessionmaker(engine, expire_on_commit=False)


def make_workspace_sessionmaker(engine: AsyncEngine) -> async_sessionmaker:
    """每个事务开始时声明当前空间（current_workspace），供行级安全判定（等价于 SET LOCAL，事务结束即失效）。

    对话、工具回执、产物、附件、后台任务等模块用它，调用方不用自己 set_workspace；没有当前空间时不声明。

    注意：传入的引擎不能配置 AUTOCOMMIT 隔离级别。set_config(..., true) 只在当前事务内有效，
    自动提交下它所在的语句一结束设置就失效，之后的查询看不到工作空间，行级安全下静默读空。
    """

    class WorkspaceSession(Session):
        pass

    @event.listens_for(WorkspaceSession, "after_begin")
    def _declare_workspace(session, transaction, connection) -> None:
        workspace_id = current_workspace.get()
        if workspace_id:
            connection.execute(text("SELECT set_config(:name, :value, true)"),
                               {"name": WORKSPACE_SETTING, "value": workspace_id})

    return async_sessionmaker(engine, expire_on_commit=False, sync_session_class=WorkspaceSession)
