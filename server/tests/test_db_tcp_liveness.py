"""数据库连接的 TCP 存活检测（db/base.py）：连着已经停机的主库的连接要几十秒内报错，不挂到内核放弃重传（约 15 分钟）。"""

import socket

import pytest
from sqlalchemy import event

from knowwork_server.db.base import (
    TCP_USER_TIMEOUT_MS,
    _on_connect,
    make_engine,
    make_held_engine,
    set_tcp_liveness,
)


@pytest.fixture
def tcp_pair():
    server = socket.create_server(("127.0.0.1", 0))
    client = socket.create_connection(server.getsockname())
    accepted, _ = server.accept()
    yield client
    for sock in (client, accepted, server):
        sock.close()


def test_a_tcp_connection_gets_keepalive_and_user_timeout(tcp_pair):
    set_tcp_liveness(tcp_pair)
    assert tcp_pair.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE) != 0
    if hasattr(socket, "TCP_USER_TIMEOUT"):  # Linux（集群里）有，macOS 没有
        assert tcp_pair.getsockopt(socket.IPPROTO_TCP, socket.TCP_USER_TIMEOUT) == TCP_USER_TIMEOUT_MS
    if hasattr(socket, "TCP_KEEPIDLE"):
        assert tcp_pair.getsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPIDLE) == 10


class _Transport:
    def __init__(self, sock):
        self.sock = sock

    def get_extra_info(self, name):
        return self.sock if name == "socket" else None


class _Asyncpg:
    def __init__(self, sock):
        self._transport = _Transport(sock)


class _Adapted:
    """SQLAlchemy asyncpg 适配层的连接：底下的 asyncpg 连接在 _connection 上"""

    def __init__(self, sock):
        self._connection = _Asyncpg(sock)


def test_new_connections_get_it_and_unix_sockets_are_left_alone(tcp_pair):
    _on_connect(_Adapted(tcp_pair), None)
    assert tcp_pair.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE) != 0
    left, right = socket.socketpair()
    try:
        _on_connect(_Adapted(left), None)  # 本机开发、测试走 unix socket：跳过，不报错
        _on_connect(object(), None)  # 拿不到套接字也不报错
    finally:
        left.close()
        right.close()


def test_both_kinds_of_engine_hook_new_connections():
    for engine in (make_engine("postgresql+asyncpg://u@localhost/db"), make_held_engine("postgresql+asyncpg://u@localhost/db")):
        assert event.contains(engine.sync_engine, "connect", _on_connect)


@pytest.mark.anyio
async def test_shared_pool_checks_each_checkout_replaces_dead_connection_and_keeps_rls_local(database_url):
    from sqlalchemy import text

    from knowwork_server.db.base import in_workspace, make_workspace_sessionmaker

    pool = make_engine(database_url, pool_size=1, max_overflow=0, simple_ping=True)
    admin = make_held_engine(database_url)
    sessions = make_workspace_sessionmaker(pool)
    statement = text("SELECT pg_backend_pid(), current_setting('app.workspace_id', true)")
    try:
        with in_workspace("first"):
            async with sessions() as db:
                pid, space = (await db.execute(statement)).one()
                assert space == "first"
        async with sessions() as db:
            same, space = (await db.execute(statement)).one()
            assert same == pid and not space
        async with admin.connect() as db:
            assert await db.scalar(text("SELECT pg_terminate_backend(:pid, 3000)"), {"pid": pid})
        with in_workspace("next"):
            async with sessions() as db:
                new_pid, space = (await db.execute(statement)).one()
                assert new_pid != pid and space == "next"
    finally:
        await pool.dispose()
        await admin.dispose()
