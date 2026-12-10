"""宿主官方凭据服务记录的内部接口（host_credentials/）：按官方提供方约定读写删、列出不带值、按版本排他写、加密存，宿主令牌。"""

import uuid

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.host_credentials import PURPOSE, build_host_credentials_router
from knowwork_server.host_credentials.models import HostCredentialRecord
from knowwork_server.knowledge.crypto import SecretBox

pytestmark = pytest.mark.anyio

TOKEN = "h" * 40
AUTH = {"authorization": f"Bearer {TOKEN}"}
BASE = "/internal/host/v1/credentials/records"
SECRET = "lark-app-secret-0123456789"


@pytest.fixture
def scope() -> str:
    """测试之间共用一个库：每个测试用自己的范围"""
    return f"t-{uuid.uuid4().hex[:10]}"


@pytest.fixture
async def client(sessionmaker):
    app = FastAPI()
    app.include_router(build_host_credentials_router(sessionmaker, TOKEN, SecretBox.from_master_key("m" * 64, PURPOSE)))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
        yield http


def grant(secret: str = SECRET) -> dict:
    return {"kind": "grant", "payload": {"secret": secret}}


async def test_only_the_host_token_gets_in(client, scope):
    assert (await client.get(BASE)).status_code == 401
    assert (await client.get(f"{BASE}/{scope}/bot-1", headers={"authorization": "Bearer wrong"})).status_code == 401
    assert (await client.get(f"{BASE}/{scope}/bot-1", headers=AUTH)).status_code == 404


async def test_write_read_list_and_delete(client, scope):
    created = await client.put(f"{BASE}/{scope}/bot-1", headers=AUTH, json={"record": grant(), "version": None})
    assert created.json() == {"version": 1}
    read = await client.get(f"{BASE}/{scope}/bot-1", headers=AUTH)
    assert read.json() == {"record": grant(), "version": 1}
    await client.put(f"{BASE}/{scope}/key-1", headers=AUTH,
                     json={"record": {"kind": "api-key", "key": "sk-1", "env": {"AWS_PROFILE": "dev"}}})
    listed = [entry for entry in (await client.get(BASE, headers=AUTH)).json() if entry["key"].startswith(scope)]
    assert listed == [{"key": f"{scope}/bot-1", "kind": "grant"}, {"key": f"{scope}/key-1", "kind": "api-key"}]
    assert (await client.delete(f"{BASE}/{scope}/bot-1", headers=AUTH)).json() == {"deleted": True}
    assert (await client.delete(f"{BASE}/{scope}/bot-1", headers=AUTH)).json() == {"deleted": False}, "删不存在的不报错"
    assert (await client.get(f"{BASE}/{scope}/bot-1", headers=AUTH)).status_code == 404


async def test_write_compares_the_version_the_host_read(client, scope):
    """官方 modifyRecord 是读、改、写：两边同时改时后写的那个回 409，宿主重读再改，谁也不会盖掉谁。"""
    url = f"{BASE}/{scope}/bot-1"
    await client.put(url, headers=AUTH, json={"record": grant("v1"), "version": None})
    assert (await client.put(url, headers=AUTH, json={"record": grant("again"), "version": None})).status_code == 409
    assert (await client.put(url, headers=AUTH, json={"record": grant("v2"), "version": 1})).json() == {"version": 2}
    stale = await client.put(url, headers=AUTH, json={"record": grant("stale"), "version": 1})
    assert stale.status_code == 409
    assert (await client.get(url, headers=AUTH)).json() == {"record": grant("v2"), "version": 2}


async def test_records_are_sealed_and_bound_to_their_key(client, sessionmaker, scope):
    """库里是密文；挪到别的键下解不开。"""
    await client.put(f"{BASE}/{scope}/bot-1", headers=AUTH, json={"record": grant()})
    async with sessionmaker() as session:
        row = await session.get(HostCredentialRecord, f"{scope}/bot-1")
        assert SECRET not in row.sealed
        session.add(HostCredentialRecord(key=f"{scope}/bot-2", kind="grant", sealed=row.sealed, version=1))
        await session.commit()
    assert (await client.get(f"{BASE}/{scope}/bot-2", headers=AUTH)).status_code == 500


@pytest.mark.parametrize("body", [
    {"record": {"kind": "grant"}},  # grant 要有 payload
    {"record": {"kind": "secret", "value": "x"}},  # 只有官方两种
    {"record": {"kind": "api-key", "key": ""}},  # 空的键官方不存
    {"record": {"kind": "api-key", "env": {"1BAD": "x"}}},  # 环境变量名要是 POSIX 标识符
    {"record": {"kind": "grant", "payload": "x" * 70_000}},  # 太大
])
async def test_refuses_what_the_official_provider_would_refuse(client, scope, body):
    response = await client.put(f"{BASE}/{scope}/bot-1", headers=AUTH, json=body)
    assert response.status_code in (413, 422), response.text


async def test_key_segments_follow_the_official_rule(client):
    for path in ("Im-Connector/bot-1", "im-connector/bot_1", "im-connector/-bot"):
        assert (await client.get(f"{BASE}/{path}", headers=AUTH)).status_code == 422, path
