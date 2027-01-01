"""预览接口：GET …/conversations/{会话}/artifacts/{产物}/preview 返回 PDF（Word、PPT 转换后的，或 PDF 原件）；
GET …/conversations/{会话}/files/content?path= 与 …/files/preview?path= 按路径读对话里的文件与它的 PDF（files.py）；
GET …/files/list?path= 与 POST …/files/search 是云端对话的文件页列目录、全工作区搜索（workspace.py）。

- 每次请求都按当前登录用户确认会话是本人的，与下载同一口径；预览也能看到全文，所以同样记审计；
- 响应头同下载：附件方式、nosniff、CSP sandbox、不缓存。前端用 fetch 取字节交给 PDF 阅读器，不直接打开；
- 不能转换的类型 415（前端改用原文件渲染或只给下载），转换失败或沙箱不可用 503，说明可以直接给用户看。
"""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from ..artifacts.api import ARTIFACT_ID, DownloadHook, download_headers
from ..artifacts.collector import ArtifactView
from ..artifacts.service import ArtifactNotFound, ArtifactUnavailable
from ..byte_ranges import ByteRange, FilePart
from ..conversations.api import Actor, ActorDependency
from ..kernel.contract import KernelError, SessionNotFound, WorkspaceSearch
from ..sandbox.contract import SandboxError
from ..sessionfiles.lookup import ConversationLookup, owned_conversation
from ..sessionfiles.names import content_disposition, extension
from ..sessionfiles.partial import partial_response
from .errors import describe
from .files import ConversationFiles, FileContent
from .preview import PreviewService, PreviewUnsupported
from .workspace import WorkspaceBrowser

FILE_PATH = Query(min_length=1, max_length=4096, description="模型写的路径：相对路径、/workspace/... 或 /sessions/<会话>/...")
DIR_PATH = Query(max_length=4096, description="相对工作目录的目录路径，根目录是空串")

# 宿主上官方工作区文件（dsh-api-workspace-files）的错误码 → (状态码, 给人看的说明)；没列的是宿主那边出错
_WORKSPACE_REFUSED: dict[str, tuple[int, str]] = {
    "workspace-file/outside-workspace": (400, "只能看这段对话工作目录里的文件"),
    "workspace-file/not-directory": (400, "这不是一个文件夹"),
    "gateway/bad-request": (400, "路径或查找词不对"),
    "workspace-file/not-found": (404, "找不到这个目录，可能已经移走或删掉了"),
    "workspace-file/search-failed": (502, "搜索没能完成，请稍后再试"),
}
_WORKSPACE_FAILED = "工作文件暂时列不出来，请稍后再试"
# 看一个文件的新旧时的说明：同列目录，找不到说的是文件，对着文件夹问说「不是文件」
_FILE_REFUSED: dict[str, tuple[int, str]] = {
    **_WORKSPACE_REFUSED,
    "workspace-file/not-found": (404, "文件不存在，可能已被移动或删除"),
    "workspace-file/not-regular-file": (400, "这不是一个文件"),
}


class SearchBody(BaseModel):
    """全工作区搜索（照官方 WorkspaceFileSearchRequest 的字段）"""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")
    query: str = Field(min_length=1, max_length=500)
    excluded_paths: list[Annotated[str, Field(max_length=4096)]] = Field(default_factory=list, max_length=200)
    include_hidden: bool = False
    respect_gitignore: bool = True


def _file_response(file: FileContent, media_type: str, request: Request | None = None) -> Response:
    headers = {"content-disposition": content_disposition(file.name), "x-content-type-options": "nosniff",
               "content-security-policy": "sandbox; default-src 'none'", "cache-control": "private, no-store"}
    if isinstance(file.data, FilePart):
        return partial_response(file.data, request.headers.get("if-match") if request else None,
                                media_type=media_type, headers=headers)
    return Response(content=file.data, media_type=media_type, headers=headers)


async def _browse[T](load, refused: dict[str, tuple[int, str]] = _WORKSPACE_REFUSED) -> T:
    """文件页的失败换成给人看的说明（按宿主带回的官方错误码）；在设备上执行的对话、沙箱不可用等同读文件"""
    try:
        return await load()
    except SessionNotFound as error:
        raise HTTPException(status_code=502, detail=_WORKSPACE_FAILED) from error
    except KernelError as error:
        status, message = refused.get(error.code, (502, _WORKSPACE_FAILED))
        raise HTTPException(status_code=status, detail=message) from error
    except Exception as error:
        described = describe(error)
        if described is None:
            raise
        status, message = described
        raise HTTPException(status_code=status, detail=message) from error


async def _serve(load) -> FileContent:
    """把对话文件的失败换成给人看的说明（errors.py，扩展的编辑入口用同一张表）。"""
    try:
        return await load()
    except Exception as error:
        described = describe(error)
        if described is None:
            raise
        status, message = described
        raise HTTPException(status_code=status, detail=message) from error


def build_router(preview: PreviewService, conversations: ConversationLookup, current_actor: ActorDependency, *,
                 on_view: DownloadHook | None = None, files: ConversationFiles | None = None,
                 workspace: WorkspaceBrowser | None = None) -> APIRouter:
    router = APIRouter(prefix="/api/workspaces/{workspace_id}/conversations")
    Who = Annotated[Actor, Depends(current_actor)]

    @router.get("/{conversation_id}/artifacts/{artifact_id}/preview")
    async def preview_pdf(conversation_id: str, who: Who, request: Request, artifact_id: Annotated[str, ARTIFACT_ID]):
        """预览产物文件"""
        conversation = await owned_conversation(conversations, conversation_id, who)
        try:
            artifact, pdf = await preview.pdf(conversation, artifact_id, span=ByteRange.parse(request.headers.get("range")))
        except ArtifactNotFound as error:
            raise HTTPException(status_code=404, detail="产物不存在") from error
        except ArtifactUnavailable as error:
            raise HTTPException(status_code=410, detail="产物内容已不可用") from error
        except PreviewUnsupported as error:
            raise HTTPException(status_code=415, detail="这种文件不提供 PDF 预览") from error
        except SandboxError as error:
            raise HTTPException(status_code=503, detail=f"预览暂时不可用：{error}") from error
        if on_view is not None:
            await on_view(who, artifact)
        headers = download_headers(_as_pdf(artifact))
        if isinstance(pdf, FilePart):
            return partial_response(pdf, request.headers.get("if-match"), media_type="application/pdf", headers=headers)
        return Response(content=pdf, media_type="application/pdf", headers=headers)

    if files is not None:

        @router.get("/{conversation_id}/files/content")
        async def file_content(conversation_id: str, who: Who, request: Request, path: Annotated[str, FILE_PATH]):
            """读对话里的文件

            回答里的文件链接、交付卡片按路径读原件：交付过的读收好的那份，没交付过的从会话沙箱现读。
            """
            conversation = await owned_conversation(conversations, conversation_id, who)
            span = ByteRange.parse(request.headers.get("range"))
            if span and extension(path) == "pdf":
                file = await _serve(lambda: files.pdf(conversation, files.locate(conversation, path), span=span))
            else:
                file = await _serve(lambda: files.read(conversation, files.locate(conversation, path)))
            return _file_response(file, "application/octet-stream", request)

        @router.get("/{conversation_id}/files/preview")
        async def file_preview(conversation_id: str, who: Who, request: Request, path: Annotated[str, FILE_PATH]):
            """预览对话里的文件

            Word、PPT 等转成的 PDF，PDF 原样；交付过的复用产物预览的缓存。
            """
            conversation = await owned_conversation(conversations, conversation_id, who)
            span = ByteRange.parse(request.headers.get("range"))
            file = await _serve(lambda: files.pdf(conversation, files.locate(conversation, path), span=span))
            return _file_response(file, "application/pdf", request)

    if workspace is not None:

        @router.get("/{conversation_id}/files/list")
        async def list_files(conversation_id: str, who: Who, path: Annotated[str, DIR_PATH] = ""):
            """列对话工作目录里的一个目录

            云端对话的文件页用：会话容器里这个目录的直接子项（宿主上官方工作区文件的结果）。容器没起（被空闲回收、还没跑过命令）
            时不为看一眼去起它，started 为 false，列的是这段对话交付过的文件（按它们的路径拼出目录）。
            """
            conversation = await owned_conversation(conversations, conversation_id, who)
            listed = await _browse(lambda: workspace.list(conversation, path))
            return {"path": listed.listing.path, "truncated": listed.listing.truncated, "started": listed.started,
                    "entries": [{"name": entry.name, "type": entry.type}
                                | ({} if entry.size is None else {"size": entry.size})
                                for entry in listed.listing.entries]}

        @router.get("/{conversation_id}/files/stat")
        async def stat_file(conversation_id: str, who: Who, path: Annotated[str, FILE_PATH]):
            """看对话工作目录里一个文件的版本

            云端对话的文件标签用：官方工作区文件的版本号（不读内容，只拿来比，变了就是文件改过）和大小。容器没起时不为看一眼去起它，
            started 为 false、没有版本号（容器里的文件不会自己变）。找不到回 404。
            """
            conversation = await owned_conversation(conversations, conversation_id, who)
            stated = await _browse(lambda: workspace.stat(conversation, path), _FILE_REFUSED)
            if stated.stat is None:
                return {"started": stated.started}
            size = {} if stated.stat.size is None else {"size": stated.stat.size}
            return {"started": stated.started, "version": stated.stat.version} | size

        @router.post("/{conversation_id}/files/search")
        async def search_files(conversation_id: str, who: Who, body: SearchBody):
            """在对话工作目录里搜文件

            按名字（不带 /）或相对路径（带 /）找，不分大小写；容器没起时 started 为 false，在这段对话交付过的文件里搜。
            """
            conversation = await owned_conversation(conversations, conversation_id, who)
            request = WorkspaceSearch(query=body.query, excluded_paths=tuple(body.excluded_paths),
                                      include_hidden=body.include_hidden, respect_gitignore=body.respect_gitignore)
            found = await _browse(lambda: workspace.search(conversation, request))
            return {"truncated": found.result.truncated, "incomplete": found.result.incomplete, "started": found.started,
                    "matches": [{"path": match.path, "type": match.type} for match in found.result.matches]}

    return router


def _as_pdf(artifact: ArtifactView) -> ArtifactView:
    stem = artifact.filename.rsplit(".", 1)[0] if "." in artifact.filename else artifact.filename
    return ArtifactView(id=artifact.id, filename=f"{stem}.pdf", content_type="application/pdf", size=artifact.size,
                        run_id=artifact.run_id, sanitized=artifact.sanitized, created_at=artifact.created_at)
