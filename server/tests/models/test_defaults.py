"""默认模型（管理 → 模型 → 默认模型）：对话默认模型、后台任务模型由系统管理员在页面上选，不再靠别名约定。
- 对话默认：选了且能用（模型、厂商都启用，是对话模型）就是它；没选、停用了、删了，退回原来的规则（别名叫 default 的，
  没有就用最早添加、已启用的对话模型）。宿主请求 default、输入框标默认、能力查询都跟着它；
- 后台任务：选了且能用就给出它的别名（AI 起草这类批量的活据此换模型），否则没有（跟对话默认一样）；
- 只有系统管理员能改，只能选对话模型；改了和改模型一样通知（推给宿主、别的进程作废快照）。"""

import pytest

from knowwork_server.models.errors import Denied, Invalid, NotFound
from knowwork_server.models.schemas import (
    Capability,
    ModelCreate,
    ModelDefaultsUpdate,
    ModelUpdate,
    ProviderCreate,
    ProviderUpdate,
)

pytestmark = pytest.mark.anyio


async def _provider(catalog, name="P"):
    return await catalog.create_provider("root", ProviderCreate(name=name, kind="deepseek",
                                                                base_url="https://api.example.com/v1", api_key="k"))


async def _model(catalog, provider_id, alias, *capabilities):
    caps = tuple(capabilities) or (Capability.CHAT,)
    return await catalog.create_model("root", ModelCreate(provider_id=provider_id, alias=alias, name=f"{alias}-up",
                                                          capabilities=caps))


async def test_a_picked_chat_default_wins_over_the_automatic_rule(catalog):
    provider = await _provider(catalog)
    await _model(catalog, provider.id, "first")
    picked = await _model(catalog, provider.id, "picked", Capability.CHAT, Capability.VISION)
    assert (await catalog.resolve("ws1", "default")).alias == "first", "没选：最早添加的"
    first = (await catalog.resolve("ws1", "default")).model_id
    assert await catalog.model_defaults("root") == {
        "chat": None, "background": None, "in_use": {"chat": first, "background": first}}, "没选也给出实际落到的"

    await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=picked.id))
    assert await catalog.model_defaults("root") == {
        "chat": picked.id, "background": None, "in_use": {"chat": picked.id, "background": picked.id}}
    assert (await catalog.resolve("ws1", "default")).alias == "picked"
    assert [m.alias for m in await catalog.chat_models() if m.default] == ["picked"], "输入框标的默认跟着换"
    assert await catalog.capabilities_of("ws1", None) == frozenset({"chat", "vision"}), "没选模型的一轮按它算能力"

    await _model(catalog, provider.id, "default")
    assert (await catalog.resolve("ws1", "default")).alias == "picked", "页面上选的优先于叫 default 的"


async def test_a_disabled_or_deleted_pick_falls_back_to_the_automatic_rule(catalog):
    provider = await _provider(catalog)
    await _model(catalog, provider.id, "first")
    picked = await _model(catalog, provider.id, "picked")
    await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=picked.id, background=picked.id))

    await catalog.update_model("root", picked.id, ModelUpdate(enabled=False))
    assert (await catalog.resolve("ws1", "default")).alias == "first", "停用了不让所有对话都失败，退回自动"
    assert await catalog.background_model() is None
    shown = await catalog.model_defaults("root")
    assert shown["chat"] == picked.id, "选择留着，页面上写「已停用」"
    assert shown["in_use"]["chat"] == shown["in_use"]["background"] != picked.id, "实际在用的是退回去的那个"

    await catalog.update_model("root", picked.id, ModelUpdate(enabled=True))
    await catalog.update_provider("root", provider.id, ProviderUpdate(enabled=False))
    await _model(catalog, (await _provider(catalog, "Q")).id, "other")
    assert (await catalog.resolve("ws1", "default")).alias == "other", "厂商停用了同样退回"

    await catalog.update_provider("root", provider.id, ProviderUpdate(enabled=True))
    await catalog.delete_model("root", picked.id)
    shown = await catalog.model_defaults("root")
    assert (shown["chat"], shown["background"]) == (None, None), "删了模型，选择跟着清掉"


async def test_the_background_model_is_given_only_when_picked(catalog):
    provider = await _provider(catalog)
    small = await _model(catalog, provider.id, "small")
    assert await catalog.background_model() is None, "没选：跟对话默认一样，不换"
    await catalog.set_model_defaults("root", ModelDefaultsUpdate(background=small.id))
    assert await catalog.background_model() == "small"
    assert [m.alias for m in await catalog.chat_models() if m.background] == ["small"], "随清单标给宿主，起标题用它"
    assert (await catalog.resolve("ws1", "default")).alias == "small", "对话默认还是自动规则（这里正好是它）"
    await catalog.update_model("root", small.id, ModelUpdate(alias="tiny"))
    assert await catalog.background_model() == "tiny", "按模型记，改了别名照样认"
    await catalog.set_model_defaults("root", ModelDefaultsUpdate(background=None))
    assert await catalog.background_model() is None
    assert not any(m.background for m in await catalog.chat_models())


async def test_only_system_admins_pick_and_only_chat_models_can_be_picked(catalog):
    provider = await _provider(catalog)
    chat = await _model(catalog, provider.id, "chat")
    vector = await _model(catalog, provider.id, "vec", Capability.EMBEDDING)
    with pytest.raises(Denied):
        await catalog.set_model_defaults("bob", ModelDefaultsUpdate(chat=chat.id)), "空间管理员不是系统管理员"
    with pytest.raises(Denied):
        await catalog.model_defaults("bob")
    with pytest.raises(Invalid):
        await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=vector.id))
    with pytest.raises(NotFound):
        await catalog.set_model_defaults("root", ModelDefaultsUpdate(background="md_missing"))
    await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=chat.id))
    await catalog.set_model_defaults("root", ModelDefaultsUpdate(background=chat.id))
    shown = await catalog.model_defaults("root")
    assert (shown["chat"], shown["background"]) == (chat.id, chat.id), "只改带了的那一项"


async def test_picking_notifies_like_changing_a_model(catalog):
    provider = await _provider(catalog)
    chat = await _model(catalog, provider.id, "chat")
    changes = []
    catalog.on_change(lambda: changes.append(1))
    await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=chat.id))
    assert changes == [1], "默认模型换了要重推给宿主（宿主按它标默认）"


async def test_a_model_named_default_is_shadowed_once_another_is_picked(catalog):
    """请求名 default 落到选的对话默认上；别名正好叫 default 的那个就调不到了：不再列进输入框（宿主也不认它），
    用量按 default 计价时算在选的那个头上。"""
    provider = await _provider(catalog)
    named = await _model(catalog, provider.id, "default")
    picked = await _model(catalog, provider.id, "picked")
    assert [m.alias for m in await catalog.chat_models()] == ["default", "picked"], "自动时它就是默认，照常列"
    assert (await catalog.price_of("default"))[0] == named.id

    await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=picked.id))
    chats = await catalog.chat_models()
    assert [(m.alias, m.default) for m in chats] == [("picked", True)], "被遮住的不列，免得选了它用的却是 picked"
    assert (await catalog.price_of("default"))[0] == picked.id
    assert (await catalog.price_of("picked"))[0] == picked.id, "按自己的别名照常"

    await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=named.id))
    assert [m.alias for m in await catalog.chat_models()] == ["default", "picked"]


async def test_a_background_pick_that_is_shadowed_follows_the_chat_default(catalog):
    """后台任务选了别名叫 default 的那个、对话默认又选了别的：请求名 default 落不到它，只能跟对话默认一样。"""
    provider = await _provider(catalog)
    named = await _model(catalog, provider.id, "default")
    picked = await _model(catalog, provider.id, "picked")
    await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=picked.id, background=named.id))
    assert await catalog.background_model() is None
    assert (await catalog.model_defaults("root"))["in_use"] == {"chat": picked.id, "background": picked.id}
    await catalog.set_model_defaults("root", ModelDefaultsUpdate(chat=None))
    assert await catalog.background_model() is None, "它就是对话默认时，不换也是它"
    assert (await catalog.model_defaults("root"))["in_use"] == {"chat": named.id, "background": named.id}
