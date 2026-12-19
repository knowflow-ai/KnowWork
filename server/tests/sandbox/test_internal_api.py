"""宿主回调的沙箱内部接口：只剩守护进程管道、流式执行的管道与身份接口；按操作的 exec、read、write 等接口已经没有了。
管道本身的握手与转发见 test_environment_pipe.py、test_ssh_internal_api.py。"""

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.sandbox.internal_api import build_internal_router, loaded_skills
from knowwork_server.tools.service import ToolAccessError
from knowwork_server.tools.tokens import ToolTokenClaims

pytestmark = pytest.mark.anyio
PREFIX = "/internal/extensions/sandbox"


class FakeTokens:
    def verify(self, token: str) -> ToolTokenClaims:
        if token != "good":
            raise ToolAccessError(401, "unauthorized", "令牌无效")
        return ToolTokenClaims(workspace_id="ws1", session_id="s1", user_id="u1", tools=frozenset(), expires_at=0,
                               token_id="t")


def _client(*, member: bool = True) -> httpx.AsyncClient:
    app = FastAPI()
    app.include_router(build_internal_router(FakeTokens(), lambda _u, _w: member))
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://internal")


@pytest.mark.parametrize("operation", ["exec", "stat", "read", "list", "write", "delete"])
async def test_per_operation_endpoints_are_gone(operation):
    async with _client() as client:
        response = await client.post(f"{PREFIX}/{operation}", json={}, headers={"authorization": "Bearer good"})
    assert response.status_code == 404, "宿主读写文件、跑命令只经守护进程管道"


async def test_identity_endpoint_checks_the_token_and_membership():
    async with _client() as client:
        assert (await client.post(f"{PREFIX}/ssh-identity", json={})).status_code == 401
        bad = await client.post(f"{PREFIX}/ssh-identity", json={}, headers={"authorization": "Bearer bad"})
        assert bad.status_code == 401
    async with _client(member=False) as client:
        refused = await client.post(f"{PREFIX}/ssh-identity", json={}, headers={"authorization": "Bearer good"})
        assert refused.status_code == 403 and refused.json()["error"]["code"] == "forbidden"


def test_loaded_skills_header_keeps_only_skill_names():
    assert loaded_skills(None) == []
    assert loaded_skills("") == []
    assert loaded_skills("report-sync, crm,report-sync") == ["report-sync", "crm"], "去重、去空白"
    assert loaded_skills("ok,Bad Name,%E4%B8%AD,../x") == ["ok"], "技能名只有小写字母、数字和横线，别的丢掉"
    assert len(loaded_skills(",".join(f"s{i}" for i in range(100)))) == 64, "最多 64 个"
