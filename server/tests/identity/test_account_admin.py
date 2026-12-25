"""账号管理：本人改密码、系统管理员重置密码、删除账号（标记删除，登录要用的都清掉）。"""

from typing import Annotated

import httpx
import pytest
from fastapi import Depends, FastAPI, HTTPException

from knowwork_server.auth.principal import Principal
from knowwork_server.identity.accounts_api import build_accounts_router
from knowwork_server.identity.api import build_router
from knowwork_server.identity.directory_accounts import DirectoryPerson
from knowwork_server.identity.errors import Conflict
from knowwork_server.identity.external import ExternalProfile

from .conftest import BASE_URL, PASSWORD, login

pytestmark = pytest.mark.anyio
NEW = "another good password"


@pytest.fixture
async def root(identity):
    return await identity.users.create_user(email="root@example.com", name="Root", password=PASSWORD)


@pytest.fixture
def left():
    """被移出全部空间的人；里面放了 blocked 时模拟「某个空间只有他一位所有者」。"""
    return []


@pytest.fixture
async def http(identity, root, left):
    async def system_admin(who: Annotated[Principal, Depends(identity.get_principal)]) -> Principal:
        if who.user_id != root.id:
            raise HTTPException(status_code=403, detail="无权限执行该操作")
        return who

    async def leave(user_id: str) -> None:
        if "blocked" in left:
            raise Conflict("空间「甲」只有这一位所有者，请先给它指定别的所有者")
        left.append(user_id)

    app = FastAPI()
    app.include_router(build_router(identity))
    app.include_router(build_accounts_router(identity, system_admin, leave))

    def browser() -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE_URL)

    yield browser


async def _change(client, current, new):
    return await client.put("/api/auth/me/password", json={"currentPassword": current, "newPassword": new})


async def test_change_my_password_keeps_this_login_and_ends_the_others(http, alice):
    async with http() as here, http() as there:
        await login(here)
        await login(there)
        assert (await here.get("/api/auth/me")).json()["hasPassword"] is True
        wrong = await _change(here, "not my password", NEW)
        assert wrong.status_code == 422 and wrong.json()["detail"] == "原密码不正确"
        assert (await _change(here, PASSWORD, "short")).status_code == 422
        assert (await _change(here, PASSWORD, PASSWORD)).status_code == 422
        assert (await _change(here, PASSWORD, NEW)).status_code == 204
        assert (await here.get("/api/auth/me")).status_code == 200
        assert (await there.get("/api/auth/me")).status_code == 401
        assert (await login(there)).status_code == 401
        assert (await login(there, password=NEW)).status_code == 200


async def test_guessing_the_current_password_is_throttled(http, identity, alice):
    async with http() as client:
        await login(client)
        for _ in range(identity.config.login_max_failures_per_account):
            assert (await _change(client, "guess guess", NEW)).status_code == 422
        assert (await _change(client, PASSWORD, NEW)).status_code == 429


async def test_reset_lets_a_locked_out_person_in_right_away(http, identity, alice):
    """输错太多次被封住的人，管理员重置后拿新密码马上能登录，不用再等。"""
    async with http() as admin, http() as person:
        await login(admin, email="root@example.com")
        for _ in range(identity.config.login_max_failures_per_account):
            await login(person, password="wrong password")
        assert (await login(person)).status_code == 429
        reset = await admin.post(f"/api/system/users/{alice.id}/password-reset")
        assert (await login(person, password=reset.json()["password"])).status_code == 200


async def test_api_key_cannot_change_the_password(http, identity, alice):
    key = await identity.api_keys.create(user_id=alice.id, name="k", scopes=["conversations:use"], expires_at=None,
                                         workspace_id="ws1")
    async with http() as client:
        response = await client.put("/api/auth/me/password", headers={"authorization": f"Bearer {key.plaintext}"},
                                    json={"currentPassword": PASSWORD, "newPassword": NEW})
    assert response.status_code == 403


async def test_reset_gives_a_new_password_once(http, alice, root):
    path = f"/api/system/users/{alice.id}/password-reset"
    async with http() as admin, http() as user:
        await login(user)
        assert (await user.post(path)).status_code == 403
        await login(admin, "root@example.com")
        response = await admin.post(path)
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        password = response.json()["password"]
        assert len(password) >= 12
        assert (await user.get("/api/auth/me")).status_code == 401, "原来的登录要退出"
        assert (await login(user)).status_code == 401
        assert (await login(user, password=password)).status_code == 200
        assert (await admin.post(f"/api/system/users/{root.id}/password-reset")).status_code == 409
        assert (await admin.post("/api/system/users/nobody/password-reset")).status_code == 404


async def test_people_without_an_email_cannot_get_a_password(http, identity, root):
    profile = ExternalProfile(realm="wecom:corp", subject="u1", name="小王")
    user_id = (await identity.external.sign_in(profile, method="wecom", allow_signup=True)).user_id
    async with http() as admin:
        await login(admin, "root@example.com")
        response = await admin.post(f"/api/system/users/{user_id}/password-reset")
    assert response.status_code == 409 and "没有邮箱" in response.json()["detail"]


async def test_delete_ends_every_way_in_but_keeps_the_name(http, identity, alice, root, left):
    key = await identity.api_keys.create(user_id=alice.id, name="k", scopes=["conversations:use"], expires_at=None,
                                         workspace_id="ws1")
    async with http() as admin, http() as user:
        await login(user)
        await login(admin, "root@example.com")
        assert (await user.delete(f"/api/system/users/{alice.id}")).status_code == 403
        assert (await admin.delete(f"/api/system/users/{alice.id}")).status_code == 204
        assert left == [alice.id]
        assert (await user.get("/api/auth/me")).status_code == 401
        assert (await login(user)).status_code == 401
        assert (await admin.delete(f"/api/system/users/{alice.id}")).status_code == 404, "删过的再删是不存在"
        assert (await admin.delete(f"/api/system/users/{root.id}")).status_code == 409, "不能删自己"
    assert await identity.api_keys.resolve(key.plaintext) is None
    gone = (await identity.users.get_many([alice.id]))[alice.id]
    assert (gone.name, gone.email, gone.status) == ("Alice", None, "deleted")
    assert await identity.users.search("Alice") == ()
    assert await identity.users.set_disabled(alice.id, False) is False, "删掉的不能再启用"
    again = await identity.users.create_user(email="alice@example.com", name="Alice", password=PASSWORD)
    assert again.id != alice.id, "邮箱腾出来了，回来的是新账号"


async def test_sole_owner_is_not_deleted(http, identity, alice, root, left):
    left.append("blocked")
    async with http() as admin:
        await login(admin, "root@example.com")
        response = await admin.delete(f"/api/system/users/{alice.id}")
    assert response.status_code == 409 and "只有这一位所有者" in response.json()["detail"]
    assert (await identity.users.get(alice.id)).active


async def test_people_still_in_the_directory_are_not_deleted(http, identity, root, left):
    people = (DirectoryPerson("u-1", "张三", email="zhang@corp.cn", email_trusted=True),)
    found = await identity.accounts.apply("ldap:src", "src", people, allow_deactivate=lambda *_: True)
    user_id = found.users["u-1"]
    async with http() as admin:
        await login(admin, "root@example.com")
        refused = await admin.delete(f"/api/system/users/{user_id}")
        assert refused.status_code == 409 and "组织目录" in refused.json()["detail"] and left == []
        # 目录里离职、账号已停用的可以删
        await identity.accounts.apply("ldap:src", "src", (), allow_deactivate=lambda *_: True)
        assert (await admin.delete(f"/api/system/users/{user_id}")).status_code == 204
