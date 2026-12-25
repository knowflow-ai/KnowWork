"""读厂商的模型列表：各家格式、读不到时给原因（不带上游原文），只给系统管理员、密钥只发给厂商。"""

import asyncio

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.models import listing
from knowwork_server.models.api import build_router
from knowwork_server.models.listing import ListedModel, list_upstream_models, parse_listing

from .test_api import KEY, SYS, as_, principal

pytestmark = pytest.mark.anyio


def test_parses_the_formats_in_use():
    assert parse_listing({"data": [
        {"id": "qwen3", "max_model_len": 131072},                                         # vLLM
        {"id": "a/b", "context_length": 200000, "top_provider": {"max_completion_tokens": 8192}},
        {"id": "plain"}, {"id": "plain", "context_length": 1}, {"id": ""}, {"name": "没有 id"}, "坏的", {"id": 5},
        {"id": "x" * 201}, {"id": "odd", "context_length": True, "max_tokens": -1},
    ]}) == (ListedModel("a/b", 200000, 8192), ListedModel("odd"), ListedModel("plain"), ListedModel("qwen3", 131072))
    assert parse_listing({"models": {"alias": {"id": "real", "limit": {"context": 8, "output": 4}}, "版本": 1}}) \
        == (ListedModel("alias", 8, 4),)
    for body in ({}, [], None, {"data": None}, {"models": []}):
        assert parse_listing(body) is None


async def _list(handler):
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        return await list_upstream_models(http, "https://api.example/v1", KEY)


def _raise(error):
    def handler(_):
        raise error
    return handler


@pytest.mark.parametrize(("handler", "message"), [
    (lambda _: httpx.Response(401, text=f"bad key {KEY}"), "鉴权失败，请检查厂商的 API Key"),
    (lambda _: httpx.Response(404), "这个服务没有提供模型列表"),
    (lambda _: httpx.Response(500), "上游返回错误（HTTP 500）"),
    (lambda _: httpx.Response(302, headers={"location": "http://10.0.0.1/"}), "上游返回错误（HTTP 302）"),
    (lambda _: httpx.Response(200, text="<html>"), "返回的不是模型列表"),
    (lambda _: httpx.Response(200, json={"data": []}), "这个服务没有列出任何模型"),
    (_raise(httpx.ConnectError("refused 10.0.0.4")), "无法连接到 API 地址"),
    (_raise(httpx.ReadTimeout("slow")), "连接超时"),
])
async def test_failures_say_why_without_upstream_text(handler, message):
    result = await _list(handler)
    assert (result.ok, result.message, result.models) == (False, message, ())


async def test_a_reply_that_drips_forever_is_cut_off():
    async def drip():
        while True:
            yield b" "
            await asyncio.sleep(0.01)

    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, content=drip()))) as http:
        assert (await list_upstream_models(http, "https://api.example/v1", KEY, timeout=0.1)).message == "连接超时"


async def test_oversized_reply_is_refused(monkeypatch):
    monkeypatch.setattr(listing, "MAX_RESPONSE_BYTES", 10)
    assert (await _list(lambda _: httpx.Response(200, json={"data": [{"id": "model"}]}))).message == "返回的模型列表过大"


async def test_endpoint_uses_the_saved_key_and_is_for_system_admins(models, access):
    seen = []

    def upstream(request: httpx.Request):
        seen.append((str(request.url), request.headers.get("authorization")))
        return httpx.Response(200, json={"data": [{"id": "deepseek-chat"}]})

    app = FastAPI()
    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as outgoing:
        app.include_router(build_router(models.catalog, models.recorder, access, principal, outgoing))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as http:
            provider = (await http.post(f"{SYS}/model-providers", headers=as_("root"), json={
                "name": "DS", "base_url": "https://api.example/v1/", "api_key": KEY})).json()
            path = f"{SYS}/model-providers/{provider['id']}/models"
            assert (await http.get(path, headers=as_("alice"))).status_code == 403 and seen == []
            response = await http.get(path, headers=as_("root"))
            assert (await http.get(f"{SYS}/model-providers/mp_none/models", headers=as_("root"))).status_code == 404
    assert response.json() == {"ok": True, "message": "", "models": [
        {"name": "deepseek-chat", "context_length": None, "max_output_tokens": None}]}
    assert seen == [("https://api.example/v1/models", f"Bearer {KEY}")] and KEY not in response.text
