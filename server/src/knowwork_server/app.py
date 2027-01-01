"""应用装配：公开应用（对浏览器与 SDK）与内部应用（只给宿主回调）共用一个运行时容器。

部署时两个应用监听不同端口；内部端口只在容器内网，网关不转发。生产入口见 __main__.py。
"""

import asyncio
import logging
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from functools import partial
from zoneinfo import ZoneInfo

import httpx
from fastapi import APIRouter, Depends, FastAPI, Request
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker
from starlette.routing import Route
from starlette.types import ASGIApp

from .access.api import build_router as access_router
from .access.deps import require_system_admin
from .access.errors import Conflict as AccessConflict
from .access.members import PLATFORM_WORKSPACE_ID
from .access.service import AccessService
from .access.vocab import WORKSPACE_RESOURCE, Action
from .apidocs import install as install_api_docs
from .approvals import SessionGrants
from .artifacts import Artifacts, build_artifacts
from .artifacts.api import build_router as artifacts_router
from .artifacts.observer import ArtifactObserver
from .assistant import AssistantService, build_assistant_admin_router, build_my_assistant_router
from .attachments import Attachments, build_attachments
from .attachments.api import build_router as attachments_router
from .attachments.turns import TurnAttachments
from .audit import AUDIT_SCOPE, AuditModule, build_audit
from .audit import build_router as audit_router
from .auth.principal import Principal
from .channels import Channels, build_channels
from .channels import build_router as channels_router
from .channels import build_web_router as web_channel_router
from .channels.targets import ChannelTargets
from .config import Settings, derive_secret
from .content_safety import PUBLIC_PREFIX as PUBLIC_CONTENT_SAFETY_PREFIX
from .content_safety import ContentSafety, WordSources, build_content_safety
from .content_safety import build_router as content_safety_router
from .content_safety import internal_router as content_safety_internal_router
from .conversations.activation import build_activation_router
from .conversations.agent_scopes import AgentScopes, AgentScopeUnavailable
from .conversations.answer_modes import AnswerModes
from .conversations.api import build_answer_modes_router
from .conversations.api import build_router as conversation_router
from .conversations.background import LocalBackground, background_signer, build_background_router
from .conversations.device import DeviceConversations
from .conversations.event_errors import InvalidSequence, LostWriter, TailChanged
from .conversations.feedback import FeedbackStore
from .conversations.history_tools import MESSAGE_CHARS, READ_FRAMES, ConversationHistory, history_tools
from .conversations.listeners import Broadcaster
from .conversations.mention_api import MentionSources
from .conversations.mention_api import build_router as mention_router
from .conversations.mention_kinds import MentionKinds
from .conversations.models import Conversation
from .conversations.observers import fan_out
from .conversations.pump import EventPump
from .conversations.quota import QuotaPolicies
from .conversations.replay import EventFeed
from .conversations.runlog import last_requested_model
from .conversations.scopes import ConversationScopes
from .conversations.service import ConversationService, PluginMentionsOf
from .conversations.summaries import RunSummaries
from .conversations.titles import TitleObserver
from .conversations.tool_credentials import ToolCredentials, require_membership
from .conversations.transcripts import Transcripts
from .conversations.turn_context import TurnContextHook
from .conversations.turn_state import TurnStateHook
from .conversations.writer import BatchWriter
from .db.base import Base, in_workspace, make_engine, make_held_engine, make_sessionmaker, make_workspace_sessionmaker
from .db.migrate import migrate_for_settings
from .db.registry import load_all_models
from .debugview import DebugService, RunRecords, build_admin_router, build_debugview, build_run_records
from .debugview import build_router as debug_router
from .docparse import DocumentParsers
from .docparse import build_router as docparse_router
from .documents import ConversationFiles, PreviewService, WorkspaceBrowser
from .documents import build_router as documents_router
from .documents.editing import ConversationFileEditing
from .extensions import ApiContext, Extensions, installed_extensions
from .extensions.contract import DeviceTokenIssuer
from .extensions.runtime import RuntimeBackend, require_local_runtime
from .gateway.credential_rotation import CredentialRotator
from .gateway.model_gateway import MODEL_AUDIENCE, PUBLIC_PREFIX, fixed_upstream, router_from_settings
from .host_credentials import PURPOSE as HOST_CREDENTIALS_PURPOSE
from .host_credentials import build_host_credentials_router
from .host_storage import build_host_storage_router
from .hosts.assembly import trial_enabled
from .identity.accounts_api import build_accounts_router
from .identity.api import build_router as identity_router
from .identity.config import IdentityConfig, OidcConfig
from .identity.container import Identity, build_identity
from .identity.errors import Conflict as IdentityConflict
from .identity.im_identities import ImIdentities
from .identity.lookup import identity_lookup
from .identity.oauth_exchange import Exchanged
from .identity.providers import SECRET_PURPOSE as LOGIN_SECRET_PURPOSE
from .identity.providers_api import build_router as login_providers_router
from .insights import InsightsService, build_insights
from .insights import build_router as insights_router
from .jobs.admin import JobsAdmin
from .jobs.api import build_router as jobs_router
from .kernel.contract import AgentKernel, KnowledgeCatalog
from .kernel.host_client import HostKernel
from .kernel.tokens import TOOLS_AUDIENCE, TokenOwner, TokenSigner, derive_key, host_callback_signer
from .knowledge import KnowledgeModule, Pinned, TurnScope, build_knowledge
from .knowledge.answer_check import requeue_rated
from .knowledge.api import build_router as knowledge_router
from .knowledge.catalog import turn_catalog
from .knowledge.citation_api import build_router as citations_router
from .knowledge.citation_observer import CitationObserver
from .knowledge.cited import CitationNotifier
from .knowledge.crypto import SecretBox
from .knowledge.links import LinkSigner
from .knowledge.mcp_server import PATH as MCP_PATH
from .knowledge.mcp_server import knowledge_endpoint
from .knowledge.mentionables import mentionable_bases, mentionable_documents
from .knowledge.reader import KnowledgeReader
from .knowledge.reader_api import build_router as reader_router
from .knowledge.service import KnowledgeService
from .knowledge.tools import for_agent
from .mcp_endpoints import McpEndpoints, McpServer, endpoint_path
from .models import ModelCatalog, ModelClient, ModelsService, build_models_service
from .models.api import build_chat_models_router as chat_models_router
from .models.api import build_router as models_router
from .models.host_sync import HostModelSync, host_models_of
from .models.observer import UsageObserver
from .models.schemas import ChatModel
from .notifications import NotificationService, build_notifications_router
from .office import OfficeRuntime, author_names, build_office, office_backend
from .office.config import OfficeSettings
from .ops.health import build_router as health_router
from .ops.health import database_check, host_check, host_dsh_version
from .plugins import Plugins, build_plugins, plugin_denials
from .plugins import build_me_router as plugins_me_router
from .plugins import build_my_uploads_router as plugins_my_uploads_router
from .plugins import build_router as plugins_router
from .plugins import build_uploads_router as plugins_uploads_router
from .plugins.data import PLUGIN_DATA_AUDIENCE, PluginData, build_plugin_data_router, effective_names
from .plugins.data import PUBLIC_PREFIX as PUBLIC_PLUGIN_DATA_PREFIX
from .plugins.host_uploads import PUBLIC_PREFIX as PUBLIC_PLUGIN_UPLOADS_PREFIX
from .plugins.host_uploads import build_host_uploads_router
from .plugins.mentions import PresetMentions
from .plugins.models import TARGET_DEVICE
from .plugins.packages_api import build_packages_router
from .plugins.page_api import build_plugin_pages_router
from .plugins.page_service import PluginPages
from .plugins.records import Records
from .plugins.uploads import UploadService
from .principals import (
    KNOWLEDGE_SCOPE,
    MODELS_SCOPE,
    TOOLS_SCOPE,
    WORKSPACE_SCOPE,
    EmbedGuard,
    bound_principal,
    conversation_actor,
    knowledge_reader,
    path_workspace,
    place_new_user,
    scoped_member,
    scoped_principal,
    workspace_admin,
    workspace_member,
)
from .profile import AuthorizedToolRegistry, ProfileBindings, ToolClearance, build_profiles
from .profile.snapshot import ProfileUpload, RuntimeProfile
from .sandbox import EXECUTION_TOOLS, SandboxModule, SandboxSettings, build_sandbox
from .sandbox.egress import EGRESS_SECRET_PURPOSE, EGRESS_TOKEN_PURPOSE
from .sandbox.egress.rules_api import build_egress_router
from .sandbox.internal_api import build_internal_router as sandbox_internal_router
from .sandbox.unavailable import UnavailableSandbox
from .schedules import Schedules, build_schedules_router
from .setup import build_setup_service
from .setup.api import build_router as setup_router
from .setup.service import current_system_admin
from .sidebar_menu import SidebarMenuService
from .sidebar_menu import build_router as sidebar_menu_router
from .skills import Skills, build_skills
from .skills import build_layers_router as skill_layers_router
from .skills import build_runs_router as skill_runs_router
from .skills import build_submissions_router as skill_submissions_router
from .skills.api import build_router as skills_router
from .skills.audit_names import skill_names
from .skills.blobstore import BlobStore
from .skills.claims import DEFAULT_BASIC_TOOLS
from .skills.environment import SkillEnvironment
from .skills.host_installs import PUBLIC_PREFIX as PUBLIC_SKILL_INSTALLS_PREFIX
from .skills.host_installs import build_host_installs_router
from .skills.internal_api import PUBLIC_PREFIX as PUBLIC_SKILLS_PREFIX
from .skills.internal_api import SkillDelivery
from .skills.internal_api import build_internal_router as skills_internal_router
from .skills.projector import LoggedTurns, SkillRunProjector
from .skills.tokens import SKILLS_AUDIENCE
from .storage import blob_store, namespaced_stores, plugin_store, session_stores
from .system import BrandService, SystemInfoService, read_name, read_persona, seed_from
from .system import build_router as system_router
from .tools import build_tool_service
from .tools.api import PUBLIC_PREFIX as PUBLIC_TOOLS_PREFIX
from .tools.api import build_internal_router as tools_router
from .tools.api import tool_admission
from .tools.mcp import McpModule, build_mcp
from .tools.mcp.api import build_enterprise_here_router as mcp_here_router
from .tools.mcp.api import build_me_router as mcp_me_router
from .tools.mcp.api import build_oauth_router as mcp_oauth_router
from .tools.mcp.api import build_router as mcp_router
from .tools.mcp.oauth import OAuthProtocol
from .tools.provided import ProvidedTools
from .tools.registry import CompositeToolRegistry, StaticToolRegistry, ToolContext
from .tools.results import ResultSources
from .tools.service import ToolService
from .tools.show_result import build_show_result
from .websearch import PLUGIN_KEY as WEB_SEARCH_PLUGIN
from .websearch import PUBLIC_PREFIX as PUBLIC_WEB_SEARCH_PREFIX
from .websearch import WebSearchService, build_web_search
from .websearch import build_internal_router as web_search_internal_router
from .websearch import build_router as web_search_router
from .workflows import STALE_AFTER, Workflows, build_workflows
from .workflows.api import build_router as workflows_router
from .workpath import ROOT

log = logging.getLogger(__name__)


@dataclass
class Runtime:
    settings: Settings
    kernel: AgentKernel
    backend: RuntimeBackend | None
    signer: TokenSigner
    writer: BatchWriter
    broadcaster: Broadcaster
    pump: EventPump
    service: ConversationService
    rotators: dict[str, CredentialRotator]
    host_models: HostModelSync
    tool_credentials: ToolCredentials
    skill_credentials: ToolCredentials
    skills: Skills
    blobs: BlobStore
    audit: AuditModule
    sandbox: SandboxModule | None  # 没打开 Docker 沙箱时为空：宿主的执行与文件工具进每个会话的 deny
    office: OfficeRuntime | None  # 一人一个 Office 容器；没配置时为空
    attachments: Attachments
    artifacts: Artifacts
    previews: PreviewService
    conversation_files: ConversationFiles
    workspace_browser: WorkspaceBrowser
    artifact_observer: ArtifactObserver
    citation_observer: CitationObserver
    summaries: RunSummaries  # 每轮汇总（运行记录的列表读它）
    titles: TitleObserver  # 官方会话标题同步进对话
    skill_runs: SkillRunProjector
    workflows: Workflows
    grants: SessionGrants
    tools: ToolService
    identity: Identity
    access: AccessService
    models: ModelsService
    usage: UsageObserver
    knowledge: KnowledgeModule
    knowledge_reader: KnowledgeReader  # 对外检索（REST 与 MCP 共用）
    mention_sources: MentionSources  # 输入框 @ 菜单的候选
    answer_modes: AnswerModes  # 输入框左上角的回答方式（内置两种加扩展登记的）
    feedback: FeedbackStore  # 对每轮回答的赞、踩
    scopes: ConversationScopes  # 扩展给对话定的范围（conversations/scopes.py）
    links: LinkSigner  # 站内链接签名：知识库图片在回答、引用里显示要带签名
    # 对外的 MCP 端点：知识检索（/api/v1/mcp）和扩展登记的（/api/v1/mcp/<名字>），mcp_endpoints.py
    mcp_servers: tuple[McpServer, ...]
    mcp: McpModule
    debug: DebugService
    runs: RunRecords
    insights: InsightsService  # 问答大盘（空间所有者、管理员）
    channels: Channels  # 渠道：企业微信等机器人
    jobs: JobsAdmin  # 运行面板
    parsers: DocumentParsers  # 文档解析服务的配置
    content_safety: ContentSafety  # 敏感词：策略、检查（宿主插件回调）、命中审计
    web_search: WebSearchService  # 联网搜索：空间设置，宿主插件回调来搜、来读
    plugins: Plugins  # 预置插件的档位与个人开关（编运行配置时算出这个人生效的插件）
    assistant: AssistantService  # 个人助理（官方 IM）：员工接飞书、管理员开关与管控
    schedules: Schedules  # 定时任务：本人在对话里建的任务（宿主上的官方定时任务，按人管）
    sidebar_menu: SidebarMenuService  # 左栏菜单的空间设置
    notifications: NotificationService  # 站内通知：本人看、标已读；发通知的是各模块（notify）
    plugin_data: PluginData  # 插件留下来的数据（宿主里插件的 ctx.pluginData 来存取）
    plugin_records: Records  # 插件清单里声明的数据表（ctx.pluginData.table）：按档位与规则读写
    plugin_pages: PluginPages  # 插件页面：列出、取代码、替页面调插件后端
    # 不声明工作空间：只能读写全局表（账号、工作空间等）；读行级安全表一行都看不到，要用声明空间的工厂
    global_sessionmaker: async_sessionmaker
    engine: AsyncEngine
    upstream: httpx.AsyncClient
    # 按模型目录转发到各厂商、做连通测试：不带 base_url 与默认鉴权头，免得把固定上游的密钥带给别的厂商
    routed_http: httpx.AsyncClient
    host_http: httpx.AsyncClient  # 就绪探针查宿主 /health 用
    sso_http: httpx.AsyncClient  # 外部登录（OIDC、OAuth2）出去请求身份中台用
    # 按授权启用的扩展与它们的路由（装配失败的已从启用里去掉、记下原因）；内部端口的单独一份
    extensions: Extensions
    extension_routers: tuple[APIRouter, ...]
    extension_internal_routers: tuple[APIRouter, ...] = ()
    # 出网代理来要规则的内部接口（sandbox/egress/rules_api.py）；没配出网代理时为空
    egress_router: APIRouter | None = None
    # 扩展提供的编辑器（setup_editor，挂在编辑器端口上的整个 ASGI 应用）；没有就不开编辑器端口
    editor_app: ASGIApp | None = None
    # 跟着别的进程（worker 里的组织同步、删知识库的任务）改的权限规则重新加载；见 access/core.py 的 follow_changes
    policy_stop: asyncio.Event = field(default_factory=asyncio.Event)
    policy_follower: asyncio.Task | None = None
    # 一直占着连接的用途（权限规则的 LISTEN、机器人的 advisory 锁）走这个，不占 engine 的连接池；见 db/base.py
    held_engine: AsyncEngine | None = None

    async def start(self, *, create_schema: bool = False) -> None:
        if create_schema or self.settings.create_schema:
            load_all_models()
            async with self.engine.begin() as connection:
                await connection.run_sync(Base.metadata.create_all)
        elif self.settings.auto_migrate:
            await migrate_for_settings(self.settings)
        if self.backend is not None:
            await self.backend.validate(self)
        ensure_bucket = getattr(self.blobs, "ensure_bucket", None)
        if ensure_bucket is not None:
            await ensure_bucket()
        await self.workflows.engine.reconcile(STALE_AFTER)  # 上次没跑完的运行标为中断，可续跑
        if not await self.access.reload():
            raise RuntimeError("权限规则加载失败，拒绝启动")
        self.policy_follower = asyncio.create_task(
            self.access.follow_changes(self.held_engine or self.engine, self.policy_stop))
        # 系统管理员能进任何空间：从初始化记录读回来交给权限模块（还没初始化时为空）
        self.access.set_system_admin(await current_system_admin(self.global_sessionmaker))
        await seed_from(self.settings.brand_dir, self.global_sessionmaker)
        for extension in self.extensions.active:
            await extension.start()
        for server in self.mcp_servers:
            await server.start()
        self.writer.start()
        if self.backend is not None:
            self.backend.start_events(self)
        self.audit.start()
        if self.sandbox is not None:
            self.sandbox.start()
        if self.office is not None:
            self.office.start()
        # 宿主收下模型令牌后推可选模型（on_recovered 登记的）：宿主暂时连不上就都放后台，它就绪后补上，不挡启动
        await asyncio.gather(*(r.start() for r in self.rotators.values()))
        self.tool_credentials.start()
        self.skill_credentials.start()
        await self.channels.supervisor.start()  # 机器人长连接放最后：会话要用到的都已就绪

    async def stop(self) -> None:
        self.policy_stop.set()
        if self.backend is not None:
            await self.backend.stop_events()
        if self.policy_follower is not None:
            await self.policy_follower
        await self.channels.supervisor.stop()
        await self.channels.aclose()
        # 各端点的会话管理器在启动的同一个任务里开了任务组，要倒着退出（anyio 的取消范围只能后进先出）
        for server in reversed(self.mcp_servers):
            await server.stop()
        await self.workflows.engine.aclose()
        await self.tool_credentials.stop()
        await self.skill_credentials.stop()
        await asyncio.gather(*(r.stop() for r in self.rotators.values()))
        await self.host_models.aclose()
        await self.pump.close()
        await self.usage.drain()
        await self.artifact_observer.drain()
        await self.citation_observer.drain()
        await self.summaries.drain()
        await self.titles.drain()
        await self.skill_runs.drain()  # 它等本轮的帧落库，要在关落库器之前
        self.broadcaster.close_all()
        if self.backend is not None:
            await self.backend.close()
        await self.writer.close()
        await self.kernel.aclose()
        await self.upstream.aclose()
        await self.routed_http.aclose()
        await self.host_http.aclose()
        await self.knowledge.client.aclose()
        await self.sso_http.aclose()
        await self.audit.close()
        if self.sandbox is not None:
            await self.sandbox.aclose()
        await self.attachments.aclose()
        for extension in self.extensions.active:
            try:
                await extension.aclose()
            except Exception:  # 一个扩展关不干净不影响别的资源释放
                log.exception("closing extension %s failed", extension.name)
        if self.office is not None:  # 扩展的在线编辑也用它：扩展关完再关
            await self.office.aclose()
        if self.held_engine is not None:
            await self.held_engine.dispose()
        await self.engine.dispose()


def identity_config(settings: Settings) -> IdentityConfig:
    oidc = None
    if settings.oidc_issuer:
        missing = [name for name, value in (("KNOWWORK_OIDC_CLIENT_ID", settings.oidc_client_id),
                                            ("KNOWWORK_OIDC_REDIRECT_URI", settings.oidc_redirect_uri))
                   if not value]
        if missing:
            raise ValueError(f"已配置 OIDC 签发方，但缺少 {'、'.join(missing)}")
        oidc = OidcConfig(issuer=settings.oidc_issuer, client_id=settings.oidc_client_id,
                          client_secret=settings.oidc_client_secret.get_secret_value(),
                          redirect_uri=settings.oidc_redirect_uri)
    return IdentityConfig(public_base_url=settings.public_base_url, cookie_secure=settings.cookie_secure, oidc=oidc)


def _session_credentials(kernel: AgentKernel, tools: ToolService, skills: Skills, access: AccessService,
                         settings: Settings) -> tuple[ToolCredentials, ToolCredentials]:
    """工具桥与技能两张会话令牌，共用同一套续期与成员复核。

    建会话、恢复与每轮续期都复核成员身份：被移出工作空间的用户拿不到新令牌，正在跑的回合被取消。
    判定器不健康时 check 一律为假，那不是"权限被收回"：返回 None（未知），按签发失败处理，不取消回合。
    """

    def is_member(conversation: Conversation) -> bool | None:
        if not access.engine.healthy:
            return None
        return access.check(conversation.user_id, conversation.workspace_id, WORKSPACE_RESOURCE, Action.USE)

    async def issue_tools(conversation: Conversation) -> str:
        # 会话预设建对话时定、之后不改：只给某几种预设的工具（ToolSpec.presets）按它签
        return await tools.issue_session_token(conversation.workspace_id, conversation.id,
                                               user_id=conversation.user_id, preset=conversation.preset or None)

    options = {"interval": max(settings.tool_token_ttl_seconds // 3, 20),
               "call_timeout": settings.tool_token_call_timeout_seconds,
               "concurrency": settings.tool_token_renew_concurrency}
    tool_credentials = ToolCredentials(kernel, require_membership(issue_tools, is_member), **options)
    skill_credentials = ToolCredentials(kernel, require_membership(skills.delivery.issuer(), is_member),
                                        rotate=kernel.rotate_skill_credential, label="skill", **options)
    return tool_credentials, skill_credentials


async def _base_names(service: KnowledgeService, workspace_id: str, user_id: str) -> dict[str, str]:
    """问答大盘里知识库的名字：按查看者能查的列（全局 id → 名字）。"""
    listing = await service.bases(await service.caller(workspace_id, user_id))
    return {base.id: base.info.name or base.id for base in listing.bases}


OWNER_CACHE_SIZE = 10_000


def _owner_lookup(scoped: async_sessionmaker):
    """用量记录按对话找属主：每次模型调用都要查一次（压测里每轮 5 次、各开一个事务）。属主只在新建对话时写、之后不变，
    查到的按对话记住（最近用过的 OWNER_CACHE_SIZE 个）；查不到的不记，对话随后建好照样查得到。"""
    owners: OrderedDict[str, str] = OrderedDict()

    async def owner_of(conversation_id: str) -> str | None:
        if (user_id := owners.get(conversation_id)) is not None:
            owners.move_to_end(conversation_id)
            return user_id
        async with scoped() as session:
            conversation = await session.get(Conversation, conversation_id)
        if conversation is None:
            return None
        owners[conversation_id] = conversation.user_id
        if len(owners) > OWNER_CACHE_SIZE:
            owners.popitem(last=False)
        return conversation.user_id

    return owner_of


def _space_usage_lookup(scoped: async_sessionmaker):
    """这段对话现在这一轮的用量是不是只算空间（Conversation.space_usage）。只有后台对话才可能是，普通对话查一次就记住，
    后面的模型调用不再查；后台对话每次查，本人接着发的那一轮要算他的。"""
    ordinary: OrderedDict[str, None] = OrderedDict()

    async def space_only(conversation_id: str) -> bool:
        if conversation_id in ordinary:
            ordinary.move_to_end(conversation_id)
            return False
        async with scoped() as session:
            row = (await session.execute(select(Conversation.background, Conversation.space_usage)
                                         .where(Conversation.id == conversation_id))).first()
        if row is None:
            return False
        if not row.background:
            ordinary[conversation_id] = None
            if len(ordinary) > OWNER_CACHE_SIZE:
                ordinary.popitem(last=False)
        return row.space_usage

    return space_only


def conversation_owner(scoped: async_sessionmaker):
    """出网代理来要规则时按（空间, 会话）查对话主人。代理的请求不在任何空间里，要按口令里的空间查：行级安全下不设空间
    读不到对话（12-07 集群上因此全回了 407）；不是这个空间的对话同样读不到。不缓存：代理那边按口令缓存规则。"""

    async def owner_in(workspace_id: str, session_id: str) -> str | None:
        with in_workspace(workspace_id):
            async with scoped() as session:
                conversation = await session.get(Conversation, session_id)
        return conversation.user_id if conversation is not None else None

    return owner_in


def _egress_router(sandbox: SandboxModule | None, sandbox_settings: SandboxSettings, scoped: async_sessionmaker,
                   access: AccessService, skills: Skills, master_key: str) -> APIRouter | None:
    """配了出网代理才有：代理按会话容器的口令来要这段对话的主人能用的凭据（sandbox/egress/rules_api.py）。"""
    if sandbox is None or sandbox.egress is None:
        return None
    allow = tuple(item.strip() for item in sandbox_settings.egress_allow.split(",") if item.strip())

    secret = sandbox_settings.egress_secret.get_secret_value() or derive_secret(master_key, EGRESS_SECRET_PURPOSE)
    return build_egress_router(sandbox.egress.tokens, secret,
                               conversation_owner(scoped), ToolClearance(access, builtin=frozenset()).member,
                               skills.environment.egress, allow_internet=sandbox_settings.allow_internet, allow=allow)


def _sees_images(catalog: ModelCatalog):
    """这一轮的模型能不能看图（附件里的图片要不要直接给它看）：和运行配置收不收 read_image 同一个判断（profile/facts.py），
    模型勾了「看图」才算；查不到的按看不了。"""

    async def sees(workspace_id: str, alias: str | None) -> bool:
        return "vision" in (await catalog.capabilities_of(workspace_id, alias) or frozenset())

    return sees


async def _named_skills(scopes: ConversationScopes, workspace_id: str, conversation_id: str) -> tuple[str, ...] | None:
    """这段对话的范围点了名的技能（例如专家带的）：使用的人没装也给。"""
    scope = await scopes.of(workspace_id, conversation_id)
    return None if scope is None else scope.skills


def _skill_env(environment: SkillEnvironment, *, proxied: bool):
    """会话沙箱的守护进程要的技能凭据：配了出网代理时代填的给占位符、后备的给加载过的技能的真值；
    没配时加载过的技能的凭据都给真值。命令输出不经过业务服务，不打码（12-16 定）。"""

    async def skill_env(workspace_id: str, user_id: str, session_id: str, loaded: list[str]) -> dict[str, str]:
        if proxied:
            return await environment.for_sandbox(workspace_id, user_id, session_id, loaded)
        return await environment.for_exec(workspace_id, user_id, session_id, loaded) if loaded else {}

    return skill_env


def _usage_observer(kernel: AgentKernel, scoped: async_sessionmaker, models: ModelsService,
                    settings: Settings) -> UsageObserver:
    owner_of = _owner_lookup(scoped)

    async def cancel_turn(conversation_id: str) -> None:
        await kernel.cancel(conversation_id)

    return UsageObserver(models.recorder, owner_of, cancel_turn, default_model=settings.host_model_alias,
                         max_calls_per_turn=settings.model_max_calls_per_turn,
                         model_of=partial(last_requested_model, scoped), space_only=_space_usage_lookup(scoped))


def build_runtime(settings: Settings, *, extensions: Extensions | None = None) -> Runtime:
    """extensions 不给时取本进程已安装、按授权启用的扩展（测试里传入假的）。"""
    extensions = extensions or installed_extensions()
    provider = extensions.runtime_backend
    if provider is not None:
        settings = provider.configure(settings)
    else:
        require_local_runtime()
    config = identity_config(settings)  # 先校验配置，失败时还没建任何连接
    master_key = settings.master_key.get_secret_value()
    engine = make_engine(settings.database_url, pool_size=settings.db_pool_size, max_overflow=settings.db_max_overflow,
                         simple_ping=bool(provider and provider.simple_ping(settings)))
    held_engine = make_held_engine(settings.database_url)
    global_sessionmaker = make_sessionmaker(engine)
    # 对话、工具回执、产物、附件等的每个事务都声明当前空间（请求路径、回调令牌、会话所在的空间），行级安全据此放行
    scoped = make_workspace_sessionmaker(engine)

    async def prepare_models(client):
        await client.rotate_model_credential(issue_model_token())
        await client.sync_models(host_models_of(await models.catalog.chat_models()))

    backend = provider(settings, scoped, global_sessionmaker, prepare_models) if provider else None
    if backend is None:
        primary = kernel = HostKernel(settings.host_base_url, settings.host_token.get_secret_value())
        hosts = {"primary": primary}
    else:
        primary, kernel, hosts = backend.primary, backend.kernel, backend.hosts
    signer = host_callback_signer(master_key)

    def issue_model_token() -> str:
        # 宿主只有一份模型凭据，所有空间的会话共用；模型是平台级的，令牌就记平台配置所在的空间
        return signer.issue(audience=MODEL_AUDIENCE, workspace_id=PLATFORM_WORKSPACE_ID,
                            ttl_seconds=settings.model_token_ttl_seconds)

    def issue_plugin_data_token(workspace_id: str, user_id: str) -> str:
        # 桌面端本机宿主里的插件存取插件数据（plugins/data.py）：只能存取这个人的，有效期同模型令牌
        return signer.issue(audience=PLUGIN_DATA_AUDIENCE, workspace_id=workspace_id,
                            ttl_seconds=settings.model_token_ttl_seconds,
                            owner=TokenOwner(workspace_id=workspace_id, user_id=user_id))

    def issue_page_token(workspace_id: str, user_id: str) -> str:
        # 插件页面调后端时交给宿主的：宿主那边一次调用最多跑 120 秒，够用就行
        return signer.issue(audience=PLUGIN_DATA_AUDIENCE, workspace_id=workspace_id, ttl_seconds=180,
                            owner=TokenOwner(workspace_id=workspace_id, user_id=user_id))

    async def plugin_data_for_device(workspace_id: str, user_id: str) -> Exchanged:
        # 扩展经令牌交换签（ApiContext.person_tokens）：按插件从哪个空间同步来的换那个空间的
        return Exchanged(token=issue_plugin_data_token(workspace_id, user_id),
                         expires_in=settings.model_token_ttl_seconds)

    # 沙箱后端可能由扩展提供（sandbox/providers.py）：装配沙箱之前就要知道装了哪些扩展
    sandbox_backends = extensions.sandbox_backends
    sandbox_settings = SandboxSettings()
    sandbox = build_sandbox(sandbox_settings, providers=sandbox_backends,
                            egress_key=derive_key(master_key, EGRESS_TOKEN_PURPOSE))

    # 每个分区独立续期和退避。一台不可达时，其他宿主仍然能完成首次令牌下发与模型同步。
    rotators = {name: CredentialRotator(host.rotate_model_credential, issue_model_token,
                                       interval=max(settings.model_token_ttl_seconds // 3, 20))
                for name, host in hosts.items()}

    async def refresh_model_credential(cid: str) -> None:
        partition = await backend.target(cid) if backend else "primary"
        await rotators[partition].ensure_fresh()

    access = AccessService(global_sessionmaker)
    # 检索工具按对话本轮绑定的配置收窄：只查选了的知识库、去掉用户撤掉的条件、点名的库只查点名的文件与标签。
    # 会话配置用同一份绑定
    bindings = ProfileBindings(global_sessionmaker)

    # 扩展按子会话定的范围（例如每个子智能体只用节点勾选的知识库）：子会话发起的检索再和它取交集；查不到时什么库都不查
    agent_scopes = AgentScopes()

    async def turn_scope(ctx: ToolContext) -> TurnScope:
        profile = await bindings.for_tool(ctx)
        scope = TurnScope() if profile is None else TurnScope(
            bases=profile.bound_knowledge, dropped=frozenset(profile.dropped_conditions),
            pins=tuple(Pinned(base=p.base, documents=p.documents, tags=p.tags) for p in profile.pins))
        try:
            agent = await agent_scopes.of(ctx)
        except AgentScopeUnavailable:
            return replace(scope, bases=())
        return for_agent(scope, agent)

    # 每轮汇总：回合开始、结束时各写一次；检索记录从它知道这一轮是第几轮，回合结束时把知识这一项事实交回给它
    summaries = RunSummaries(scoped, _owner_lookup(scoped))

    # 一人一个 Office 容器：扩展的在线编辑用它，业务服务里只建这一份（格式转换仍在会话沙箱里）。
    # 修订作者名建容器时才查；身份模块在下面才建好，到那时早已就绪
    office_settings = OfficeSettings()
    office = build_office(office_settings, backend=office_backend(SandboxSettings(), sandbox_backends) if office_settings.per_user else None,
                          author_of=author_names(lambda ids: identity.users.get_many(ids)))
    # 知识工具要会话沙箱放取来的图与文件（knowledge_fetch）；没开 Docker 沙箱时不提供这个工具
    knowledge = build_knowledge(master_key, global_sessionmaker, access, turn_scope=turn_scope,
                                current_turn=summaries.current_turn,
                                sandbox=sandbox.sandbox if sandbox is not None else None)
    summaries.contribute("knowledge", knowledge.search_log.close_turn)
    # 回答引用了扩展知识源的哪几份文档、是谁问的，告诉声明了 cited 的知识源（例如按人记常用资料）
    summaries.contribute("knowledge_cited", CitationNotifier(global_sessionmaker, knowledge.provided).turn_ended)
    # 内置工具（图表、知识检索、沙箱）只要求是空间成员；MCP 工具要 tool:<名字> 授权（默认只有 owner、admin）。
    # 执行时注册表按当前授权再判一次，权限收回立即生效。内置工具排在前面，外部工具不能顶替同名的内置工具。
    # 查询类工具的结果来源（扩展装配时登记，例如问数），show_result 按编号展示它们
    results = ResultSources()
    # 当前时间由宿主的官方时间插件（dsh-time-context）每一步写进上下文，不另给取时间的工具（原 kw_now 返回 UTC，
    # 和带时区的那份重复，还可能让模型把日期算错，12-09 去掉）
    builtin_tools = (build_show_result(results), *knowledge.tools)
    # 扩展提供的工具（例如记忆写入）在扩展装配时登记，排在内置工具之后、MCP 工具之前，同内置工具只要求是空间成员
    provided_tools = ProvidedTools()
    clearance = ToolClearance(access, builtin=frozenset(tool.spec.name for tool in builtin_tools),
                              provided=provided_tools)
    mcp = build_mcp(master_key, global_sessionmaker, access, public_base_url=settings.public_base_url,
                    permits=clearance.permits,
                    protocol=OAuthProtocol(client_name=partial(read_name, global_sessionmaker)))
    access.on_member_removed(mcp.connections.forget_member)  # 人走了，他在这个空间的 MCP 连接一起删
    registry = AuthorizedToolRegistry(CompositeToolRegistry(StaticToolRegistry.of(builtin_tools), provided_tools,
                                                            mcp.registry), clearance)
    # 路径里没有空间的写操作（登录、建 Key、接受邀请）记在平台配置所在的空间
    audit = build_audit(global_sessionmaker, default_workspace_id=PLATFORM_WORKSPACE_ID)
    # 开了会话沙箱时业务工具回全文（宿主的官方溢出策略把超出预算的部分写进会话工作区，上限同单个文件的写入上限）；
    # 没开就只回预览，宿主没地方放全文
    tools = build_tool_service(master_key, scoped, registry=registry, token_ttl_seconds=settings.tool_token_ttl_seconds,
                               audit=audit.tool_hook, notes=mcp.me.note,  # 告诉模型哪些服务用户还没连接
                               result_limit=sandbox.sandbox.max_write_bytes if sandbox else None,
                               gate=agent_scopes.denies_tool)
    blobs = blob_store(settings)
    skills = build_skills(master_key, global_sessionmaker, access, blobs,
                          basic_tools=DEFAULT_BASIC_TOOLS | {tool.spec.name for tool in knowledge.tools},
                          token_ttl_seconds=settings.tool_token_ttl_seconds, bundled=kernel.bundled_skills,
                          egress_proxied=sandbox is not None and sandbox.egress is not None)
    access.on_member_removed(skills.service.forget_member)  # 人走了，他在这个空间的个人技能一起删
    audit.names.add("skill", skill_names(skills.kinds))  # 审计页写技能名（带类型的写类型给的标题）
    tool_credentials, skill_credentials = _session_credentials(kernel, tools, skills, access, settings)
    models = build_models_service(global_sessionmaker, access, master_key, timezone=settings.usage_timezone)

    async def push_models(chats: tuple[ChatModel, ...]) -> None:
        await kernel.sync_models(host_models_of(chats))

    # 输入框能选的对话模型推给宿主（models/host_sync.py）：启动、改了模型、宿主重启、宿主说不认识时
    host_models = HostModelSync(models.catalog, push_models)
    models.catalog.on_change(host_models.changed)
    for name, rotator in rotators.items():
        sync = HostModelSync(models.catalog, hosts[name].sync_models) if len(hosts) > 1 else host_models
        rotator.on_recovered(sync.push_quietly)

    async def host_restarted() -> None:
        await asyncio.gather(*(r.rotate_now() for r in rotators.values()))
        await host_models.push_quietly()
    usage = _usage_observer(kernel, scoped, models, settings)
    stores = session_stores(settings)
    session_sandbox = sandbox.sandbox if sandbox else UnavailableSandbox()
    parsers = DocumentParsers(global_sessionmaker, master_key)  # 文档解析服务的运行时配置（模型 → 文档解析）
    attachments = build_attachments(scoped, stores, session_sandbox, parsers=parsers)
    if sandbox is not None:
        # 容器被空闲清扫或配置变更删掉后工作区是空的；新建时把已就绪的附件重新放进去
        sandbox.on_created(attachments.service.restage)
    artifacts = build_artifacts(scoped, stores, session_sandbox)
    previews = PreviewService(artifacts.service, session_sandbox)
    conversation_files = ConversationFiles(artifacts.service, session_sandbox, previews,
                                           inputs=attachments.service.input_file)
    artifact_observer = ArtifactObserver(artifacts.collector)
    citation_observer = CitationObserver(knowledge.citations)
    writer = BatchWriter(scoped)
    # 回合结束后在后台投影技能运行事实，不占事件泵的帧处理
    skill_runs = SkillRunProjector(LoggedTurns(scoped, models.recorder, artifacts.service), skills.runs,
                                   writer.pending, artifact_observer.settle)
    broadcaster = Broadcaster()
    titles = TitleObserver(scoped)
    build_pump = backend.build_pump if backend else EventPump
    pump = build_pump(kernel, scoped, writer, broadcaster, on_host_restart=host_restarted,
                     observer=fan_out(usage, artifact_observer, citation_observer, skill_runs,
                                      knowledge.turns, summaries, titles),
                     thinking_visible=models.catalog.shows_thinking, projected=summaries.projected)
    build_feed = backend.build_feed if backend else EventFeed
    feed = build_feed(scoped, writer, broadcaster, pump.produced_upto, live_snapshot=pump.live_snapshot)
    async def erase_knowledge(conversation: Conversation) -> None:
        await knowledge.citations.discard(conversation.workspace_id, conversation.id)
        await knowledge.search_log.discard(conversation.workspace_id, conversation.id)

    async def erase_receipts(conversation: Conversation) -> None:
        await tools.discard_session(conversation.id)

    workflows = build_workflows(global_sessionmaker, tools, primary, skills.delivery.catalog)
    # 扩展给对话定的范围（固定的回答方式，知识库、技能、MCP 收窄）：扩展装配时登记提供者，没登记时和没有这个功能一样
    scopes = ConversationScopes()
    skills.delivery.catalog.follow_scopes(partial(_named_skills, scopes))
    # 开了试装（KNOWWORK_PLUGIN_TRIAL）空间插件才给云端对话用：试装通过的在共享宿主里按会话装
    trial = trial_enabled(settings.plugin_trial, sandbox_enabled=sandbox is not None)
    plugins = build_plugins(scoped, access, plugin_store(settings), cloud=trial, npm=bool(sandbox))
    # 联网搜索：开关走预置插件，这里只登记它的会话设置与就绪检查
    web_search = build_web_search(scoped, master_key, access, plugins_of=plugins.service.effective, sandbox=bool(sandbox))
    plugins.hooks.register(WEB_SEARCH_PLUGIN, settings=web_search.session_settings, denied=web_search.session_denied)
    # 历史对话（预置插件）：模型查本人以前的对话，两个工具由这里提供，开关走预置插件
    for tool in history_tools(ConversationHistory(
            scoped, Transcripts(global_sessionmaker, max_frames=READ_FRAMES, text_limit=MESSAGE_CHARS),
            plugins_of=plugins.service.effective, timezone=ZoneInfo(settings.usage_timezone))):
        provided_tools.add(tool)
    access.on_member_removed(plugins.uploads.forget_member)  # 人走了，他在这个空间的个人插件和插件数据一起删
    # 个人助理（官方 IM）：机器人跑在共享宿主上，管理经共享宿主的内核；人走了，他的机器人停用
    assistant = AssistantService(scoped, access, kernel)
    access.on_member_removed(assistant.forget_member)
    notifications = NotificationService(scoped)
    access.on_member_removed(notifications.forget_member)
    profiles = build_profiles(global_sessionmaker, registry, clearance, skills=skills.delivery.catalog,
                              models=models.catalog, knowledge=knowledge.admin,
                              host_denied=() if sandbox else EXECUTION_TOOLS, bindings=bindings,
                              narrowing_of=scopes.narrowing, plugins_of=plugins.service.effective,
                              uploads_of=shared_uploads_of(plugins.uploads),
                              plugin_facts_of=plugins.hooks.for_session)
    # 「本会话内同类操作不再询问」的授权按对话当前绑定的运行配置版本记与查
    # 「本会话内不再询问」按宿主相关版本记：工具、权限、技能变了才重新问，只是本轮 @ 变了不重新问
    grants = SessionGrants(global_sessionmaker, profiles.bound_host_version)
    async def mention_skills(workspace_id: str, user_id: str, named: Sequence[str] = ()) -> list[dict]:
        found = await skills.available.for_user(workspace_id, user_id, named=named)  # 含宿主内置的技能

        def item(s) -> dict:
            # 扩展登记的、带类型名的技能另带 kindLabel 与 title：/ 菜单里单独成组、显示给人看的名字（kinds.py）
            display = skills.kinds.describe(s.kind, s.kind_definition, s.name)
            return {"name": s.name, "description": s.description, **(display.to_json() if display else {})}

        return [item(s) for s in found if s.user_invocable]

    # 扩展登记的 @ 类型（例如数据源）：扩展装配时登记，没登记时菜单里没有这几组
    mention_kinds = MentionKinds()
    preset_mentions = PresetMentions(plugins.service.effective, plugins.hooks)
    mention_sources = MentionSources(bases=partial(mentionable_bases, knowledge.service), skills=mention_skills,
                                     documents=partial(mentionable_documents, knowledge.service),
                                     services=lambda workspace_id, user_id: mcp.me.mentionable(user_id, workspace_id),
                                     extensions=mention_kinds.listing, presets=preset_mentions.listing, scopes=scopes)

    async def knowledge_catalog(conversation: Conversation, profile: RuntimeProfile) -> KnowledgeCatalog:
        if not profile.knowledge:
            return KnowledgeCatalog()
        caller = await knowledge.service.caller(conversation.workspace_id, conversation.user_id)
        return turn_catalog(await knowledge.service.bases(caller, bases=profile.bound_knowledge))

    # 扩展给每轮补的上下文（例如记忆）：扩展装配时登记提供者。没有扩展时只带平台的智能体介绍（「品牌定制」插件里改）
    turn_context = TurnContextHook(default_persona=partial(read_persona, global_sessionmaker))
    turn_state = TurnStateHook()  # 扩展给宿主插件的每轮状态（conversations/turn_state.py）
    # 回答方式：内置智能体与快速问答，扩展装配时可以再登记
    answer_modes = AnswerModes()
    # 用量配额：扩展装配时登记判定，没登记时不限制
    quota = QuotaPolicies()
    turn_attachments = TurnAttachments(attachments.service, sees_images=_sees_images(models.catalog))
    gate = backend.gate if backend else None
    service = ConversationService(kernel, scoped, pump, feed, on_host_restart=host_restarted, models=host_models,
                                  gate=gate,
                                  ptc_enabled=sandbox_settings.ptc_enabled,
                                  streaming_available=sandbox is not None and sandbox.ssh is not None,
                                  refresh_model_credential=refresh_model_credential, profiles=profiles,
                                  grants=grants, attachments=turn_attachments,
                                  knowledge_catalog=knowledge_catalog, turn_context=turn_context, turn_state=turn_state,
                                  answer_modes=answer_modes, mention_kinds=mention_kinds, scopes=scopes,
                                  plugin_mentions=plugin_mentions_of(plugins.uploads, preset_mentions),
                                  device_plugin_denials=plugin_denials(),
                                  device_uploads=device_uploads_of(plugins.uploads),
                                  admit_turn=backend.admit_turn if backend else None,
                                  quota=quota, tool_credentials=tool_credentials, skill_credentials=skill_credentials,
                                  erasers=(erase_knowledge, erase_receipts,
                                           attachments.service.erase, artifacts.service.erase,
                                           *((sandbox.eraser(),) if sandbox else ()),
                                           *((office.eraser(),) if office else ())),
                                  warmers=(sandbox.warmer(),) if sandbox else ())
    # 后台随时可能加上 OIDC、OAuth2 登录方式，客户端常备；不跟随重定向（httpx 默认），凭证不会被带到别的主机
    sso_http = httpx.AsyncClient(timeout=10.0)
    upstream = fixed_upstream(settings)
    routed_http = httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=300.0))
    host_http = httpx.AsyncClient(base_url=settings.host_base_url, timeout=3.0)
    identity = build_identity(global_sessionmaker, config, sso_http=sso_http,
                              secrets=SecretBox.from_master_key(master_key, LOGIN_SECRET_PURPOSE),
                              on_user_created=place_new_user(access))
    debug = build_debugview(scoped, models.recorder, knowledge.search_log)
    links = LinkSigner(derive_key(master_key, "knowledge-links"))
    knowledge_reader_ = KnowledgeReader(knowledge.service, links)
    mcp_endpoints = McpEndpoints()  # 扩展登记对外的 MCP 端点（ApiContext.mcp），装配完扩展后和知识检索的一起建
    im_identities = ImIdentities()  # 扩展登记组织来源，渠道认人时用（同一个实例交给两边）
    embed_guard = EmbedGuard(access)  # 扩展里嵌入也能用的接口碰会话前的核对；网页渠道建好后 bind
    channel_targets = ChannelTargets()  # 网页渠道能挂的对象：扩展登记（例如专家），同一个实例交给渠道
    word_sources = WordSources()  # 内容安全的现成词表：扩展登记，同一个实例交给内容安全
    context = ApiContext(settings=settings, engine=engine, sessionmaker=scoped,
                         global_sessionmaker=global_sessionmaker, access=access,
                         models=ModelClient(models.catalog, routed_http),
                         stores_for=lambda namespace: namespaced_stores(settings, namespace),
                         knowledge_sources=knowledge.provided, tools=provided_tools, turn_context=turn_context,
                         turn_state=turn_state,
                         answer_modes=answer_modes, results=results, mentions=mention_kinds, conversation_scopes=scopes,
                         content_safety_sources=word_sources, parser_kinds=parsers.kinds, audit_names=audit.names,
                         links=links, profiles=identity.users.get_many, identities=identity_lookup(global_sessionmaker),
                         on_turn_ended=summaries.contribute, transcripts=Transcripts(global_sessionmaker),
                         platform_skills=skills.platform, skills=skills.for_extensions, mentionables=mention_sources,
                         enterprise_mcp=mcp.enterprise, accounts=identity.accounts,
                         login_methods=identity.methods, password_logins=identity.password_logins,
                         redirect_logins=identity.redirect_logins, verify_files=identity.verify_files,
                         oauth_clients=identity.oauth_clients, oauth_exchangers=identity.oauth_exchangers,
                         device_tokens=_device_tokens(tools, skills.delivery),
                         person_tokens={PLUGIN_DATA_AUDIENCE: plugin_data_for_device},
                         device_conversations=DeviceConversations(service, pump, models=host_models.host_models,
                                                                  grants=grants),
                         oauth_device_id=identity.oauth.device_id,
                         oauth_devices=identity.oauth.list_devices,
                         im_identities=im_identities,
                         office=office,
                         background=LocalBackground(service, member=lambda user_id, workspace_id:
                                                    access.check(user_id, workspace_id, WORKSPACE_RESOURCE, Action.USE)),
                         embed_guard=embed_guard.check, channel_targets=channel_targets,
                         quota=quota, agent_scopes=agent_scopes, usage=models.recorder,
                         file_editing=ConversationFileEditing(service, conversation_files, artifacts.collector,
                                                              session_sandbox, settle=artifact_observer.settle,
                                                              claim_draft=attachments.service.claim_draft),
                         verify_host_token=tools.verify, mcp=mcp_endpoints,
                         principal=lambda scope: scoped_principal(identity, scope) if scope else bound_principal(identity))
    extensions, extension_routers, extension_internal, editor_app = _setup_extensions(extensions, context)
    member = partial(scoped_member, identity, access)
    knowledge_mcp = knowledge_endpoint(knowledge_reader_)  # 早就发布了，地址是固定的，不带名字
    mcp_servers = tuple(McpServer(endpoint, MCP_PATH if endpoint.name == knowledge_mcp.name else endpoint_path(endpoint.name),
                                  member(endpoint.scope), max_concurrency=settings.mcp_max_concurrency)
                        for endpoint in mcp_endpoints.all((knowledge_mcp,)))
    if editor_app is not None:
        # 有扩展提供在线编辑器才会有附件的工作副本（建副本的接口和编辑器一起挂上）：发消息时告诉模型改那份。
        # 没有编辑器的部署发消息不多查这一次
        turn_attachments.check_working_copies(
            lambda conversation, name: conversation_files.exists(conversation, ROOT.child(name)))
    if identity.oauth_clients.registered():
        # 扩展登记了原生应用（桌面端等）：它的本机宿主经令牌交换拿模型令牌，和服务端宿主同一种（平台级、受众 model）。
        # 没登记时不登记这个受众，换令牌接口也认不出任何客户端
        async def model_audience(principal: Principal, params: Mapping[str, str]) -> Exchanged:
            return Exchanged(token=issue_model_token(), expires_in=settings.model_token_ttl_seconds)

        identity.oauth_exchangers.register(MODEL_AUDIENCE, model_audience)
    channels = build_channels(master_key, scoped, global_sessionmaker, held_engine, access, service,
                              accounts=identity.users, catalogs=knowledge.citations, sign=links.sign,
                              identities=im_identities, public_base_url=settings.public_base_url,
                              answer_modes=answer_modes, redis_url=settings.redis_url, targets=channel_targets,
                              attachments=attachments.service)
    # 网页嵌入（channels/web.py）：会话令牌由渠道模块认；网页渠道开的会话按渠道定回答方式与资料。
    # 范围提供者排在扩展的后面：扩展认领了的会话（例如挂了专家的）按扩展的来
    identity.embed.set(channels.web.resolve)
    embed_guard.bind(channels.web)
    scopes.add(channels.web.scope)
    egress_router = _egress_router(sandbox, sandbox_settings, scoped, access, skills, master_key)
    return Runtime(settings=settings, backend=backend, kernel=kernel, signer=signer, writer=writer,
                   broadcaster=broadcaster, egress_router=egress_router,
                   pump=pump, service=service, rotators=rotators, host_models=host_models,
                   tool_credentials=tool_credentials,
                   skill_credentials=skill_credentials, skills=skills, blobs=blobs, audit=audit, sandbox=sandbox, office=office, attachments=attachments,
                   artifacts=artifacts, previews=previews, conversation_files=conversation_files,
                   workspace_browser=WorkspaceBrowser(session_sandbox, service.list_workspace,
                                                      service.search_workspace,
                                                      stater=service.stat_workspace_file,
                                                      delivered=artifacts.service.delivered_files),
                   artifact_observer=artifact_observer,
                   citation_observer=citation_observer, summaries=summaries, titles=titles, skill_runs=skill_runs,
                   workflows=workflows,
                   grants=grants, tools=tools,
                   identity=identity,
                   access=access, models=models, usage=usage, knowledge=knowledge, mcp=mcp,
                   knowledge_reader=knowledge_reader_, links=links, mcp_servers=mcp_servers,
                   mention_sources=mention_sources, answer_modes=answer_modes,
                   # 点踩、撤回踩让这一轮重新判断知识库答上了没有（knowledge/answer_check.py）
                   feedback=FeedbackStore(scoped, on_dislike=partial(requeue_rated, scoped)),
                   scopes=scopes,
                   debug=debug,
                   runs=build_run_records(scoped, models.recorder, debug, service, access, audit.sink,
                                          identity.users.get_many),
                   insights=build_insights(scoped, access, timezone=settings.usage_timezone,
                                           base_names=partial(_base_names, knowledge.service)),
                   channels=channels,
                   jobs=JobsAdmin(global_sessionmaker), parsers=parsers,
                   content_safety=build_content_safety(scoped, access, audit.sink, sources=word_sources),
                   web_search=web_search,
                   plugins=plugins, assistant=assistant, schedules=Schedules(scoped, access, kernel),
                   sidebar_menu=SidebarMenuService(scoped, access),
                   notifications=notifications, plugin_data=PluginData(scoped, effective_names(plugins.uploads)),
                   plugin_records=Records(scoped, plugins.uploads.data_target),
                   plugin_pages=PluginPages(plugins.uploads, kernel, issue_page_token),
                   global_sessionmaker=global_sessionmaker,
                   engine=engine, held_engine=held_engine,
                   upstream=upstream, routed_http=routed_http,
                   host_http=host_http,
                   sso_http=sso_http, extensions=extensions, extension_routers=extension_routers,
                   extension_internal_routers=extension_internal, editor_app=editor_app)


Routers = tuple[APIRouter, ...]


def plugin_mentions_of(uploads: UploadService, presets: PresetMentions) -> PluginMentionsOf:
    """@ 插件时核对用：这个人在云端或本机对话里生效的插件（同 PluginPages.usable 的算法：云端只算共享宿主
    真装着的）和能 @ 的预置插件，编号 →（显示的名字，工具名）。"""
    async def known(workspace_id: str, user_id: str, on_device: bool) -> dict[str, tuple[str, tuple[str, ...]]]:
        rows = (await uploads.effective_rows(workspace_id, user_id, TARGET_DEVICE) if on_device
                else await uploads.cloud_rows(workspace_id, user_id))
        uploaded = {row.id: (row.title or row.plugin, tuple(row.declared_tools or ())) for row in rows}
        return {**await presets.usable(workspace_id, user_id, on_device), **uploaded}
    return known


def shared_uploads_of(uploads: UploadService) -> Callable[[str, str], Awaitable[tuple[ProfileUpload, ...]]]:
    """这个人的云端对话要在共享宿主里装的空间插件（方案 tech-design-shared-host-plugins §3.1）：进运行配置的宿主部分，
    换了版本宿主会话按新合同重开。"""
    async def uploads_of(workspace_id: str, user_id: str) -> tuple[ProfileUpload, ...]:
        return tuple(ProfileUpload(name=item.name, digest=item.digest)
                     for item in await uploads.shared_for(workspace_id, user_id))

    return uploads_of


def device_uploads_of(uploads: UploadService) -> Callable[[str, str], Awaitable[tuple[str, ...]]]:
    """这个人在这个空间的本机对话里生效的上传插件（包名）：写进开会话的合同，本机宿主只放行这几个。"""
    async def names(workspace_id: str, user_id: str) -> tuple[str, ...]:
        return tuple(item.name for item in await uploads.effective(workspace_id, user_id, TARGET_DEVICE))

    return names


def _device_tokens(tools: ToolService, skills: SkillDelivery) -> dict[str, DeviceTokenIssuer]:
    """不在服务端跑的会话（本机会话）的回调令牌（ApiContext.device_tokens）：和服务端会话同一种令牌、同一套计算；
    工作区在用户电脑上，工具里去掉要用服务端沙箱的。"""
    async def issue_tools(workspace_id: str, session_id: str, user_id: str) -> Exchanged:
        token = await tools.issue_session_token(workspace_id, session_id, user_id=user_id, sandbox=False)
        return Exchanged(token=token, expires_in=tools.token_ttl_seconds)

    async def issue_skills(workspace_id: str, session_id: str, user_id: str) -> Exchanged:
        token = skills.issue_session_token(workspace_id, session_id, user_id)
        return Exchanged(token=token, expires_in=skills.token_ttl_seconds)

    return {TOOLS_AUDIENCE: issue_tools, SKILLS_AUDIENCE: issue_skills}


def _setup_extensions(extensions: Extensions,
                      context: ApiContext) -> tuple[Extensions, Routers, Routers, ASGIApp | None]:
    """逐个装配启用的扩展：公开路由，以及可选的内部端口路由（setup_internal）、编辑器（setup_editor）。某个扩展
    装配报错只去掉它并记下原因（哪样都不挂，不留半截），开源功能与别的扩展照常。编辑器只认第一个提供的扩展。"""
    public: list[APIRouter] = []
    internal: list[APIRouter] = []
    editor: ASGIApp | None = None
    for extension in extensions.active:
        mark = context.mcp.mark()
        try:
            mine = tuple(extension.setup_api(context))
            setup_internal = getattr(extension, "setup_internal", None)
            hidden = tuple(setup_internal(context)) if setup_internal is not None else ()
            setup_editor = getattr(extension, "setup_editor", None)
            own_editor = setup_editor(context) if setup_editor is not None else None
        except Exception:
            log.exception("setting up extension %s failed", extension.name)
            context.mcp.rollback(mark)  # 它登记的 MCP 端点一起去掉
            extensions = extensions.without(extension, "扩展装配失败，详情见业务服务日志")
            continue
        public.extend(mine)
        internal.extend(hidden)
        if own_editor is not None:
            if editor is None:
                editor = own_editor
            else:
                log.warning("extension %s also provides an editor; only the first one is served", extension.name)
    return extensions, tuple(public), tuple(internal), editor


def _leave_workspaces(access: AccessService) -> Callable[[str], Awaitable[None]]:
    """删除账号时把人移出全部空间。身份模块不认识空间的错误，这里翻成它的。"""

    async def leave(user_id: str) -> None:
        try:
            await access.remove_account(user_id)
        except AccessConflict as error:
            raise IdentityConflict(str(error)) from error

    return leave


def create_public_app(runtime: Runtime) -> FastAPI:
    # 接口文档挂在 /api/docs、/api/openapi.json（apidocs），不用 FastAPI 默认的 /docs：网关只转发 /api
    app = FastAPI(title="KnowWork", version=runtime.settings.version, dependencies=[Depends(path_workspace)],
                  docs_url=None, redoc_url=None, openapi_url=None)
    @app.exception_handler(InvalidSequence)
    @app.exception_handler(TailChanged)
    @app.exception_handler(LostWriter)
    async def event_conflict(request: Request, error: Exception) -> JSONResponse:
        # 设备查位置时可能发现升级前的历史缺口。不能返回错误的确认位置让上传器删掉尚未确认的数据。
        detail = str(error) if isinstance(error, InvalidSequence) else "会话的写入位置已变化，请重新获取已确认的位置"
        return JSONResponse(status_code=409, content={"detail": detail})

    identity, access = runtime.identity, runtime.access
    app.include_router(identity_router(identity, is_admin=workspace_admin(access),
                                       can_bind_workspace=workspace_member(access),
                                       extensions=tuple(e.name for e in runtime.extensions.active)))
    system_admin = require_system_admin(access, identity.get_principal)
    app.include_router(login_providers_router(identity.providers, system_admin))
    app.include_router(build_accounts_router(identity, system_admin, _leave_workspaces(access)))
    if identity.oauth_clients.registered():
        # 原生应用的本机宿主调模型的公开入口：同一个网关、同样的短期令牌（换令牌见 build_runtime）；没登记原生应用时不挂
        settings = runtime.settings
        app.include_router(router_from_settings(settings, runtime.signer, runtime.models.catalog,
                                                upstream=runtime.upstream, http=runtime.routed_http,
                                                path_prefix=PUBLIC_PREFIX))
        # 本机宿主回调工具、取技能的公开入口：同一套接口与令牌（扩展经令牌交换签给本机会话，见 ApiContext.device_tokens）
        app.include_router(tools_router(runtime.tools, grants=runtime.grants.covers, path_prefix=PUBLIC_TOOLS_PREFIX))
        app.include_router(skills_internal_router(runtime.skills.delivery, path_prefix=PUBLIC_SKILLS_PREFIX,
                                                  device_environment=runtime.skills.environment))
        # 本机宿主里的插件存取插件数据：同一套接口，令牌由扩展按人换（ApiContext.person_tokens）
        app.include_router(build_plugin_data_router(runtime.plugin_data, runtime.signer,
                                                    path_prefix=PUBLIC_PLUGIN_DATA_PREFIX,
                                                    records=runtime.plugin_records))
        callbacks = APIRouter(dependencies=[Depends(tool_admission(settings.master_key.get_secret_value(), None))])
        # 本机对话的创造模式替用户装个人插件：同一套接口，带的是本机会话的工具令牌（扩展经令牌交换签）
        callbacks.include_router(build_host_uploads_router(runtime.plugins.uploads, runtime.tools.verify,
                                                           path_prefix=PUBLIC_PLUGIN_UPLOADS_PREFIX))
        # 本机对话的创造模式替用户装个人技能：同一套接口（方案 tech-design-skill-creation §3.4）
        callbacks.include_router(build_host_installs_router(runtime.skills, runtime.tools.verify,
                                                            path_prefix=PUBLIC_SKILL_INSTALLS_PREFIX))
        # 本机宿主送文字来查敏感词：同一个检查接口与令牌，词表照样只在业务服务
        callbacks.include_router(content_safety_internal_router(
            runtime.content_safety, runtime.tools,
            lambda user_id, workspace_id: access.check(user_id, workspace_id, WORKSPACE_RESOURCE, Action.USE),
            path_prefix=PUBLIC_CONTENT_SAFETY_PREFIX))
        # 本机宿主来搜索（和交给服务商的网页读取）：服务商的 Key 只在业务服务
        callbacks.include_router(web_search_internal_router(
            runtime.web_search, runtime.tools, path_prefix=PUBLIC_WEB_SEARCH_PREFIX))
        app.include_router(callbacks)
    app.include_router(access_router(access, scoped_principal(identity, WORKSPACE_SCOPE),
                                     profiles=identity.users.get_many))
    app.include_router(models_router(runtime.models.catalog, runtime.models.recorder, access,
                                     scoped_principal(identity, MODELS_SCOPE), runtime.routed_http,
                                     probe_timeout=runtime.settings.model_probe_timeout_seconds))
    app.include_router(docparse_router(runtime.parsers, access, scoped_principal(identity, MODELS_SCOPE)))
    app.include_router(workflows_router(runtime.workflows.service, access, bound_principal(identity)))
    app.include_router(skills_router(runtime.skills, access, bound_principal(identity)))
    app.include_router(skill_submissions_router(runtime.skills.submissions, access, bound_principal(identity),
                                                kinds=runtime.skills.kinds))
    app.include_router(skill_layers_router(runtime.skills.layers, access, bound_principal(identity)))
    app.include_router(skill_runs_router(runtime.skills.run_query, access, bound_principal(identity)))
    app.include_router(knowledge_router(runtime.knowledge.admin, scoped_principal(identity, KNOWLEDGE_SCOPE)))
    app.include_router(reader_router(runtime.knowledge_reader, knowledge_reader(identity, access)))
    # MCP 端点是 ASGI 处理器（官方 SDK 的无状态流式 HTTP），外层自己判身份，挂成固定路径（mcp_endpoints.py）
    for server in runtime.mcp_servers:
        app.router.routes.append(Route(server.path, endpoint=server, methods=["GET", "POST", "DELETE"]))
    app.include_router(mcp_router(runtime.mcp.admin, scoped_principal(identity, TOOLS_SCOPE)))
    app.include_router(mcp_here_router(runtime.mcp.here, scoped_principal(identity, TOOLS_SCOPE)))
    app.include_router(mcp_me_router(runtime.mcp.me, bound_principal(identity)))
    app.include_router(mcp_oauth_router(runtime.mcp.login, bound_principal(identity)))
    # 网页嵌入（channels/web.py）也走这些对话接口：actor 认嵌入身份并按渠道、访客管住会话；
    # 运行详情（每一步的输入输出）不给嵌入身份看；附件按账号 + 访客分开（公开访问的访客共用一个渠道账号），上传按访客限次
    web = runtime.channels.web
    actor = conversation_actor(identity, access, web)
    no_embed = conversation_actor(identity, access)
    app.include_router(mention_router(runtime.mention_sources, actor))  # 排在会话路由前，见 mention_api
    limits = runtime.settings
    app.include_router(conversation_router(
        runtime.service, actor, runtime.feedback, runtime.scopes, embedded=web,
        turn_concurrency=runtime.backend.concurrency if runtime.backend else limits.turn_concurrency,
        turn_queue_size=limits.turn_queue_size, turn_queue_timeout=limits.turn_queue_timeout,
    ))
    app.include_router(build_plugin_pages_router(runtime.plugin_pages, runtime.service, actor))
    app.include_router(build_answer_modes_router(runtime.answer_modes, actor))
    app.include_router(chat_models_router(runtime.models.catalog, runtime.models.recorder, actor))
    app.include_router(citations_router(runtime.knowledge.citations, runtime.service, actor, runtime.links))
    app.include_router(debug_router(runtime.debug, runtime.service, no_embed))
    app.include_router(build_admin_router(runtime.runs, scoped_principal(identity, WORKSPACE_SCOPE)))
    app.include_router(insights_router(runtime.insights, scoped_principal(identity, WORKSPACE_SCOPE)))
    app.include_router(channels_router(runtime.channels.admin, scoped_principal(identity, WORKSPACE_SCOPE), web=web))
    app.include_router(web_channel_router(web))
    app.include_router(attachments_router(runtime.attachments.service, runtime.service, actor,
                                          admit_upload=web.admit_upload))
    app.include_router(artifacts_router(runtime.artifacts.service, runtime.service, actor,
                                        settle=runtime.artifact_observer.settle))
    app.include_router(documents_router(runtime.previews, runtime.service, actor, files=runtime.conversation_files,
                                        workspace=runtime.workspace_browser))
    setup = build_setup_service(runtime.global_sessionmaker, access)
    app.include_router(setup_router(setup))
    brand = BrandService(runtime.global_sessionmaker, setup.is_system_admin)
    runtime.plugins.service.add_system("branding", brand)
    info = SystemInfoService(runtime.settings.version, runtime.global_sessionmaker, host_dsh_version(runtime.host_http),
                             runtime.extensions)
    app.include_router(system_router(brand, info, bound_principal(identity)))
    app.include_router(jobs_router(runtime.jobs, bound_principal(identity), setup.is_system_admin))
    app.include_router(audit_router(runtime.audit.query, access, scoped_principal(identity, AUDIT_SCOPE)))
    app.include_router(web_search_router(runtime.web_search, scoped_principal(identity, WORKSPACE_SCOPE)))
    app.include_router(content_safety_router(runtime.content_safety.service, scoped_principal(identity, WORKSPACE_SCOPE)))
    # 插件路由的先后：上传那两组有固定路径（settings、uploads、device），要排在带 /{key} 的预置插件路由前；
    # /me/plugins 又要排在 /plugins 前
    app.include_router(plugins_my_uploads_router(runtime.plugins.uploads, bound_principal(identity),
                                                 builtin_of=runtime.plugins.service.effective))
    app.include_router(plugins_me_router(runtime.plugins.service, bound_principal(identity)))
    app.include_router(plugins_uploads_router(runtime.plugins.uploads, scoped_principal(identity, WORKSPACE_SCOPE)))
    app.include_router(plugins_router(runtime.plugins.service, scoped_principal(identity, WORKSPACE_SCOPE)))
    # 个人助理：/me/assistant 给员工自己，/assistant 给管理员（渠道页）
    app.include_router(build_my_assistant_router(runtime.assistant, bound_principal(identity)))
    app.include_router(build_assistant_admin_router(runtime.assistant, scoped_principal(identity, WORKSPACE_SCOPE)))
    # 定时任务：使用端「定时任务」页，只给本人
    app.include_router(build_schedules_router(runtime.schedules, bound_principal(identity)))
    # 站内通知（本人）：侧栏账号按钮旁的通知列表
    app.include_router(build_notifications_router(runtime.notifications, bound_principal(identity)))
    # 左栏菜单：成员读，管理员改
    app.include_router(sidebar_menu_router(runtime.sidebar_menu, bound_principal(identity),
                                           scoped_principal(identity, WORKSPACE_SCOPE)))
    hosts = runtime.backend.health(runtime) if runtime.backend else host_check(runtime.host_http)
    app.include_router(health_router((database_check(runtime.engine), hosts)))
    for router in runtime.extension_routers:
        app.include_router(router)
    install_api_docs(app, runtime.mcp_servers)  # 路由都挂好以后：文档里要有扩展的接口和 MCP 端点
    runtime.audit.install(app)  # 最后挂：记全部写接口
    runtime.channels.bind_app(app)  # 机器人回答里的图在进程内经这些接口取
    return app


def create_internal_app(runtime: Runtime) -> FastAPI:
    app = FastAPI(title="KnowWork internal", docs_url=None, redoc_url=None, openapi_url=None)
    settings = runtime.settings
    # 部署时宿主调模型走独立的模型网关进程（ops/model_gateway.py）；这里的同一个接口留给本机开发与单进程部署
    app.include_router(router_from_settings(settings, runtime.signer, runtime.models.catalog,
                                            upstream=runtime.upstream, http=runtime.routed_http))
    deadline = runtime.backend.deadline(runtime) if runtime.backend else None
    app.include_router(tools_router(runtime.tools, grants=runtime.grants.covers, deadline=deadline))
    app.include_router(skills_internal_router(runtime.skills.delivery))
    def member(user_id: str, workspace_id: str) -> bool:
        return runtime.access.check(user_id, workspace_id, WORKSPACE_RESOURCE, Action.USE)

    # worker 里的扩展替用户发起后台对话（评测等）：对话只能在这个进程里跑
    app.include_router(build_background_router(
        runtime.service, background_signer(settings.master_key.get_secret_value()), runtime.global_sessionmaker,
        member=member, background_model=runtime.models.catalog.background_model))
    # 宿主上的插件自己发起一轮前（定时任务到点）来这里激活对话：只认共享宿主的宿主令牌
    token = settings.host_token.get_secret_value()
    peers, admission, activations, access_provider = {}, [], [], None
    if runtime.backend is not None:
        peers, admission, activations, access_provider = runtime.backend.callbacks(runtime, app)
    app.include_router(build_activation_router(runtime.service, token, member=member,
                                               peers=peers, placements=runtime.backend.placements if peers else None,
                                               on_activated=runtime.channels.pusher.after_activation), dependencies=activations)
    # 共享宿主的官方存储（定时任务表、属主账本）存在这里：宿主换机器、重启都不丢（host_storage/，宿主令牌）
    app.include_router(build_host_storage_router(
        runtime.global_sessionmaker, token, access_provider=access_provider))
    # 共享宿主官方凭据服务的记录（个人助理机器人的密钥）存在这里：宿主的凭据文件在内存盘上（host_credentials/，宿主令牌）
    app.include_router(build_host_credentials_router(
        runtime.global_sessionmaker, settings.host_token.get_secret_value(),
        SecretBox.from_master_key(settings.master_key.get_secret_value(), HOST_CREDENTIALS_PURPOSE), access_provider=access_provider))
    callbacks = APIRouter(dependencies=[Depends(tool_admission(settings.master_key.get_secret_value(), deadline))])
    # 共享宿主里的插件存取插件数据：带这次调用所在会话的工具令牌，按里面的人存
    callbacks.include_router(build_plugin_data_router(
        runtime.plugin_data, runtime.signer, tool_tokens=runtime.tools.verify, records=runtime.plugin_records))
    # 宿主里的插件（例如扩展的造插件）替这段对话的用户装个人插件：同他自己上传，带的是这段对话的工具令牌
    callbacks.include_router(build_host_uploads_router(runtime.plugins.uploads, runtime.tools.verify))
    # 宿主里的插件（扩展的创造模式）替这段对话的用户装个人技能：同他自己在技能页上传，带的是这段对话的工具令牌
    callbacks.include_router(build_host_installs_router(runtime.skills, runtime.tools.verify))
    # 共享宿主运行中装空间插件：按开会话合同里的摘要来取压缩包，只认宿主令牌（方案 tech-design-shared-host-plugins §3.1）
    app.include_router(build_packages_router(runtime.plugins.uploads.blob, token, peers=peers),
                       dependencies=admission)
    # 宿主插件送文字来查敏感词：令牌是这段会话的工具令牌，成员资格按当前授权再判一次
    callbacks.include_router(content_safety_internal_router(runtime.content_safety, runtime.tools, member))
    # 宿主插件来联网搜索：同样带这段会话的工具令牌，插件还生不生效、配置够不够在服务里再判
    callbacks.include_router(web_search_internal_router(runtime.web_search, runtime.tools))
    if runtime.sandbox is not None:
        membership = ToolClearance(runtime.access, builtin=frozenset())
        app.include_router(sandbox_internal_router(runtime.tools, membership.member, deadline=deadline,
                                                   skill_env=_skill_env(runtime.skills.environment,
                                                                        proxied=runtime.sandbox.egress is not None),
                                                   ssh=runtime.sandbox.ssh, environment=runtime.sandbox.environment))
    if runtime.egress_router is not None:
        app.include_router(runtime.egress_router)
    for router in runtime.extension_internal_routers:
        callbacks.include_router(router)
    app.include_router(callbacks)
    return app
