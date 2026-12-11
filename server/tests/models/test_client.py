"""内部模型客户端：按别名与能力取路由，嵌入分批且按顺序，重排认两种返回格式，看图走对话接口；
失败分可重试与不可重试，提示里不带上游原文与密钥；后台与交互各有并发额度。"""

import asyncio
import json

import httpx
import pytest

from knowwork_server.models.client import ModelCallError, ModelClient, Slots
from knowwork_server.models.schemas import ModelCreate, ModelUpdate, ProviderCreate

pytestmark = pytest.mark.anyio
KEY = "sk-provider-secret-key"


class Upstream:
    def __init__(self, handler):
        self.handler, self.requests = handler, []

    def __call__(self, request: httpx.Request):
        body = json.loads(request.content)
        self.requests.append({"path": request.url.path, "auth": request.headers.get("authorization"), "body": body})
        return self.handler(request.url.path, body)


async def setup(catalog):
    provider = await catalog.create_provider("root", ProviderCreate(name="硅基", base_url="https://up/v1",
                                                                          api_key=KEY))
    for alias, name, capabilities in (("emb", "bge-m3", ["embedding"]), ("rr", "bge-reranker", ["rerank"]),
                                      ("vl", "qwen-vl", ["chat", "vision"]), ("chat", "ds", ["chat"])):
        await catalog.create_model("root", ModelCreate(provider_id=provider.id, alias=alias, name=name,
                                                             capabilities=capabilities))


def client(catalog, handler, slots=None):
    upstream = Upstream(handler)
    return ModelClient(catalog, httpx.AsyncClient(transport=httpx.MockTransport(upstream)), slots or Slots()), upstream


def embeddings(path, body):
    data = [{"index": i, "embedding": [float(i), float(len(text))]} for i, text in enumerate(body["input"])]
    return httpx.Response(200, json={"data": list(reversed(data))})  # 故意乱序


async def test_embeddings_are_batched_and_kept_in_order(catalog):
    await setup(catalog)
    models, upstream = client(catalog, embeddings)
    texts = [f"第{i}段" for i in range(70)]
    vectors = await models.embed("ws1", "emb", texts)
    assert [v[0] for v in vectors] == [float(i % 32) for i in range(70)], "每批内按 index 排回原顺序"
    assert [len(r["body"]["input"]) for r in upstream.requests] == [32, 32, 6]
    assert upstream.requests[0]["auth"] == f"Bearer {KEY}" and upstream.requests[0]["body"]["model"] == "bge-m3"


async def test_input_limit_is_the_context_length_of_the_embedding_model(catalog):
    await setup(catalog)
    provider = (await catalog.list_providers("root"))[0]
    await catalog.create_model("root", ModelCreate(provider_id=provider.id, alias="emb-zh", name="bge-large-zh",
                                                         capabilities=["embedding"], context_length=512))
    models, _ = client(catalog, embeddings)
    assert await models.input_limit("ws1", "emb-zh") == 512
    assert await models.input_limit("ws1", "emb") is None, "没填就是不知道"
    with pytest.raises(ModelCallError) as caught:
        await models.input_limit("ws1", "chat")
    assert not caught.value.retryable, "不是嵌入模型"


@pytest.mark.parametrize("payload", [
    {"results": [{"index": 1, "relevance_score": 0.2}, {"index": 0, "relevance_score": 0.9}]},
    [{"index": 0, "score": 0.9}, {"index": 1, "score": 0.2}],
])
async def test_rerank_understands_both_response_shapes(catalog, payload):
    await setup(catalog)
    models, upstream = client(catalog, lambda path, body: httpx.Response(200, json=payload))
    assert await models.rerank("ws1", "rr", "付款期限", ["30 天", "无关"]) == [0.9, 0.2]
    assert upstream.requests[0]["path"] == "/v1/rerank"
    assert await models.rerank("ws1", "rr", "q", []) == [], "没有文档不发请求"


async def test_image_description_goes_through_chat_completions(catalog):
    await setup(catalog)
    reply = {"choices": [{"message": {"content": "一张付款流程图"}}]}
    models, upstream = client(catalog, lambda path, body: httpx.Response(200, json=reply))
    assert await models.describe_image("ws1", "vl", b"\x89PNG", "image/png", "描述这张图") == "一张付款流程图"
    content = upstream.requests[0]["body"]["messages"][0]["content"]
    assert content[1]["image_url"]["url"].startswith("data:image/png;base64,")


def answered(path, body):
    return httpx.Response(200, json={"choices": [{"message": {"content": "好"}}]})


async def chat_model(catalog, **settings):
    """「chat」这个模型改成给定的设置（思考、上下文长度、最大输出）"""
    [chat] = [m for m in await catalog.list_models("root") if m.alias == "chat"]
    await catalog.update_model("root", chat.id, ModelUpdate(**settings))


@pytest.mark.parametrize("thinking", ["on", "off"])
async def test_background_chat_turns_thinking_off_when_the_model_has_a_thinking_setting(catalog, thinking):
    """后台的判断、抽取、归类不用思考（2026-12-10：默认模型开着思考时，思考把输出额度吃光、正文为空，「答上没有」的
    判断每一批都失败）。管理员给模型设了思考开或关，说明这家服务认这个开关：后台调用一律关掉；对话不受影响（走网关）。"""
    await setup(catalog)
    await chat_model(catalog, thinking=thinking)
    models, upstream = client(catalog, answered)
    assert await models.chat("ws1", "chat", [{"role": "user", "content": "打个标签"}]) == "好"
    assert upstream.requests[0]["body"]["chat_template_kwargs"] == {"enable_thinking": False}


async def test_background_chat_leaves_thinking_alone_when_the_model_has_no_setting(catalog):
    """没设过思考的不带开关：有的服务不认这个字段，强行带上会把原来能用的调用弄坏"""
    await setup(catalog)
    models, upstream = client(catalog, answered)
    await models.chat("ws1", "chat", [{"role": "user", "content": "打个标签"}])
    assert "chat_template_kwargs" not in upstream.requests[0]["body"]


async def test_background_chat_takes_the_models_max_output_unless_the_caller_asks_for_less(catalog):
    """输出上限不在各处写死（原来 1500、1024 这类小数只算了答案没算思考）：用管理员给模型填的最大输出；调用方明确要了
    上限的（转发外部请求）收紧到它；模型没填、调用方也没要，就不带，由服务按自己的上限"""
    await setup(catalog)
    models, upstream = client(catalog, answered)
    message = [{"role": "user", "content": "判断"}]
    await models.chat("ws1", "chat", message)
    await chat_model(catalog, max_output_tokens=32768)
    await models.chat("ws1", "chat", message)
    await models.chat("ws1", "chat", message, max_tokens=4096)
    await models.chat("ws1", "chat", message, max_tokens=65536)
    assert "max_tokens" not in upstream.requests[0]["body"]
    assert [r["body"]["max_tokens"] for r in upstream.requests[1:]] == [32768, 4096, 32768]


async def test_background_chat_leaves_room_for_the_prompt_within_the_context(catalog):
    """管理员把最大输出填得和上下文一样长时，「提示词 + 输出」会超过上下文被服务拒绝：给提示词留出位置（粗估，宁多勿少）"""
    await setup(catalog)
    await chat_model(catalog, context_length=8192, max_output_tokens=8192)
    models, upstream = client(catalog, answered)
    await models.chat("ws1", "chat", [{"role": "user", "content": "字" * 3000}])
    limit = upstream.requests[0]["body"]["max_tokens"]
    assert 0 < limit < 8192 - 3000, limit


async def test_an_answer_lost_to_thinking_says_so(catalog):
    """思考把额度用光、正文为空（结束原因 length）：报说得清的错，不笼统地说「无法识别」"""
    await setup(catalog)
    lost = {"choices": [{"finish_reason": "length", "message": {"content": None, "reasoning_content": "想" * 99}}]}
    models, _ = client(catalog, lambda path, body: httpx.Response(200, json=lost))
    with pytest.raises(ModelCallError) as caught:
        await models.chat("ws1", "chat", [{"role": "user", "content": "判断"}])
    assert caught.value.code == "model_output_exhausted" and not caught.value.retryable
    assert "思考" in caught.value.message and "最大输出" in caught.value.message


async def test_chat_passes_the_requested_output_format_and_nothing_by_default(catalog):
    """要结构化输出的调用方（扩展部署的抽取服务）可以带 response_format；不带时请求里没有这一项。"""
    await setup(catalog)
    models, upstream = client(catalog, lambda path, body: httpx.Response(200, json={
        "choices": [{"message": {"content": "{}"}}]}))
    await models.chat("ws1", "chat", [{"role": "user", "content": "抽事件"}], response_format={"type": "json_object"})
    await models.chat("ws1", "chat", [{"role": "user", "content": "打个标签"}])
    assert upstream.requests[0]["body"]["response_format"] == {"type": "json_object"}
    assert "response_format" not in upstream.requests[1]["body"]


async def test_models_must_exist_be_enabled_and_carry_the_capability(catalog):
    await setup(catalog)
    models, upstream = client(catalog, embeddings)
    for alias, call in (("rr", models.embed("ws1", "rr", ["x"])), ("nope", models.embed("ws1", "nope", ["x"])),
                        ("chat", models.describe_image("ws1", "chat", b"x", "image/png", "p"))):
        with pytest.raises(ModelCallError) as caught:
            await call
        assert (caught.value.code, caught.value.retryable) == ("model_not_configured", False), alias
    assert upstream.requests == [], "不回退到别的模型"


@pytest.mark.parametrize(("response", "code", "retryable"), [
    (httpx.Response(401, text=f"bad key {KEY}"), "model_auth", False),
    (httpx.Response(429, text="slow down"), "model_rate_limited", True),
    (httpx.Response(503, text="/var/internal"), "model_unavailable", True),
    (httpx.Response(200, json={"data": []}), "model_bad_response", False),
    (httpx.Response(200, text="<html>"), "model_bad_response", False),
])
async def test_failures_are_classified_without_upstream_details(catalog, response, code, retryable):
    await setup(catalog)
    models, _ = client(catalog, lambda path, body: response)
    with pytest.raises(ModelCallError) as caught:
        await models.embed("ws1", "emb", ["x"])
    assert (caught.value.code, caught.value.retryable) == (code, retryable)
    assert KEY not in caught.value.message and "/var" not in caught.value.message


async def test_timeouts_and_connection_errors_are_retryable(catalog):
    await setup(catalog)

    def boom(path, body):
        raise httpx.ReadTimeout("slow")

    models, _ = client(catalog, boom)
    with pytest.raises(ModelCallError) as caught:
        await models.rerank("ws1", "rr", "q", ["a"])
    assert (caught.value.code, caught.value.retryable) == ("model_timeout", True)


async def test_background_calls_cannot_take_interactive_slots(catalog):
    await setup(catalog)
    gate = asyncio.Event()
    running = {"background": 0, "peak": 0}

    async def slow(request: httpx.Request):
        body = json.loads(request.content)
        if request.url.path.endswith("/embeddings"):
            running["background"] += 1
            running["peak"] = max(running["peak"], running["background"])
            await gate.wait()
            running["background"] -= 1
            return embeddings("/embeddings", body)
        return httpx.Response(200, json={"results": [{"index": 0, "relevance_score": 1.0}]})

    models = ModelClient(catalog, httpx.AsyncClient(transport=httpx.MockTransport(slow)),
                         Slots(background=2, interactive=2))
    batch = [asyncio.create_task(models.embed("ws1", "emb", ["x"])) for _ in range(5)]
    # 每次调用先查模型目录，机器忙时要多等一会儿才走到发请求：等到两个在跑，再多等一下确认不会超过两个
    for _ in range(200):
        if running["peak"] >= 2:
            break
        await asyncio.sleep(0.01)
    await asyncio.sleep(0.05)
    assert running["peak"] == 2, "后台只占两份额度"
    assert await asyncio.wait_for(models.rerank("ws1", "rr", "q", ["a"]), 2) == [1.0], "交互调用不被批量任务堵住"
    gate.set()
    await asyncio.gather(*batch)
