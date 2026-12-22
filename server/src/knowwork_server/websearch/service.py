"""联网搜索的服务（方案 tech-design-web-search 4.4、4.5）。

- 空间设置（空间所有者、管理员）：用哪家搜索、它的 Key、服务地址、每次来源数、带不带用户原话、网页读取方式。Key 加密存
  （同模型厂商、文档解析），只写不读、只回末四位；不传是不改，传空串是清掉；换服务商清掉原来的 Key。
- 编会话档案时问 session_settings()、session_denied()（装配时登记成预置插件的会话钩子）：读取用哪种方式、要收掉哪个工具
  （设置缓存几秒，改完很快生效）。
- 宿主回调（会话工具令牌）：search()、fetch() 每次按当前授权再核对一遍——还是空间成员、联网搜索插件对这个人仍生效、
  设置仍允许——再交给服务商，成功后按天按人记一次用量。自己抓的读取不经这里。
"""

import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Annotated, Literal, Protocol

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..access.rls import set_workspace
from ..access.vocab import WORKSPACE_RESOURCE, Action
from ..models.crypto import SecretBox, SecretError, last4
from .models import FETCH_LOCAL, FETCH_PROVIDER, WebSearchSetting, WebSearchUsageDaily
from .providers import FetchOutcome, ProviderConfig, SearchOutcome, WebProvider, WebProviderError, WebProviders

PLUGIN_KEY = "web-search"  # 预置插件的键（plugins/catalog.py）
SEARCH_TOOL, FETCH_TOOL = "web_search", "web_fetch"  # 官方 dsh-tool-web 登记的工具名
SECRET_SCOPE = "web-search"  # 加密时的关联数据：解不开别处的密文
CACHE_SECONDS = 5.0
DEFAULT_COUNT = 10
MAX_COUNT = 50

PluginsOf = Callable[[str, str], Awaitable[tuple[str, ...]]]


class AccessChecker(Protocol):
    def check(self, user_id: str, workspace_id: str, resource: str, action: str) -> bool: ...


class Forbidden(Exception):
    """管理接口：不是空间所有者或管理员。"""


class Invalid(ValueError):
    """设置不合规；message 直接给管理员看。"""


class Denied(Exception):
    """宿主回调被拒：status、code 给接口用，message 给模型看。"""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


@dataclass(frozen=True)
class Caller:
    workspace_id: str
    user_id: str
    session_id: str


@dataclass(frozen=True)
class WebSetup:
    """编会话档案用：search 能不能搜索；fetch 读取方式（local 自己抓 / remote 交给服务商）。"""

    search: bool
    fetch: Literal["local", "remote"]


@dataclass(frozen=True)
class ProviderView:
    id: str
    label: str
    description: str
    key_help: str
    default_base_url: str
    max_results: int
    can_fetch: bool


@dataclass(frozen=True)
class UsageRow:
    user_id: str
    provider: str
    searches: int
    fetches: int


@dataclass(frozen=True)
class SettingView:
    provider: str | None
    api_key_set: bool
    api_key_last4: str | None
    base_url: str
    count: int
    send_question: bool
    fetch_mode: str
    updated_at: datetime | None
    providers: tuple[ProviderView, ...]
    usage_month: str            # 本月（UTC），YYYY-MM
    usage: tuple[UsageRow, ...]  # 本月按人按服务商


@dataclass(frozen=True)
class ProbeView:
    ok: bool
    message: str
    latency_ms: int


def _clean_url(value: str) -> str:
    value = value.strip().rstrip("/")
    if value and (not value.startswith(("http://", "https://")) or " " in value):
        raise ValueError("服务地址要以 http:// 或 https:// 开头")
    return value


class SettingSave(BaseModel):
    """保存设置。api_key：不传（None）保持原样，空串清掉，其余是新 Key。provider 为 None 是不开搜索。"""

    model_config = ConfigDict(extra="forbid")

    provider: Annotated[str | None, Field(max_length=16)] = None
    api_key: Annotated[str | None, Field(max_length=500)] = None
    base_url: Annotated[str, Field(max_length=500)] = ""
    count: Annotated[int, Field(ge=1, le=MAX_COUNT)] = DEFAULT_COUNT
    send_question: bool = True
    fetch_mode: Literal["local", "provider"] = FETCH_LOCAL

    _url = field_validator("base_url")(_clean_url)


class SettingTest(BaseModel):
    """测试连接：用表单里还没保存的值测；Key 不填时用已存的（同一家时）。"""

    model_config = ConfigDict(extra="forbid")

    provider: Annotated[str, Field(max_length=16)]
    api_key: Annotated[str | None, Field(max_length=500)] = None
    base_url: Annotated[str, Field(max_length=500)] = ""

    _url = field_validator("base_url")(_clean_url)


def _month_start(today: date) -> date:
    return today.replace(day=1)


class WebSearchService:
    def __init__(self, sessionmaker: async_sessionmaker, master_key: str, access: AccessChecker,
                 providers: WebProviders, *, plugins_of: PluginsOf, sandbox: bool,
                 http: httpx.AsyncClient | None = None, clock: Callable[[], float] = time.monotonic,
                 today: Callable[[], date] = lambda: datetime.now(UTC).date()) -> None:
        """sandbox：部署开没开会话沙箱（云端自己抓的读取在会话容器里跑）。http 给测试注入模拟传输。"""
        self.providers = providers
        self._sessionmaker = sessionmaker
        self._box = SecretBox.from_master_key(master_key)
        self._access = access
        self._plugins_of = plugins_of
        self._sandbox = sandbox
        self._http = http
        self._clock = clock
        self._today = today
        self._setups: dict[str, tuple[float, WebSetup]] = {}

    # -- 共用 -------------------------------------------------------------------------------------------------

    @asynccontextmanager
    async def _tx(self, workspace_id: str) -> AsyncIterator[AsyncSession]:
        async with self._sessionmaker() as session, session.begin():
            await set_workspace(session, workspace_id)
            yield session

    def _client(self) -> httpx.AsyncClient:
        # 默认认部署的 HTTPS_PROXY（客户经公司代理上网时照样能用），同模型网关
        if self._http is None:
            self._http = httpx.AsyncClient()
        return self._http

    def _decrypt(self, row: WebSearchSetting) -> str | None:
        if not row.api_key_ciphertext:
            return None
        try:
            return self._box.decrypt(row.api_key_ciphertext, workspace_id=row.workspace_id, provider_id=SECRET_SCOPE)
        except SecretError:
            return None  # 换了主密钥或被改过：当作没填，重新填一次就好

    def _require_admin(self, actor: str, workspace_id: str) -> None:
        if not self._access.check(actor, workspace_id, WORKSPACE_RESOURCE, Action.EDIT):
            raise Forbidden()

    def _forget(self, workspace_id: str) -> None:
        self._setups.pop(workspace_id, None)

    # -- 空间设置 ---------------------------------------------------------------------------------------------

    async def view(self, actor: str, workspace_id: str) -> SettingView:
        self._require_admin(actor, workspace_id)
        async with self._tx(workspace_id) as session:
            row = await session.get(WebSearchSetting, workspace_id)
            usage = await self._usage(session, workspace_id)
        return self._view(row, usage)

    def _view(self, row: WebSearchSetting | None, usage: tuple[UsageRow, ...]) -> SettingView:
        providers = tuple(ProviderView(id=p.id, label=p.label, description=p.description, key_help=p.key_help,
                                       default_base_url=p.default_base_url, max_results=p.max_results,
                                       can_fetch=p.can_fetch) for p in self.providers.all())
        month = _month_start(self._today()).strftime("%Y-%m")
        if row is None:
            return SettingView(provider=None, api_key_set=False, api_key_last4=None, base_url="", count=DEFAULT_COUNT,
                               send_question=True, fetch_mode=FETCH_LOCAL, updated_at=None, providers=providers,
                               usage_month=month, usage=usage)
        return SettingView(provider=row.provider, api_key_set=bool(row.api_key_ciphertext),
                           api_key_last4=row.api_key_last4, base_url=row.base_url, count=row.count,
                           send_question=row.send_question, fetch_mode=row.fetch_mode, updated_at=row.updated_at,
                           providers=providers, usage_month=month, usage=usage)

    async def _usage(self, session: AsyncSession, workspace_id: str) -> tuple[UsageRow, ...]:
        rows = await session.execute(
            select(WebSearchUsageDaily.user_id, WebSearchUsageDaily.provider,
                   func.sum(WebSearchUsageDaily.searches), func.sum(WebSearchUsageDaily.fetches))
            .where(WebSearchUsageDaily.workspace_id == workspace_id,
                   WebSearchUsageDaily.day >= _month_start(self._today()))
            .group_by(WebSearchUsageDaily.user_id, WebSearchUsageDaily.provider)
            .order_by(func.sum(WebSearchUsageDaily.searches).desc()))
        return tuple(UsageRow(user_id=user_id, provider=provider, searches=int(searches or 0),
                              fetches=int(fetches or 0)) for user_id, provider, searches, fetches in rows)

    async def save(self, actor: str, workspace_id: str, body: SettingSave) -> SettingView:
        self._require_admin(actor, workspace_id)
        provider = self.providers.get(body.provider)
        if body.provider is not None and provider is None:
            raise Invalid("没有这个搜索服务商")
        async with self._tx(workspace_id) as session:
            row = await session.get(WebSearchSetting, workspace_id, with_for_update=True)
            if row is None:
                row = WebSearchSetting(workspace_id=workspace_id)
                session.add(row)
            if row.provider != body.provider:  # 换服务商：一家的 Key 不能发给另一家
                row.api_key_ciphertext, row.api_key_last4 = None, None
            row.provider = body.provider
            if body.api_key is not None:
                key = body.api_key.strip()
                if key and body.provider is not None:
                    row.api_key_ciphertext = self._box.encrypt(key, workspace_id=workspace_id,
                                                               provider_id=SECRET_SCOPE)
                    row.api_key_last4 = last4(key)
                else:
                    row.api_key_ciphertext, row.api_key_last4 = None, None
            if provider is not None and not row.api_key_ciphertext:
                raise Invalid(f"要填 {provider.label} 的 API Key")
            if body.fetch_mode == FETCH_PROVIDER and (provider is None or not provider.can_fetch):
                raise Invalid("选的服务商不能读取网页，网页读取只能用「自己抓」")
            row.base_url = body.base_url if provider is not None else ""
            row.count = min(body.count, provider.max_results) if provider is not None else body.count
            row.send_question = body.send_question
            row.fetch_mode = body.fetch_mode
            row.updated_by = actor
            await session.flush()
            await session.refresh(row)
            usage = await self._usage(session, workspace_id)
        self._forget(workspace_id)
        return self._view(row, usage)

    async def test(self, actor: str, workspace_id: str, body: SettingTest) -> ProbeView:
        self._require_admin(actor, workspace_id)
        provider = self.providers.get(body.provider)
        if provider is None:
            raise Invalid("没有这个搜索服务商")
        key = (body.api_key or "").strip()
        if not key:
            async with self._tx(workspace_id) as session:
                row = await session.get(WebSearchSetting, workspace_id)
            key = (self._decrypt(row) or "") if row is not None and row.provider == body.provider else ""
        if not key:
            raise Invalid(f"要填 {provider.label} 的 API Key")
        started = self._clock()
        try:
            await provider.test(ProviderConfig(api_key=key, base_url=body.base_url), http=self._client())
        except WebProviderError as error:
            return ProbeView(ok=False, message=error.message, latency_ms=int((self._clock() - started) * 1000))
        return ProbeView(ok=True, message="连接正常", latency_ms=int((self._clock() - started) * 1000))

    # -- 编会话档案 -------------------------------------------------------------------------------------------

    async def setup(self, workspace_id: str) -> WebSetup:
        cached = self._setups.get(workspace_id)
        now = self._clock()
        if cached is not None and now - cached[0] < CACHE_SECONDS:
            return cached[1]
        async with self._tx(workspace_id) as session:
            row = await session.get(WebSearchSetting, workspace_id)
        search = row is not None and self.providers.get(row.provider) is not None and bool(row.api_key_ciphertext)
        remote = search and row is not None and row.fetch_mode == FETCH_PROVIDER
        setup = WebSetup(search=search, fetch="remote" if remote else "local")
        self._setups[workspace_id] = (now, setup)
        return setup

    async def session_settings(self, workspace_id: str, user_id: str) -> dict[str, str]:
        """会话合同的 pluginSettings["web-search"]（plugins/hooks.py 的 settings）：宿主插件 web-access 按它决定怎么读网页。"""
        return {"fetch": (await self.setup(workspace_id)).fetch}

    async def session_denied(self, workspace_id: str, user_id: str, device: bool) -> tuple[str, ...]:
        """这段对话要收掉的工具（plugins/hooks.py 的 denied）：没配服务商就没有搜索；自己抓在云端要会话沙箱，部署没开时收掉读取，
        不悄悄换成收费的服务商读取。用户设备上自己抓在他的电脑上跑，不看部署的沙箱。"""
        setup = await self.setup(workspace_id)
        fetchable = setup.fetch == "remote" or device or self._sandbox
        return (*(() if setup.search else (SEARCH_TOOL,)), *(() if fetchable else (FETCH_TOOL,)))

    # -- 宿主回调 ---------------------------------------------------------------------------------------------

    async def _authorized(self, caller: Caller) -> tuple[WebSearchSetting, WebProvider, ProviderConfig]:
        if not self._access.check(caller.user_id, caller.workspace_id, WORKSPACE_RESOURCE, Action.USE):
            raise Denied(403, "forbidden", "已经不是这个空间的成员")
        if PLUGIN_KEY not in await self._plugins_of(caller.workspace_id, caller.user_id):
            raise Denied(403, "disabled", "联网搜索插件对你没有开启")
        async with self._tx(caller.workspace_id) as session:
            row = await session.get(WebSearchSetting, caller.workspace_id)
        provider = self.providers.get(row.provider) if row is not None else None
        key = self._decrypt(row) if row is not None else None
        if row is None or provider is None or not key:
            raise Denied(409, "not_configured", "这个空间还没有配置联网搜索服务商，请空间管理员在插件「联网搜索」里配置")
        return row, provider, ProviderConfig(api_key=key, base_url=row.base_url)

    async def search(self, caller: Caller, query: str, *, max_results: int | None, question: str) -> SearchOutcome:
        row, provider, config = await self._authorized(caller)
        limit = row.count if max_results is None else min(row.count, max_results)
        outcome = await provider.search(config, query, count=max(1, min(limit, provider.max_results)),
                                        question=question if row.send_question else "", http=self._client())
        await self._record(caller, provider.id, searches=1)
        return outcome

    async def fetch(self, caller: Caller, url: str) -> FetchOutcome:
        row, provider, config = await self._authorized(caller)
        if row.fetch_mode != FETCH_PROVIDER or not provider.can_fetch:
            raise Denied(409, "fetch_local", "这个空间的网页读取是在对话里自己抓，不经服务商")
        outcome = await provider.fetch(config, url, http=self._client())
        await self._record(caller, provider.id, fetches=1)
        return outcome

    async def _record(self, caller: Caller, provider: str, *, searches: int = 0, fetches: int = 0) -> None:
        statement = insert(WebSearchUsageDaily).values(
            workspace_id=caller.workspace_id, day=self._today(), user_id=caller.user_id, provider=provider,
            searches=searches, fetches=fetches)
        statement = statement.on_conflict_do_update(
            index_elements=["workspace_id", "day", "user_id", "provider"],
            set_={"searches": WebSearchUsageDaily.searches + statement.excluded.searches,
                  "fetches": WebSearchUsageDaily.fetches + statement.excluded.fetches})
        async with self._tx(caller.workspace_id) as session:
            await session.execute(statement)
