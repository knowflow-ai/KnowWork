"""系统设置：品牌的读取与修改（只有系统管理员能改）、开关、Logo 校验、品牌包、系统信息。"""

import io
import json
import zipfile

import httpx
import pytest
from fastapi import FastAPI, HTTPException, Request
from sqlalchemy import delete

from knowwork_server.auth.principal import Principal
from knowwork_server.ops.health import host_dsh_version
from knowwork_server.system import (
    DEFAULT_NAME,
    BrandContent,
    BrandService,
    Forbidden,
    InvalidBrand,
    SystemBrand,
    SystemInfoService,
    build_router,
    default_persona,
    read_name,
    read_persona,
    seed_from,
)
from knowwork_server.system.brand_package import pack, unpack

pytestmark = pytest.mark.anyio

PNG = b"\x89PNG\r\n\x1a\n" + b"\0" * 64
SVG = b'<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'


async def only_admin(user_id: str) -> bool:
    return user_id == "admin"


@pytest.fixture
async def brand(sessionmaker) -> BrandService:
    """品牌是全局一行，每个用例从没设过开始。"""
    async with sessionmaker() as session, session.begin():
        await session.execute(delete(SystemBrand))
    return BrandService(sessionmaker, only_admin)


async def fill(brand, **changes):
    return await brand.update("admin", **{"name": "", "theme": "default", "persona": "", **changes})


async def test_default_brand_is_knowwork_without_custom_logo(brand):
    found = await brand.brand()
    assert (found.name, found.logo_version, found.theme) == (DEFAULT_NAME, None, "default")
    assert await brand.logo() is None
    assert await brand.enabled(), "没设过也算启用，填了就生效"


async def test_admin_fills_the_brand_and_blank_restores_default(brand):
    saved = await fill(brand, name="  星河智能  ", theme="green")
    assert (saved.name, saved.theme) == ("星河智能", "green")
    assert (await brand.brand()).name == "星河智能"
    await fill(brand, name="   ")
    assert (await brand.brand()).name == DEFAULT_NAME
    for changes, reason in [({"name": "长" * 41}, "40"), ({"name": "<b>x</b>"}, "尖括号"), ({"theme": "purple"}, "主题色"),
                            ({"persona": "长" * 2001}, "2000")]:
        with pytest.raises(InvalidBrand, match=reason):
            await fill(brand, **changes)
    with pytest.raises(Forbidden):
        await brand.update("someone", name="别人改的", theme="default", persona="")


async def test_agent_persona_follows_the_name_until_an_admin_writes_one(brand, sessionmaker):
    assert await read_persona(sessionmaker) == default_persona(DEFAULT_NAME)
    await fill(brand, name="星河智能")
    assert await read_persona(sessionmaker) == default_persona("星河智能"), "没写介绍时跟着平台名称走"
    assert "KnowWork" not in await read_persona(sessionmaker)
    own = "你是小星，星河集团的 AI 同事。\n说话简短。"
    assert (await fill(brand, name="星河智能", persona=f"  {own}  ")).persona == own
    assert await read_persona(sessionmaker) == own


async def test_turning_the_plugin_off_shows_the_default_brand_and_keeps_what_was_filled(brand, sessionmaker):
    await fill(brand, name="星河智能", theme="blue", persona="你是小星")
    await brand.set_logo("admin", PNG)
    await brand.set_enabled("admin", False)
    off = await brand.brand()
    assert (off.name, off.logo_version, off.theme) == (DEFAULT_NAME, None, "default")
    assert (await read_name(sessionmaker), await read_persona(sessionmaker)) == (DEFAULT_NAME, default_persona(DEFAULT_NAME))
    kept = await brand.config()
    assert (kept.enabled, kept.name, kept.persona) == (False, "星河智能", "你是小星")
    await brand.set_enabled("admin", True)
    assert (await brand.brand()).name == "星河智能" and await read_persona(sessionmaker) == "你是小星"
    with pytest.raises(Forbidden):
        await brand.set_enabled("someone", False)


async def test_logo_type_is_checked_by_content_and_can_be_reset(brand):
    first = await brand.set_logo("admin", PNG)
    assert first.logo_version is not None
    assert await brand.logo() == (PNG, "image/png")
    assert (await brand.set_logo("admin", SVG)).logo_version is not None
    assert (await brand.logo())[1] == "image/svg+xml"  # type: ignore[index]
    for bad, reason in [
        (b"GIF89a....", "只支持"),
        (b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "脚本"),
        (b'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>', "脚本"),
        (b'<!DOCTYPE svg [<!ENTITY x "y">]><svg></svg>', "只支持"),
        (b"\x89PNG\r\n\x1a\n" + b"\0" * (512 * 1024), "512 KB"),
        (b"", "没有收到"),
    ]:
        with pytest.raises(InvalidBrand, match=reason):
            await brand.set_logo("admin", bad)
    assert (await brand.clear_logo("admin")).logo_version is None
    assert await brand.logo() is None
    with pytest.raises(Forbidden):
        await brand.set_logo("someone", PNG)


async def test_info_reports_unknown_parts_instead_of_failing(sessionmaker):
    async def broken() -> str | None:
        raise RuntimeError("宿主没起来")

    info = await SystemInfoService("1.2.3", sessionmaker, broken).info()
    # 测试库用 create_all 建表，没有迁移记录
    assert (info.knowwork, info.dsh, info.database) == ("1.2.3", None, None)


async def test_host_dsh_version_reads_health():
    def reply(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": True, "epoch": "e", "dsh": "0.2.1-rc.2"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(reply), base_url="http://host") as client:
        assert await host_dsh_version(client)() == "0.2.1-rc.2"

    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"ok": True})),
                                 base_url="http://host") as client:
        assert await host_dsh_version(client)() is None


async def fake_principal(request: Request) -> Principal:
    user = request.headers.get("x-user")
    if not user:
        raise HTTPException(status_code=401, detail="未登录")
    method = "api_key" if request.headers.get("x-key") else "session"
    return Principal(user_id=user, auth_method=method, scopes=frozenset() if method == "api_key" else None)


@pytest.fixture
def client(sessionmaker, brand):
    async def dsh() -> str | None:
        return "0.2.1-rc.2"

    app = FastAPI()
    app.include_router(build_router(brand, SystemInfoService("1.0.0", sessionmaker, dsh), fake_principal))
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


ADMIN = {"x-user": "admin"}


FILLED = {"name": "星河智能", "theme": "orange", "persona": "你是小星"}


async def test_brand_is_public_and_only_system_admin_can_change_it(client):
    path = "/api/system/brand"
    async with client:
        assert (await client.get("/api/brand")).json() == {"name": DEFAULT_NAME, "logo_url": None, "theme": "default"}
        assert (await client.get("/api/brand/logo")).status_code == 404

        assert (await client.get("/api/system/check", headers={"x-user": "u2"})).json() == {"allowed": False}
        assert (await client.get("/api/system/check", headers=ADMIN)).json() == {"allowed": True}
        assert (await client.get("/api/system/check")).status_code == 401

        assert (await client.get(path, headers={"x-user": "u2"})).status_code == 403
        assert (await client.put(path, json=FILLED, headers={"x-user": "u2"})).status_code == 403
        by_key = await client.put(path, json=FILLED, headers={**ADMIN, "x-key": "1"})
        assert (by_key.status_code, by_key.json()["detail"]) == (403, "系统设置只能在网页上修改")
        assert (await client.put(path, json={**FILLED, "name": "x" * 41}, headers=ADMIN)).status_code == 422

        saved = await client.put(path, json=FILLED, headers=ADMIN)
        assert saved.json() == {**FILLED, "enabled": True, "logo_url": None, "default_persona": default_persona("星河智能")}
        assert (await client.get("/api/brand")).json() == {"name": "星河智能", "logo_url": None, "theme": "orange"}, \
            "登录页拿得到名称和主题色，写给模型看的介绍不给没登录的人"


async def test_logo_upload_download_and_reset(client):
    async with client:
        uploaded = await client.put("/api/system/brand/logo", files={"file": ("logo.svg", SVG, "image/png")},
                                    headers=ADMIN)
        url = uploaded.json()["logo_url"]
        assert url.startswith("/api/brand/logo?v=")
        assert (await client.get("/api/brand")).json()["logo_url"] == url
        logo = await client.get(url)
        # 按内容认出是 SVG，不信上传时声明的类型；SVG 下载带沙箱，直接打开也执行不了脚本
        assert logo.headers["content-type"] == "image/svg+xml"
        assert "sandbox" in logo.headers["content-security-policy"]
        assert logo.headers["x-content-type-options"] == "nosniff"

        bad = await client.put("/api/system/brand/logo", files={"file": ("x.gif", b"GIF89a", "image/gif")},
                               headers=ADMIN)
        assert bad.status_code == 422
        assert (await client.delete("/api/system/brand/logo", headers=ADMIN)).json()["logo_url"] is None


async def test_a_brand_package_carries_everything_to_another_deployment(client, brand):
    path = "/api/system/brand/package"
    async with client:
        await client.put("/api/system/brand", json=FILLED, headers=ADMIN)
        await client.put("/api/system/brand/logo", files={"file": ("logo.svg", SVG, "image/svg+xml")}, headers=ADMIN)
        assert (await client.get(path, headers={"x-user": "u2"})).status_code == 403
        package = (await client.get(path, headers=ADMIN)).content

        await client.put("/api/system/brand", json={**FILLED, "name": "别的客户"}, headers=ADMIN)
        await client.delete("/api/system/brand/logo", headers=ADMIN)
        await brand.set_enabled("admin", False)
        files = {"file": ("brand.zip", package, "application/zip")}
        assert (await client.post(path, files=files, headers={"x-user": "u2"})).status_code == 403
        restored = (await client.post(path, files=files, headers=ADMIN)).json()
        assert {key: restored[key] for key in FILLED} == FILLED and restored["enabled"] is True
        assert (await client.get(restored["logo_url"])).content == SVG


def archive(manifest, **files) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as made:
        made.writestr("brand.json", manifest if isinstance(manifest, str) else json.dumps(manifest))
        for name, data in files.items():
            made.writestr(name, data)
    return buffer.getvalue()


@pytest.mark.parametrize(("data", "reason"), [
    (b"not a zip", "不是品牌包"),
    (archive("{"), "不是品牌包"),
    (archive([]), "不是品牌包"),
    (archive({"format": 1, "name": 3}), "不是品牌包"),
    (archive({"format": 1, "logo": "logo.png"}), "不是品牌包"),
    (archive({"format": 2}), "别的版本"),
    (archive({"format": 1, "logo": "logo"}, logo=b"\0" * (512 * 1024 + 1)), "太大"),
    (b"\0" * (700 * 1024), "太大"),
])
def test_things_that_are_not_brand_packages_are_refused(data, reason):
    with pytest.raises(InvalidBrand, match=reason):
        unpack(data)


def damaged() -> bytes:
    """目录完好、压缩数据坏了的 zip（下载不全、被改过）。"""
    data = bytearray(archive({"format": 1, "name": "星河智能" * 5}))
    start = 30 + len("brand.json")
    data[start:start + 8] = b"\xff" * 8
    return bytes(data)


async def test_damaged_packages_neither_break_import_nor_startup(brand, sessionmaker, tmp_path):
    with pytest.raises(InvalidBrand, match="不是品牌包"):
        unpack(damaged())
    for data in (damaged(), archive({"format": 1, "name": "星\0河"}), archive({"format": 1, "persona": "你是\0小星"})):
        (tmp_path / "brand.zip").write_bytes(data)
        await seed_from(tmp_path, sessionmaker)
    assert (await brand.brand()).name == DEFAULT_NAME


async def test_a_package_with_a_bad_logo_changes_nothing(brand):
    await fill(brand, name="星河智能")
    bad = unpack(archive({"format": 1, "name": "别的", "logo": "l"}, l=b"<svg onload='x()'></svg>"))
    with pytest.raises(InvalidBrand, match="脚本"):
        await brand.replace("admin", bad)
    assert (await brand.brand()).name == "星河智能"


async def test_first_start_uses_the_package_in_the_deploy_folder_only_when_nothing_was_set(brand, sessionmaker, tmp_path):
    await seed_from(None, sessionmaker)
    await seed_from(tmp_path / "missing", sessionmaker)
    await seed_from(tmp_path, sessionmaker)
    (tmp_path / "brand.zip").write_bytes(b"broken")
    await seed_from(tmp_path, sessionmaker)
    assert (await brand.brand()).name == DEFAULT_NAME, "放错了文件不挡启动"

    (tmp_path / "brand.zip").write_bytes(pack(BrandContent(name="星河智能", theme="blue", persona="你是小星", logo=PNG)))
    await seed_from(tmp_path, sessionmaker)
    assert (await brand.brand()).name == "星河智能" and await brand.logo() == (PNG, "image/png")
    await fill(brand)
    await seed_from(tmp_path, sessionmaker)
    assert (await brand.brand()).name == DEFAULT_NAME, "页面上改过（清空也算）以后不再套用"


async def test_system_info_is_admin_only(client):
    async with client:
        assert (await client.get("/api/system/info", headers={"x-user": "u2"})).status_code == 403
        info = (await client.get("/api/system/info", headers=ADMIN)).json()
        assert info == {"knowwork": "1.0.0", "dsh": "0.2.1-rc.2", "database": None,
                        "license": "没有安装授权，只启用开源功能", "extensions": []}
