"""原生应用（桌面端等）用到的公开入口：只在扩展登记了原生应用时才挂，开源部署不多一个路由（可选服务零影响）。"""

import secrets

import httpx
import pytest

from knowwork_server.app import build_runtime, create_public_app
from knowwork_server.config import Settings
from knowwork_server.extensions.license import NO_LICENSE
from knowwork_server.extensions.loader import Extensions
from knowwork_server.identity.oauth_clients import OAuthClient

pytestmark = pytest.mark.anyio

PUBLIC_MODEL = "/api/model/v1/chat/completions"
PUBLIC_TOOLS = "/api/extensions/tools/list"
PUBLIC_SKILLS = "/api/extensions/skills/catalog"
PUBLIC_CONTENT_SAFETY = "/api/extensions/content-safety/policy"
PUBLIC_PLUGIN_DATA = "/api/extensions/plugin-data/get"
PUBLIC_PLUGIN_UPLOADS = "/api/extensions/plugin-uploads"


class NativeAppExtension:
    name = "native-app"
    license_module = None
    model_modules: tuple[str, ...] = ()
    rls_tables: tuple[str, ...] = ()
    migrations = None
    context = None

    def setup_api(self, ctx):
        self.context = ctx
        ctx.oauth_clients.register(OAuthClient(client_id="kw-app", name="应用", redirect_path="/callback"))
        return []

    def setup_worker(self, ctx):
        return None

    async def start(self):
        return None

    async def aclose(self):
        return None


def settings() -> Settings:
    return Settings(database_url="postgresql+asyncpg://x@127.0.0.1:1/x", master_key=secrets.token_hex(32),
                    host_token="h" * 32)


async def entry_status(runtime, path: str) -> int:
    """不带令牌调一次公开入口：挂了回 401（令牌不对），没挂回 404。"""
    transport = httpx.ASGITransport(app=create_public_app(runtime))
    async with httpx.AsyncClient(transport=transport, base_url="http://kw") as client:
        if path == PUBLIC_MODEL:
            response = await client.post(path, json={"messages": [{"role": "user", "content": "hi"}]})
        elif path == PUBLIC_PLUGIN_DATA:
            response = await client.post(path, json={"plugin": "notes", "key": "k"})
        else:
            response = await client.get(path)
    return response.status_code


async def test_without_native_apps_nothing_extra_is_mounted():
    # 明确不带扩展：装了扩展的环境里，本机已安装的扩展会登记自己的原生应用，就不是「没有原生应用」了
    runtime = build_runtime(settings(), extensions=Extensions(license=NO_LICENSE, installed=(), active=()))
    assert await entry_status(runtime, PUBLIC_MODEL) == 404
    assert await entry_status(runtime, PUBLIC_TOOLS) == 404
    assert await entry_status(runtime, PUBLIC_SKILLS) == 404
    assert await entry_status(runtime, PUBLIC_CONTENT_SAFETY) == 404
    assert await entry_status(runtime, PUBLIC_PLUGIN_DATA) == 404
    assert await entry_status(runtime, PUBLIC_PLUGIN_UPLOADS) == 404
    assert runtime.identity.oauth_exchangers.get("model") is None


async def test_a_registered_native_app_gets_the_public_entries_and_the_model_audience():
    extension = NativeAppExtension()
    runtime = build_runtime(settings(), extensions=Extensions(license=NO_LICENSE, installed=(extension,),
                                                              active=(extension,)))
    assert await entry_status(runtime, PUBLIC_MODEL) == 401
    assert await entry_status(runtime, PUBLIC_TOOLS) == 401
    assert await entry_status(runtime, PUBLIC_SKILLS) == 401
    assert await entry_status(runtime, PUBLIC_CONTENT_SAFETY) == 401, "本机宿主送文字来查敏感词的公开入口"
    assert await entry_status(runtime, PUBLIC_PLUGIN_DATA) == 401, "本机宿主里的插件存取插件数据的公开入口"
    assert await entry_status(runtime, PUBLIC_PLUGIN_UPLOADS) == 401, "本机对话的创造模式替用户装个人插件的公开入口"
    assert runtime.identity.oauth_exchangers.get("model") is not None


async def test_extensions_can_add_audiences_and_issue_callback_tokens_for_device_sessions():
    """本机会话回调业务服务的令牌由扩展换（它管本机会话的记录与归属）：开源给登记受众的地方和按受众签令牌的函数，
    工具与技能是同一套。"""
    extension = NativeAppExtension()
    runtime = build_runtime(settings(), extensions=Extensions(license=NO_LICENSE, installed=(extension,),
                                                              active=(extension,)))
    assert extension.context.oauth_exchangers is runtime.identity.oauth_exchangers
    assert set(extension.context.device_tokens) == {"tools", "skills"}
    issued = await extension.context.device_tokens["skills"]("ws1", "c_1", "u1")
    assert runtime.skills.delivery._signer.verify(issued.token).session_id == "c_1"
    assert issued.expires_in == runtime.skills.delivery.token_ttl_seconds
    assert extension.context.device_conversations is not None


async def test_extensions_issue_plugin_data_tokens_by_space_and_person():
    """插件数据按「空间 + 人」存：本机宿主里的插件按它从哪个空间同步来的换那个空间的令牌（扩展判能不能换）。"""
    from knowwork_server.plugins.data import PLUGIN_DATA_AUDIENCE

    extension = NativeAppExtension()
    runtime = build_runtime(settings(), extensions=Extensions(license=NO_LICENSE, installed=(extension,),
                                                              active=(extension,)))
    assert set(extension.context.person_tokens) == {PLUGIN_DATA_AUDIENCE}
    issued = await extension.context.person_tokens[PLUGIN_DATA_AUDIENCE]("ws1", "u1")
    claims = runtime.signer.verify(issued.token, audience=PLUGIN_DATA_AUDIENCE)
    assert (claims.owner.workspace_id, claims.owner.user_id) == ("ws1", "u1")
    assert issued.expires_in == runtime.settings.model_token_ttl_seconds
