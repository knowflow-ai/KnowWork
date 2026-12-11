"""文档解析的部署方式：内置的是自己部署的 MinerU，扩展可以登记别的（地址固定、只填令牌）。

登记了才能选；登记的要有令牌；换部署方式时原来的令牌清掉（不能把一家的令牌发给另一家）；登记它的扩展没启用时
当作没配；测试连接只用同一种部署方式下存的令牌；客户端按登记的方式造，连接按令牌复用。"""

from dataclasses import dataclass, field

import httpx
import pytest
from fastapi import FastAPI, HTTPException, Request

from knowwork_server.attachments.mineru import GatedMinerU, MinerUOptions, MinerUProvider
from knowwork_server.attachments.settings import AttachmentSettings
from knowwork_server.auth.principal import Principal
from knowwork_server.docparse import (
    DocumentParsers,
    ParserError,
    ParserKind,
    ParserKinds,
    ParserSave,
    ParserTest,
    build_router,
)

from .conftest import MASTER_KEY

pytestmark = pytest.mark.anyio


@dataclass
class FakeConnection:
    token: str
    closed: bool = False
    options: list[MinerUOptions] = field(default_factory=list)

    def client(self, options: MinerUOptions):
        self.options.append(options)
        return ("client-of", self.token, options.lang)

    async def aclose(self) -> None:
        self.closed = True


@dataclass
class FakeCloud:
    connections: list[FakeConnection] = field(default_factory=list)
    probed: list[str] = field(default_factory=list)

    def kind(self) -> ParserKind:
        return ParserKind(kind="cloud_x", label="某在线解析", base_url="https://parse.example.com",
                          connect=self.connect, probe=self.probe, notice="文件会上传到 parse.example.com",
                          token_help="在对方的管理页申请")

    def connect(self, token: str, transport) -> FakeConnection:
        connection = FakeConnection(token)
        self.connections.append(connection)
        return connection

    async def probe(self, token: str) -> tuple[bool, str]:
        self.probed.append(token)
        return token == "good-token-1234", "令牌对" if token == "good-token-1234" else "令牌不对"


def registered(cloud: FakeCloud) -> ParserKinds:
    kinds = ParserKinds()
    kinds.add(cloud.kind())
    return kinds


async def test_only_the_built_in_kind_until_an_extension_registers_one(sessionmaker, access):
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings())
    assert [k.kind for k in (await parsers.view()).kinds] == ["mineru"]
    with pytest.raises(ParserError, match="部署方式"):
        await parsers.save("root", ParserSave(kind="cloud_x", api_key="good-token-1234"))

    cloud = FakeCloud()
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=registered(cloud))
    kinds = (await parsers.view()).kinds
    assert [(k.kind, k.fixed_url) for k in kinds] == [("mineru", False), ("cloud_x", True)]
    assert kinds[1].notice == "文件会上传到 parse.example.com"


async def test_a_registered_kind_has_a_fixed_address_and_needs_a_token(sessionmaker, access):
    cloud = FakeCloud()
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=registered(cloud))
    with pytest.raises(ParserError, match="Token"):
        await parsers.save("root", ParserSave(kind="cloud_x"))
    view = await parsers.save("root", ParserSave(kind="cloud_x", base_url="http://ignored:1",
                                                 api_key="good-token-1234", lang="en", max_concurrency=5))
    assert (view.kind, view.available, view.base_url, view.api_key_last4) == \
        ("cloud_x", True, "https://parse.example.com", "1234")
    config = await parsers.current("ws1")
    assert (config.kind, config.base_url, config.api_key, config.lang, config.max_concurrency) == \
        ("cloud_x", "https://parse.example.com", "good-token-1234", "en", 5)
    await parsers.save("root", ParserSave(kind="cloud_x", lang="ch"))
    assert (await parsers.view()).api_key_last4 == "1234", "同一种部署方式、没传令牌时沿用原来的"


async def test_turning_parsing_off_does_not_need_a_token(sessionmaker, access):
    cloud = FakeCloud()
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=registered(cloud))
    view = await parsers.save("root", ParserSave(kind="cloud_x", enabled=False))
    assert (view.kind, view.enabled, view.api_key_set) == ("cloud_x", False, False)
    assert await parsers.current("ws1") is None


async def test_switching_kinds_drops_the_old_token(sessionmaker, access):
    cloud = FakeCloud()
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=registered(cloud))
    await parsers.save("root", ParserSave(kind="cloud_x", api_key="good-token-1234"))
    view = await parsers.save("root", ParserSave(base_url="http://mineru:8000"))
    assert (view.kind, view.api_key_set) == ("mineru", False), "在线服务的令牌不能当成网关令牌发给自己部署的 MinerU"
    assert (await parsers.current("ws1")).api_key is None
    with pytest.raises(ParserError, match="Token"):
        await parsers.save("root", ParserSave(kind="cloud_x"))


async def test_a_kind_whose_extension_is_off_counts_as_not_configured(sessionmaker, access):
    cloud = FakeCloud()
    await DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=registered(cloud)).save(
        "root", ParserSave(kind="cloud_x", api_key="good-token-1234"))
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(mineru_base_url="http://env:8000"))
    assert await parsers.current("ws1") is None, "界面里存的是用不了的部署方式：不退回环境变量，也不乱连"
    view = await parsers.view()
    assert (view.kind, view.available) == ("cloud_x", False)


async def test_probe_uses_the_token_saved_for_the_same_kind_only(sessionmaker, access):
    cloud = FakeCloud()
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=registered(cloud))
    result = await parsers.probe(ParserTest(kind="cloud_x"))
    assert (result.ok, cloud.probed) == (False, []), "没填也没存过令牌，不去测"
    assert "Token" in result.message
    await parsers.save("root", ParserSave(kind="cloud_x", api_key="good-token-1234"))
    assert (await parsers.probe(ParserTest(kind="cloud_x"))).ok
    assert not (await parsers.probe(ParserTest(kind="cloud_x", api_key="bad-token"))).ok
    assert cloud.probed == ["good-token-1234", "bad-token"]

    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers.get("authorization"))
        return httpx.Response(200, json={"paths": {"/tasks": {}}})

    mixed = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=registered(cloud),
                            http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    assert (await mixed.probe(ParserTest(base_url="http://mineru:8000"))).ok
    assert seen == [None], "测自己部署的 MinerU 时不带在线服务的令牌"


async def test_provider_builds_clients_from_the_registered_kind(sessionmaker, access):
    cloud = FakeCloud()
    kinds = registered(cloud)
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=kinds)
    await parsers.save("root", ParserSave(kind="cloud_x", api_key="good-token-1234", lang="en"))
    provider = MinerUProvider(parsers, kinds=kinds)
    assert await provider.get("ws1", MinerUOptions(lang="ch")) == ("client-of", "good-token-1234", "en")
    assert await provider.get("ws2", MinerUOptions()) == ("client-of", "good-token-1234", "en")
    assert len(cloud.connections) == 1, "同一个令牌复用一个连接"

    class Gate:
        def hold(self, name, limit):
            raise AssertionError("这里只看包没包闸门")

    gated = await MinerUProvider(parsers, Gate(), kinds=kinds).get("ws1", MinerUOptions())
    assert isinstance(gated, GatedMinerU)
    await provider.aclose()
    assert cloud.connections[0].closed
    assert await MinerUProvider(parsers).get("ws1", MinerUOptions()) is None, "没拿到登记表时当作没配"


async def test_kinds_are_validated_when_registered():
    kinds, cloud = ParserKinds(), FakeCloud()
    kinds.add(cloud.kind())
    with pytest.raises(ValueError, match="重复"):
        kinds.add(cloud.kind())
    for bad in ("mineru", "Bad-Kind", "x" * 17):
        with pytest.raises(ValueError):
            kinds.add(ParserKind(kind=bad, label="x", base_url="https://x", connect=cloud.connect, probe=cloud.probe))


async def fake_principal(request: Request) -> Principal:
    user = request.headers.get("x-user")
    if not user:
        raise HTTPException(status_code=401)
    return Principal(user_id=user, auth_method="session", scopes=None)


async def test_api_saves_and_reports_kinds(sessionmaker, access):
    cloud = FakeCloud()
    parsers = DocumentParsers(sessionmaker, MASTER_KEY, AttachmentSettings(), kinds=registered(cloud))
    app = FastAPI()
    app.include_router(build_router(parsers, access, fake_principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t",
                                 headers={"x-user": "root"}) as http:
        bad = await http.put("/api/system/document-parser", json={"kind": "cloud_x"})
        assert bad.status_code == 422 and "Token" in bad.json()["detail"]
        saved = await http.put("/api/system/document-parser", json={"kind": "cloud_x", "api_key": "good-token-1234"})
        assert saved.status_code == 200 and saved.json()["kind"] == "cloud_x"
        body = (await http.get("/api/system/document-parser")).json()
        assert [k["kind"] for k in body["kinds"]] == ["mineru", "cloud_x"] and body["available"] is True
        probe = await http.post("/api/system/document-parser/test", json={"kind": "cloud_x"})
        assert probe.json()["ok"] is True
