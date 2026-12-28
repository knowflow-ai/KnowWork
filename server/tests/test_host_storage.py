"""宿主官方存储的内部接口（host_storage/）：按官方后端约定整单元读、按条写删、写全局、导入老数据，宿主令牌。"""

import uuid

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.host_storage import build_host_storage_router

pytestmark = pytest.mark.anyio

TOKEN = "h" * 40
AUTH = {"authorization": f"Bearer {TOKEN}"}
BASE = "/internal/host/v1/storage"


@pytest.fixture
def unit() -> str:
    """测试之间共用一个库：每个测试用自己的单元名"""
    return f"u_{uuid.uuid4().hex[:12]}"


@pytest.fixture
async def client(sessionmaker):
    app = FastAPI()
    app.include_router(build_host_storage_router(sessionmaker, TOKEN))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
        yield http


async def test_only_the_host_token_gets_in(client, unit):
    assert (await client.get(f"{BASE}/{unit}")).status_code == 401
    assert (await client.get(f"{BASE}/{unit}", headers={"authorization": "Bearer wrong"})).status_code == 401
    assert (await client.get(f"{BASE}/{unit}", headers=AUTH)).status_code == 404


async def test_records_are_written_overwritten_and_stamped(client, unit):
    task = {"record": {"id": "t1", "prompt": "每天九点提醒我"}}
    put = await client.put(f"{BASE}/{unit}/record", headers=AUTH,
                           json={"table": "tasks", "key": "t1", "value": task, "version": 1})
    assert put.status_code == 204
    await client.put(f"{BASE}/{unit}/record", headers=AUTH,
                     json={"table": "tasks", "key": "t2", "value": {"n": 2}, "version": 1})
    await client.put(f"{BASE}/{unit}/record", headers=AUTH,
                     json={"table": "tasks", "key": "t2", "value": {"n": 3}, "version": 2})
    stored = (await client.get(f"{BASE}/{unit}", headers=AUTH)).json()
    assert stored == {"name": unit, "version": 2, "global": None,
                    "tables": {"tasks": {"t1": task, "t2": {"n": 3}}}}


async def test_deleting_missing_keys_does_not_restamp(client, unit):
    for key in ("a", "b", "c"):
        await client.put(f"{BASE}/{unit}/record", headers=AUTH,
                         json={"table": "owners", "key": f"session:{key}", "value": {"u": key}, "version": 1})
    deleted = await client.post(f"{BASE}/{unit}/delete", headers=AUTH,
                                json={"table": "owners", "keys": ["session:a", "session:b", "session:zz"], "version": 1})
    assert deleted.json() == {"deleted": 2}
    nothing = await client.post(f"{BASE}/{unit}/delete", headers=AUTH,
                                json={"table": "owners", "keys": ["session:zz"], "version": 9})
    assert nothing.json() == {"deleted": 0}
    stored = (await client.get(f"{BASE}/{unit}", headers=AUTH)).json()
    assert stored["version"] == 1, "删不存在的键推进了版本戳"
    assert stored["tables"] == {"owners": {"session:c": {"u": "c"}}}


async def test_the_global_slot(client, unit):
    assert (await client.put(f"{BASE}/{unit}/global", headers=AUTH,
                             json={"value": {"initialized": True}, "version": 2})).status_code == 204
    stored = (await client.get(f"{BASE}/{unit}", headers=AUTH)).json()
    assert (stored["version"], stored["global"], stored["tables"]) == (2, {"initialized": True}, {})


async def test_importing_a_local_unit_never_overwrites(client, unit):
    body = {"version": 2, "global": None, "tables": {"tasks": {"t1": {"record": {"id": "t1"}}}}}
    assert (await client.put(f"{BASE}/{unit}", headers=AUTH, json=body)).status_code == 201
    again = await client.put(f"{BASE}/{unit}", headers=AUTH,
                             json={**body, "tables": {"tasks": {"t9": {"record": {"id": "t9"}}}}})
    assert again.status_code == 409
    stored = (await client.get(f"{BASE}/{unit}", headers=AUTH)).json()
    assert stored["tables"] == body["tables"] and stored["version"] == 2


@pytest.mark.parametrize("path", [f"{BASE}/Schedule", f"{BASE}/../x", f"{BASE}/a-b"])
async def test_names_follow_the_official_rule(client, unit, path):
    assert (await client.get(path, headers=AUTH)).status_code in (404, 422)
    bad_table = await client.put(f"{BASE}/{unit}/record", headers=AUTH,
                                 json={"table": "Tasks", "key": "k", "value": 1, "version": 1})
    assert bad_table.status_code == 422


async def test_upgrading_replaces_the_whole_unit_only_from_the_expected_version(client, unit):
    """宿主升级后把旧格式的单元转好整份换掉：只在库里还是那个旧版时换，换过的、版本对不上的都不动"""
    old = {"version": 1, "global": {"n": 1}, "tables": {"sessions": {"a": {"bindings": []}, "gone": {}}}}
    new = {"version": 2, "global": {"n": 2}, "tables": {"sessions": {"a": {"chat": "bot|c1"}}}}
    missing = await client.put(f"{BASE}/{unit}?replaces=1", headers=AUTH, json=new)
    assert missing.status_code == 409
    await client.put(f"{BASE}/{unit}", headers=AUTH, json=old)
    assert (await client.put(f"{BASE}/{unit}?replaces=3", headers=AUTH, json=new)).status_code == 409
    assert (await client.get(f"{BASE}/{unit}", headers=AUTH)).json()["version"] == 1

    assert (await client.put(f"{BASE}/{unit}?replaces=1", headers=AUTH, json=new)).status_code == 201
    assert (await client.get(f"{BASE}/{unit}", headers=AUTH)).json() == {"name": unit, **new}
    assert (await client.put(f"{BASE}/{unit}?replaces=1", headers=AUTH, json=old)).status_code == 409
