"""共享宿主按摘要取空间插件的压缩包（挂内部端口，只给宿主回调；方案 tech-design-shared-host-plugins §3.1）。

开会话合同里带着这段对话要装的空间插件（包名 + 试装通过的那份包的摘要），宿主手上没有这份包时来这里取，取到自己再按摘要核对、
只读解开、运行中装上。只认宿主令牌（同激活接口）；对象存储按内容摘要寻址、读出时核对过，取到的就是上传时查过、试装过的那份。
"""

import hmac
from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import APIRouter, Header, HTTPException, Path, Response

from ..skills.blobstore import BlobIntegrityError

PREFIX = "/internal/extensions/plugin-packages"
Digest = Annotated[str, Path(pattern=r"^[0-9a-f]{64}$")]


def build_packages_router(load: Callable[[str], Awaitable[bytes]], host_token: str) -> APIRouter:
    """load 按摘要取压缩包（UploadService.blob：插件包单独放在对象存储的 plugins/ 下，读出时核对摘要和大小）。"""
    router = APIRouter(prefix=PREFIX, tags=["插件"])
    expected = host_token.encode("utf-8")

    @router.get("/{digest}")
    async def package(digest: Digest, authorization: Annotated[str, Header()] = "") -> Response:
        """宿主取一个插件压缩包（按摘要）"""
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not hmac.compare_digest(token.encode("utf-8"), expected):
            raise HTTPException(status_code=401, detail="令牌无效")
        try:
            data = await load(digest)
        except BlobIntegrityError as error:
            raise HTTPException(status_code=404, detail="没有这份插件包") from error
        return Response(content=data, media_type="application/gzip", headers={"cache-control": "no-store"})

    return router
