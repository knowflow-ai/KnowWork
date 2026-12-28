"""宿主替用户装个人技能（方案 tech-design-skill-creation §3.4）：宿主里的插件（扩展的创造模式）在这段对话里替用户写好或改好
一个技能，带着这段对话的工具令牌把文件交过来，按令牌里的人和空间当作他自己上传的个人技能装上（同名的就是新版本）。

照插件那条（plugins/host_uploads.py）：服务端宿主走内部端口；登记了原生应用时另挂一份公开入口给本机宿主，同一套接口。
和用户在技能页上传是同一条管道（service.py）：包的校验（package.py）、名字、认领的工具、环境变量声明一样不少，宿主只是替他
把文件递过来。宿主交的是文件列表，打包、解包都在这里用 Python 自带的 zipfile：宿主不为 ZIP 加依赖，包的规矩只有一份。
只认令牌里的这个人：别人的技能、空间技能、企业技能一律当作没有，取不回也改不了。
"""

import base64
import binascii
import io
import zipfile
from collections.abc import Callable
from typing import TYPE_CHECKING, Annotated, Any

from fastapi import APIRouter, Depends, Header, HTTPException, Path, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ..audit.context import annotate
from ..tools.tokens import ToolTokenClaims
from .errors import PackageInvalid, SkillError
from .manifest import parse_skill_md
from .views import Actor, SkillView

if TYPE_CHECKING:
    from . import Skills

PREFIX = "/internal/extensions/skill-installs"
PUBLIC_PREFIX = "/api/extensions/skill-installs"
SkillId = Annotated[str, Path(pattern=r"^[0-9a-f]{32}$")]
# 交过来的文件合计（解码后）：同创造模式打插件包的上限；放不下的大模板请用户在技能页上传
MAX_TOTAL_BYTES = 20 * 1024 * 1024
MAX_FILES = 10_000  # 同 package.py 的 PackageLimits.max_files
MAX_BODY_BYTES = MAX_TOTAL_BYTES * 4 // 3 + 1024 * 1024  # base64 放大 4/3，再留点 JSON 的余量


class _File(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=255)
    content: str  # base64


class _Install(BaseModel):
    model_config = ConfigDict(extra="forbid")

    files: list[_File] = Field(min_length=1, max_length=MAX_FILES)
    # 从他现在那一版原样带上的文件（改已有技能时，工作区里放不下的二进制文件：模板、图片。官方文件服务只写文字，取回时
    # 这些不进工作区，装的时候在这里带上）；files 里有同名的以 files 为准
    keep: list[str] = Field(default_factory=list, max_length=MAX_FILES)


def _message(error: SkillError) -> str:
    """给智能体看的一句：原因，加上是哪个文件、哪个字段（技能页上传时页面按这两样标位置，这里写进话里）。"""
    detail = error.detail()
    where = "、".join(part for part in (detail.get("file", ""), detail.get("field", "")) if part)
    return f"{detail['message']}（{where}）" if where else detail["message"]


async def _call(awaitable):
    try:
        return await awaitable
    except SkillError as error:
        raise HTTPException(status_code=error.status, detail=_message(error)) from error


def _safe_path(path: str) -> str:
    """相对技能根目录的路径：不许绝对路径、..、反斜杠、空段（包的校验还会再查一遍，这里先挡掉打包时就会出错的）。"""
    if "\\" in path or "\0" in path or path.startswith("/") or path.endswith("/"):
        raise HTTPException(status_code=422, detail=f"文件路径不对：{path}")
    parts = path.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise HTTPException(status_code=422, detail=f"文件路径不对：{path}")
    return path


def decode(files: list[_File]) -> dict[str, bytes]:
    """交来的文件解成 路径 → 内容。路径不对、重复、内容不是 base64 都当场说明。"""
    found: dict[str, bytes] = {}
    for item in files:
        path = _safe_path(item.path)
        if path in found:
            raise HTTPException(status_code=422, detail=f"文件重复：{path}")
        try:
            found[path] = base64.b64decode(item.content, validate=True)
        except (binascii.Error, ValueError) as error:
            raise HTTPException(status_code=422, detail=f"文件内容不是 base64：{path}") from error
    return found


def pack(files: dict[str, bytes]) -> bytes:
    """打成技能包（ZIP，技能根目录就是包根）；合计超了当场说明。"""
    if sum(len(data) for data in files.values()) > MAX_TOTAL_BYTES:
        raise HTTPException(status_code=413, detail=f"文件合计超过 {MAX_TOTAL_BYTES // (1024 * 1024)}MB，大的模板请在技能页上传")
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(files):
            archive.writestr(path, files[path])
    return buffer.getvalue()


def unpack(data: bytes) -> dict[str, bytes]:
    """技能包解开成 路径 → 内容（路径相对技能根目录）。包里 SKILL.md 在唯一的一级目录下时（技能页上传的常见样子），去掉这一层。"""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = [info for info in archive.infolist()
                   if not info.is_dir() and not info.filename.startswith("__MACOSX/")]
        names = {info.filename for info in entries}
        prefix = ""
        if "SKILL.md" not in names:
            prefix = next((name[: -len("SKILL.md")] for name in names
                           if name.endswith("/SKILL.md") and name.count("/") == 1), "")
        if sum(info.file_size for info in entries) > MAX_TOTAL_BYTES:
            raise HTTPException(status_code=413, detail="这个技能太大，创造模式里改不了，请在技能页上传新版本")
        return {info.filename.removeprefix(prefix): archive.read(info)
                for info in entries if info.filename.startswith(prefix)}


def _name_of(files: list[_File]) -> str:
    """SKILL.md 里写的名字（决定是新装还是换新版本）；没有 SKILL.md、写错的交给包的校验去报。"""
    skill_md = next((item for item in files if item.path == "SKILL.md"), None)
    if skill_md is None:
        return ""
    try:
        return parse_skill_md(base64.b64decode(skill_md.content).decode("utf-8")).name
    except (PackageInvalid, binascii.Error, ValueError):
        return ""


def _installed(view: SkillView, created: bool) -> dict[str, Any]:
    """装好以后交回：版本、声明的环境变量和还没填的必填项（提示用户去「技能 → 已安装」里填）。"""
    manifest = view.published or view.draft
    env = list(manifest.get("env") or [])
    missing = [item["name"] for item in env if item.get("required") and item["name"] not in view.env_filled]
    return {"id": view.id, "name": view.name, "description": view.description, "version": view.published_version,
            "created": created, "env": env, "envMissing": missing}


def build_host_installs_router(skills: "Skills", verify: Callable[[str], ToolTokenClaims], *,
                               path_prefix: str = PREFIX) -> APIRouter:
    router = APIRouter(prefix=path_prefix, tags=["技能"])
    service = skills.service

    def owner(authorization: Annotated[str, Header()] = "") -> Actor:
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise HTTPException(status_code=401, detail="令牌无效")
        try:
            claims = verify(token)
        except Exception as error:
            raise HTTPException(status_code=401, detail="令牌无效") from error
        # 公开入口的审计（内部端口没有审计，这里什么都不做）：路径上没有空间，操作者和空间取令牌里的
        annotate(actor_id=claims.user_id, workspace_id=claims.workspace_id)
        return Actor(user_id=claims.user_id, workspace_id=claims.workspace_id)

    Who = Annotated[Actor, Depends(owner)]

    @router.get("")
    async def listing(who: Who) -> dict:
        """这个人自己的个人技能（要改哪一个先在这里找），和他在对话里能用的全部技能名（起名查重：同名的个人技能会被空间、
        企业那一层顶掉，装了也不生效）"""
        mine = await _call(service.list(who, "personal"))
        inactive = await skills.delivery.catalog.inactive_personal(who.workspace_id, who.user_id)
        usable = await skills.available.for_user(who.workspace_id, who.user_id)
        return {"items": [{"id": view.id, "name": view.name, "description": view.description,
                           "version": view.published_version, "enabled": view.enabled,
                           "inactive": inactive.get(view.id)} for view in mine],
                "taken": [{"name": skill.name, "source": skill.source} for skill in usable]}

    @router.post("/install", status_code=201)
    async def install(request: Request, who: Who) -> dict:
        """替这段对话的用户装一个个人技能（同他自己在技能页上传）
        收文件列表（相对技能根目录的路径 + base64 内容），打成包交技能管道；他已有同名的个人技能就换成新版本，
        keep 里的文件从现在那一版原样带上（交回的 kept 是真带上了的）。"""
        declared = request.headers.get("content-length")
        if declared is not None and declared.isdigit() and int(declared) > MAX_BODY_BYTES:
            raise HTTPException(status_code=413, detail="交来的文件太大")
        try:
            body = _Install.model_validate_json(await request.body())
        except ValidationError as error:
            raise HTTPException(status_code=422, detail="请求要写成 { files: [{ path, content(base64) }] }") from error
        files = decode(body.files)
        name = _name_of(body.files)
        existing = next((view for view in await _call(service.list(who, "personal")) if view.name == name), None)
        kept: list[str] = []
        wanted = [path for path in body.keep if path not in files]
        if existing is not None and wanted:
            _view, data = await _call(service.own_archive(who, existing.id))
            current = unpack(data)
            kept = [path for path in wanted if path in current]
            files = {**files, **{path: current[path] for path in kept}}
        if existing is None:
            view = await _call(service.install(who, "personal", pack(files)))
        else:
            view = await _call(service.replace_draft(who, existing.id, pack(files), scope="personal"))
        annotate(resource_id=view.id)
        return {**_installed(view, created=existing is None), "kept": kept}

    @router.get("/{skill_id}/files")
    async def files(skill_id: SkillId, who: Who) -> dict:
        """取回这个人自己的一个个人技能的文件（创造模式改已有技能）"""
        view, data = await _call(service.own_archive(who, skill_id))
        return {"id": view.id, "name": view.name,
                "files": [{"path": path, "content": base64.b64encode(content).decode()}
                          for path, content in sorted(unpack(data).items())]}

    return router
