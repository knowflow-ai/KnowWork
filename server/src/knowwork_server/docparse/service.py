"""文档解析服务（MinerU）的运行时配置：管理员在「模型 → 文档解析」里填，保存后几秒内生效，不用重启。

- 全平台共用一份：存在平台配置所在的空间（PLATFORM_WORKSPACE_ID）名下，系统管理员在「系统设置」里改，所有空间都用它；
- 读配置（current）：有配置行就以它为准（停用即「没配」），没有就用部署时的环境变量；缓存 5 秒，
  业务服务与 worker 每次解析前都来取，管理员改完不用重启；
- 令牌：MinerU 前面有网关要令牌时才填，加密存（同模型厂商的密钥），只回显末四位；
- 测试连接：取 MinerU 的 /openapi.json，核对有解析接口，分清「连不上」「令牌不对」「不是 MinerU」；
- VLM 推理服务地址（server_url，常见 30000 端口）是给 MinerU 用的：MinerU 的 vlm、hybrid 后端去访问它，KnowWork 不直连，
  所以测试连接不测它；没配时知识库要它的 hybrid 后端退回 pipeline；
- 解析模式（backend）：auto 不强制，按用途定（知识库 hybrid-http-client、附件 pipeline）；也可以强制 vlm-http-client、
  hybrid-http-client 或 pipeline，附件与知识库都按它走。hybrid 自动判断版面有时效果不好，整页交给 VLM 更稳。
  选了要 VLM 服务的模式就必须填地址，保存时拦住，不让它悄悄退回 pipeline；
- 会话附件与扩展共用这一份（档位、图片解析增强各自按用途定，不在这里配）；
- 部署方式（kind）：内置的是本地部署的 MinerU；扩展登记的别的方式（kinds.py）地址固定、必须有令牌，VLM 服务地址与
  解析模式对它不适用（启用时才要求令牌）。换部署方式时原来的令牌一律清掉（一家的令牌不能发给另一家）；存的部署方式没有扩展登记
  （扩展没启用）时当作没配，不退回环境变量；测试连接只用同一种部署方式下存的令牌。
"""

import logging
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Annotated, Literal

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..access.members import PLATFORM_WORKSPACE_ID
from ..access.rls import set_workspace
from ..attachments.mineru import HTTP_CLIENT_BACKENDS, MinerUError
from ..attachments.mineru_v4 import discover
from ..attachments.settings import AttachmentSettings
from ..models.crypto import SecretBox, SecretError, last4
from .kinds import SELF_HOSTED, ParserKind, ParserKinds
from .models import DocumentParserRow

log = logging.getLogger(__name__)

CACHE_SECONDS = 5.0
SECRET_SCOPE = "document-parser"  # 加密时的关联数据：解不开别处的密文
PROBE_TIMEOUT = 10.0
Lang = Literal["ch", "en", "japan", "korean", "chinese_cht", "latin", "arabic", "cyrillic", "devanagari"]
Backend = Literal["auto", "vlm-http-client", "hybrid-http-client", "pipeline",
                  "v4-auto", "v4-flash", "v4-basic", "v4-standard", "v4-advanced"]
AUTO = "auto"


@dataclass(frozen=True)
class ParserConfig:
    """解析时用的配置。source：settings 是界面里配的，env 是部署时的环境变量。"""

    base_url: str
    api_key: str | None
    lang: str
    max_concurrency: int
    source: str
    server_url: str | None = None  # VLM 推理服务；不配时要它的后端退回 pipeline
    backend: str | None = None     # 强制的解析模式；None 是自动（按调用方的默认）
    kind: str = SELF_HOSTED        # 部署方式；不是本地部署的由登记它的扩展造客户端


@dataclass(frozen=True)
class KindView:
    """「部署方式」里的一项。fixed_url：地址固定（扩展登记的），界面只让填令牌。"""

    kind: str
    label: str
    fixed_url: bool
    notice: str
    token_help: str


SELF_HOSTED_VIEW = KindView(kind=SELF_HOSTED, label="本地部署", fixed_url=False, notice="", token_help="")


class ParserError(Exception):
    """保存的配置不合规（部署方式没登记、缺令牌）：接口回 422，message 直接给管理员看。"""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


@dataclass(frozen=True)
class ParserView:
    """管理页看到的：现在用的是哪份配置，以及界面里存的值（令牌只给末四位）。"""

    source: str               # settings | env | none
    enabled: bool
    base_url: str
    server_url: str
    backend: str
    api_key_set: bool
    api_key_last4: str | None
    lang: str
    max_concurrency: int
    updated_at: datetime | None
    kind: str = SELF_HOSTED
    available: bool = True                    # 存的部署方式现在能用（登记它的扩展启用着）
    kinds: tuple[KindView, ...] = (SELF_HOSTED_VIEW,)


@dataclass(frozen=True)
class ProbeView:
    ok: bool
    message: str
    latency_ms: int
    version: str | None = None
    tiers: tuple[str, ...] = ()


def _clean_url(value: str) -> str:
    value = value.strip().rstrip("/")
    if not value.startswith(("http://", "https://")) or " " in value:
        raise ValueError("地址要以 http:// 或 https:// 开头，例如 http://mineru:8000")
    return value


def _optional_url(value: str) -> str:
    """扩展登记的部署方式不用填地址，空着就是空着；本地部署时要不要填由模型校验拦。"""
    return _clean_url(value) if value.strip() else ""


class ParserSave(BaseModel):
    """保存界面里的配置。api_key：不传（None）保持原样，空字符串清掉，其余是新令牌。"""

    model_config = ConfigDict(extra="forbid")
    kind: Annotated[str, Field(max_length=16)] = SELF_HOSTED
    enabled: bool = True
    base_url: Annotated[str, Field(max_length=500)] = ""
    server_url: Annotated[str, Field(max_length=500)] = ""  # 空字符串是不用 VLM 服务
    backend: Backend = AUTO
    api_key: Annotated[str | None, Field(max_length=500)] = None
    lang: Lang = "ch"
    max_concurrency: Annotated[int, Field(ge=1, le=64)] = 3

    _url = field_validator("base_url")(_optional_url)
    _vlm = field_validator("server_url")(_optional_url)

    @model_validator(mode="after")
    def _self_hosted_needs(self) -> "ParserSave":
        if self.kind != SELF_HOSTED:
            return self
        if not self.base_url:
            raise ValueError("要填 MinerU 的地址，例如 http://mineru:8000")
        if self.enabled and self.backend in HTTP_CLIENT_BACKENDS and not self.server_url:
            raise ValueError("VLM、hybrid 模式要填 VLM 服务地址；没有 VLM 服务时选 pipeline 或自动")
        return self


class ParserTest(BaseModel):
    """测试连接：用表单里还没保存的值测；令牌不填时用已存的。"""

    model_config = ConfigDict(extra="forbid")
    kind: Annotated[str, Field(max_length=16)] = SELF_HOSTED
    base_url: Annotated[str, Field(max_length=500)] = ""
    api_key: Annotated[str | None, Field(max_length=500)] = None

    _url = field_validator("base_url")(_optional_url)

    @model_validator(mode="after")
    def _self_hosted_needs_url(self) -> "ParserTest":
        if self.kind == SELF_HOSTED and not self.base_url:
            raise ValueError("要填 MinerU 的地址，例如 http://mineru:8000")
        return self


class DocumentParsers:
    def __init__(self, sessionmaker: async_sessionmaker, master_key: str, env: AttachmentSettings | None = None, *,
                 http: httpx.AsyncClient | None = None, clock: Callable[[], float] = time.monotonic,
                 kinds: ParserKinds | None = None) -> None:
        self.kinds = kinds or ParserKinds()  # 扩展登记的部署方式；同一个实例交给取客户端的一方（MinerUProvider）
        self._sessionmaker = sessionmaker
        self._box = SecretBox.from_master_key(master_key)
        self._env = env or AttachmentSettings()
        self._http = http
        self._clock = clock
        self._cache: tuple[float, ParserConfig | None] | None = None

    @asynccontextmanager
    async def _tx(self) -> AsyncIterator[AsyncSession]:
        async with self._sessionmaker() as session, session.begin():
            await set_workspace(session, PLATFORM_WORKSPACE_ID)
            yield session

    async def _row(self, session: AsyncSession, *, lock: bool = False) -> DocumentParserRow | None:
        return await session.get(DocumentParserRow, PLATFORM_WORKSPACE_ID, with_for_update=lock)

    async def current(self, workspace_id: str) -> ParserConfig | None:
        """解析前取配置；None 是没配（或界面里停用了）。缓存几秒，改完很快生效。
        workspace_id 是调用者所在的空间：现在所有空间用同一份平台配置，参数留着给以后按空间区分用。"""
        cached = self._cache
        now = self._clock()
        if cached and now - cached[0] < CACHE_SECONDS:
            return cached[1]
        async with self._tx() as session:
            row = await self._row(session)
            config = self._config(row) if row is not None else self._from_env()
        self._cache = (now, config)
        return config

    def _config(self, row: DocumentParserRow) -> ParserConfig | None:
        if not row.enabled:
            return None
        if row.kind != SELF_HOSTED:
            found, secret = self.kinds.get(row.kind), self._secret(row)
            if found is None or not secret:
                return None
            return ParserConfig(base_url=found.base_url, api_key=secret, lang=row.lang,
                                max_concurrency=row.max_concurrency, source="settings", kind=row.kind)
        if not row.base_url:
            return None
        return ParserConfig(base_url=row.base_url, api_key=self._secret(row), lang=row.lang,
                            max_concurrency=row.max_concurrency, source="settings", server_url=row.server_url or None,
                            backend=None if row.backend == AUTO else row.backend)

    def _from_env(self) -> ParserConfig | None:
        env = self._env
        if not env.mineru_configured:
            return None
        return ParserConfig(base_url=env.mineru_base_url, api_key=None, lang=env.mineru_lang,
                            max_concurrency=env.mineru_max_concurrency, source="env",
                            server_url=env.mineru_server_url or None)

    def _secret(self, row: DocumentParserRow) -> str | None:
        if not row.api_key_ciphertext:
            return None
        try:
            return self._box.decrypt(row.api_key_ciphertext, workspace_id=row.workspace_id, provider_id=SECRET_SCOPE)
        except SecretError:  # 换了主密钥：当作没有令牌，测试连接时会提示令牌不对
            return None

    def _kind_views(self) -> tuple[KindView, ...]:
        return (SELF_HOSTED_VIEW, *(KindView(kind=k.kind, label=k.label, fixed_url=True, notice=k.notice,
                                             token_help=k.token_help) for k in self.kinds.all()))

    async def view(self) -> ParserView:
        async with self._tx() as session:
            row = await self._row(session)
        kinds = self._kind_views()
        if row is not None:
            found = self.kinds.get(row.kind)
            return ParserView(source="settings", enabled=row.enabled,
                              base_url=found.base_url if found is not None else row.base_url,
                              server_url=row.server_url or "", backend=row.backend or AUTO,
                              api_key_set=bool(row.api_key_ciphertext), api_key_last4=row.api_key_last4,
                              lang=row.lang, max_concurrency=row.max_concurrency, updated_at=row.updated_at,
                              kind=row.kind, available=row.kind == SELF_HOSTED or found is not None, kinds=kinds)
        env = self._env
        return ParserView(source="env" if env.mineru_configured else "none", enabled=env.mineru_configured,
                          base_url=env.mineru_base_url, server_url=env.mineru_server_url, backend=AUTO,
                          api_key_set=False, api_key_last4=None, lang=env.mineru_lang,
                          max_concurrency=env.mineru_max_concurrency, updated_at=None, kinds=kinds)

    def _registered(self, kind: str) -> ParserKind | None:
        """保存、测试时认部署方式：本地部署的是 None，没登记的报错。"""
        if kind == SELF_HOSTED:
            return None
        found = self.kinds.get(kind)
        if found is None:
            raise ParserError("没有这种部署方式（提供它的扩展没有启用）")
        return found

    async def save(self, actor: str, body: ParserSave) -> ParserView:
        registered = self._registered(body.kind)
        key = body.api_key.strip() if body.api_key is not None else None
        async with self._tx() as session:
            row = await self._row(session, lock=True)
            switched = row is not None and row.kind != body.kind
            keeps_token = row is not None and not switched and bool(row.api_key_ciphertext)
            # 停用时不要求令牌（停用就是没配，用不到它）
            if registered is not None and body.enabled and not key and not (key is None and keeps_token):
                raise ParserError("要填 Token")
            if row is None:
                row = DocumentParserRow(workspace_id=PLATFORM_WORKSPACE_ID, kind=body.kind)
                session.add(row)
            row.kind, row.enabled, row.lang = body.kind, body.enabled, body.lang
            row.base_url = registered.base_url if registered is not None else body.base_url
            row.server_url = None if registered or body.backend.startswith("v4-") else body.server_url or None
            row.backend = AUTO if registered is not None else body.backend
            row.max_concurrency, row.updated_by = body.max_concurrency, actor
            if key is not None or switched:  # 换了部署方式又没给新令牌：原来的清掉
                row.api_key_ciphertext = self._box.encrypt(key, workspace_id=row.workspace_id,
                                                           provider_id=SECRET_SCOPE) if key else None
                row.api_key_last4 = last4(key) if key else None
        self._cache = None
        return await self.view()

    async def probe(self, body: ParserTest) -> ProbeView:
        """本地部署的取 /openapi.json：连得上、令牌对、有 MinerU 的解析接口才算通；登记的交给它自己测。"""
        try:
            registered = self._registered(body.kind)
        except ParserError as error:
            return ProbeView(False, error.message, 0)
        api_key = body.api_key.strip() if body.api_key is not None else await self._saved_key(body.kind)
        if registered is not None:
            return await self._probe_registered(registered, api_key)
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        started = self._clock()
        try:
            client = self._http or httpx.AsyncClient(timeout=PROBE_TIMEOUT)
            try:
                response = await client.get(f"{body.base_url}/openapi.json", headers=headers, timeout=PROBE_TIMEOUT)
                try:
                    schema = response.json() if response.is_success else {}
                    paths = schema.get("paths") if isinstance(schema, dict) else None
                except ValueError:
                    paths = None
                if isinstance(paths, dict) and ("/tasks" in paths or "/file_parse" in paths):
                    return ProbeView(True, "连接正常，MinerU 3.x", self._elapsed(started), "3.x")
                # 4.5.8 可关闭 OpenAPI，健康接口的 version 才是发布版本。
                try:
                    v4 = await discover(client, body.base_url, headers)
                except MinerUError as error:
                    return ProbeView(False, error.message, self._elapsed(started))
                if v4:
                    # health 和 tiers 是公开端点，令牌错误不能显示连接正常。
                    usage = await client.get(f"{body.base_url}/v1/usage", headers=headers, timeout=PROBE_TIMEOUT)
                    if usage.status_code in (401, 403):
                        return ProbeView(False, "服务要求令牌，或令牌不对", self._elapsed(started))
                    if not usage.is_success:
                        return ProbeView(False, f"解析服务用量接口返回 HTTP {usage.status_code}，请检查服务和网关配置",
                                         self._elapsed(started))
                    return ProbeView(True, f"MinerU {v4.version} 可访问，Office 原件使用 Flash",
                                     self._elapsed(started), v4.version, v4.tiers)
            finally:
                if self._http is None:
                    await client.aclose()
        except httpx.HTTPError:
            return ProbeView(False, "连不上这个地址：检查地址、端口，以及业务服务和 worker 所在机器能否访问到它",
                             self._elapsed(started))
        elapsed = self._elapsed(started)
        if response.status_code in (401, 403):
            return ProbeView(False, "服务要求令牌，或令牌不对", elapsed)
        if response.status_code != 200:
            return ProbeView(False, f"服务返回了 HTTP {response.status_code}，看起来不是 MinerU 的接口地址", elapsed)
        return ProbeView(False, "未识别到支持的 MinerU 服务，请确认是 3.x 或 4.5.8 的 API 地址", elapsed)

    async def _probe_registered(self, kind: ParserKind, api_key: str | None) -> ProbeView:
        if not api_key:
            return ProbeView(False, "先填 Token 再测试", 0)
        started = self._clock()
        try:
            ok, message = await kind.probe(api_key)
        except Exception:  # 扩展的测试出了意外：当作没通，不把异常带到界面上
            log.exception("probing document parser kind %s failed", kind.kind)
            ok, message = False, "测试时出错了，请稍后再试"
        return ProbeView(ok, message, self._elapsed(started))

    async def _saved_key(self, kind: str) -> str | None:
        """只用同一种部署方式下存的令牌：测本地部署的 MinerU 时不能把在线服务的令牌带过去，反过来也一样。"""
        async with self._tx() as session:
            row = await self._row(session)
        return self._secret(row) if row is not None and row.kind == kind else None

    def _elapsed(self, started: float) -> int:
        return max(0, int((self._clock() - started) * 1000))
