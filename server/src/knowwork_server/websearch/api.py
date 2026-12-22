"""联网搜索的接口。

空间所有者、管理员（插件「联网搜索」详情里的设置块）：
- GET  /api/workspaces/{ws}/web-search        登记了哪些服务商、本空间的设置（Key 只回末四位）、本月用量
- PUT  /api/workspaces/{ws}/web-search        保存设置（Key 不传不改，空串清掉；换服务商清掉原来的 Key）
- POST /api/workspaces/{ws}/web-search/test   用表单里的值测试连接，不保存（会产生一次服务商调用）

宿主回调（宿主插件 web-access 的提供方；令牌是这段会话的工具令牌，同内容安全）：
- POST /internal/extensions/web/search   {query, maxResults?, question?} → 官方 WebSearchResult 的样子
- POST /internal/extensions/web/fetch    {url} → 官方 WebFetchResult 的样子（只在网页读取交给服务商时用）
登记了原生应用（桌面端）时，同一套回调在公开端口的 /api/extensions/web 下再挂一份，给本机宿主用。回调不进接口文档、
不逐次记审计（用量另记，见 service.py）。错误统一为 {"error": {"code", "message"}}，message 直接给模型看。
"""

from collections.abc import Awaitable, Callable
from dataclasses import asdict
from typing import Annotated, Any, Protocol

from fastapi import APIRouter, Depends, Header, HTTPException, Path
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from ..auth.principal import Principal
from ..tools.service import ToolAccessError
from ..tools.tokens import ToolTokenClaims
from .providers import WebProviderError
from .service import Caller, Denied, Forbidden, Invalid, SettingSave, SettingTest, WebSearchService

IdPath = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]
PREFIX = "/internal/extensions/web"
PUBLIC_PREFIX = "/api/extensions/web"
MAX_QUERY = 1000
MAX_QUESTION = 4000
MAX_URL = 2048
# 服务商的几类错误对到的状态码（宿主只看 code 和 message）
PROVIDER_STATUS = {"unauthorized": 424, "quota": 424, "rate_limited": 429, "not_found": 404, "invalid": 422,
                   "unavailable": 502}


class TokenVerifier(Protocol):
    def verify(self, token: str) -> ToolTokenClaims: ...


class SearchBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    query: str = Field(min_length=1, max_length=MAX_QUERY)
    max_results: int | None = Field(default=None, ge=1, le=100, alias="maxResults")
    question: str = Field(default="", max_length=MAX_QUESTION)


class FetchBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(min_length=1, max_length=MAX_URL, pattern=r"^https?://\S+$")


def build_router(service: WebSearchService, current_principal: Callable[..., Awaitable[Principal]]) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/web-search", tags=["web-search"])
    Who = Annotated[Principal, Depends(current_principal)]
    denied = "只有空间所有者和管理员能配置联网搜索"

    @router.get("")
    async def view(workspace_id: IdPath, who: Who) -> dict:
        """联网搜索设置
        登记了哪些搜索服务商、这个空间选的是哪家、Key 填没填（只给末四位）、网页读取方式，以及本月按人的调用次数。"""
        try:
            return asdict(await service.view(who.user_id, workspace_id))
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=denied) from error

    @router.put("")
    async def save(workspace_id: IdPath, body: SettingSave, who: Who) -> dict:
        """保存联网搜索设置
        api_key 不传就是不改，传空串是清掉；换服务商时原来的 Key 一起清掉。选了服务商就要有它的 Key；网页读取交给服务商时，
        这家要能读取网页。5 秒内对新开、恢复的对话生效。"""
        try:
            return asdict(await service.save(who.user_id, workspace_id, body))
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=denied) from error
        except Invalid as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/test")
    async def test(workspace_id: IdPath, body: SettingTest, who: Who) -> dict:
        """测试联网搜索服务商
        用表单里的值（Key 不填时用已存的）调一次服务商最省的接口，不保存；会产生一次调用费用。"""
        try:
            return asdict(await service.test(who.user_id, workspace_id, body))
        except Forbidden as error:
            raise HTTPException(status_code=403, detail=denied) from error
        except Invalid as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    return router


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": {"code": code, "message": message}})


def build_internal_router(service: WebSearchService, tokens: TokenVerifier, *, path_prefix: str = PREFIX) -> APIRouter:
    router = APIRouter(prefix=path_prefix, include_in_schema=False)

    def caller_of(authorization: str | None) -> Caller:
        if authorization is None or not authorization.startswith("Bearer "):
            raise ToolAccessError(401, "unauthorized", "令牌无效")
        claims = tokens.verify(authorization[7:])
        return Caller(workspace_id=claims.workspace_id, user_id=claims.user_id, session_id=claims.session_id)

    async def run(authorization: str | None, call: Callable[[Caller], Awaitable[Any]]) -> Any:
        try:
            outcome = await call(caller_of(authorization))
        except ToolAccessError as error:
            return _error(error.status, error.code, str(error))
        except Denied as error:
            return _error(error.status, error.code, error.message)
        except WebProviderError as error:
            return _error(PROVIDER_STATUS.get(error.kind, 502), error.kind, error.message)
        return outcome.to_json()

    @router.post("/search")
    async def search(body: SearchBody, authorization: Annotated[str | None, Header()] = None) -> Any:
        return await run(authorization, lambda caller: service.search(
            caller, body.query, max_results=body.max_results, question=body.question))

    @router.post("/fetch")
    async def fetch(body: FetchBody, authorization: Annotated[str | None, Header()] = None) -> Any:
        return await run(authorization, lambda caller: service.fetch(caller, body.url))

    return router
