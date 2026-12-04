"""共享宿主按摘要取空间插件的压缩包（plugins/packages_api.py，挂内部端口）：只认宿主令牌；摘要写法不对 422、没有这份包 404；
取到的就是存进去的那份（对象存储按摘要核对过）。"""

import hashlib
import io
import json
import tarfile

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.plugins.packages_api import PREFIX, build_packages_router
from knowwork_server.skills.blobstore import LocalBlobStore

pytestmark = pytest.mark.anyio
TOKEN = "host-token-".ljust(40, "h")


def archive() -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        data = json.dumps({"name": "kw-desk", "version": "1.0.0"}).encode()
        info = tarfile.TarInfo("package/package.json")
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


async def test_the_shared_host_fetches_a_package_by_digest_with_its_token(tmp_path):
    blobs = LocalBlobStore(tmp_path)
    data = archive()
    digest = await blobs.put(data)
    assert digest == hashlib.sha256(data).hexdigest()
    app = FastAPI()
    app.include_router(build_packages_router(lambda wanted: blobs.get(wanted, max_bytes=1 << 20), TOKEN))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        auth = {"authorization": f"Bearer {TOKEN}"}
        got = await http.get(f"{PREFIX}/{digest}", headers=auth)
        assert got.status_code == 200 and got.content == data
        assert got.headers["content-type"] == "application/gzip"
        assert (await http.get(f"{PREFIX}/{digest}")).status_code == 401
        assert (await http.get(f"{PREFIX}/{digest}", headers={"authorization": "Bearer nope"})).status_code == 401
        assert (await http.get(f"{PREFIX}/{'0' * 64}", headers=auth)).status_code == 404
        assert (await http.get(f"{PREFIX}/not-a-digest", headers=auth)).status_code == 422
