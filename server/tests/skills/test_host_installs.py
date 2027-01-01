"""宿主替用户装个人技能（skills/host_installs.py）：带这段对话的工具令牌，按令牌里的人和空间当作他自己在技能页上传——同一条
管道、同样的校验；交来的是文件列表，打包在业务服务；同名再装是换新版本；只认这个人自己的个人技能（取别人的当作没有）；
起名查重给出他能用的全部技能名；声明了必填环境变量没填的交回；令牌不对 401；本机宿主走公开入口，照样记审计。"""

import base64
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from knowwork_server.audit.middleware import AuditMiddleware
from knowwork_server.skills.host_installs import PUBLIC_PREFIX, build_host_installs_router

from .conftest import actor, skill_zip

pytestmark = pytest.mark.anyio
URL = "/internal/extensions/skill-installs"


def verify(token: str):
    if not token.startswith("tok-"):
        raise ValueError("bad token")
    return SimpleNamespace(workspace_id="ws1", session_id="c1", user_id=token.removeprefix("tok-"))


def as_user(user: str) -> dict:
    return {"authorization": f"Bearer tok-{user}"}


def skill_md(name: str = "weekly-report", body: str = "按模板整理周报。", env: str = "") -> str:
    return f"---\nname: {name}\ndescription: 把销售数据整理成周报，用户说「出周报」时用\n{env}---\n\n{body}\n"


def files(**contents: str | bytes) -> dict:
    return {"files": [{"path": path.replace("__", "/"),
                       "content": base64.b64encode(data if isinstance(data, bytes) else data.encode()).decode()}
                      for path, data in contents.items()]}


@pytest.fixture
async def http(env):
    app = FastAPI()
    app.include_router(build_host_installs_router(env.skills, verify))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as client:
        yield client


async def test_many_files_survive_install_and_update(http):
    headers = as_user("carol")
    paths = [f"assets/{i}.bin" for i in range(10_001)]
    payload = files(**{"SKILL.md": skill_md(), **dict.fromkeys(paths, b"x")})
    created = await http.post(f"{URL}/install", json=payload, headers=headers)
    assert created.status_code == 201, created.text
    update = files(**{"SKILL.md": skill_md(body="新版说明")})
    updated = await http.post(f"{URL}/install", json={**update, "keep": paths}, headers=headers)
    assert updated.status_code == 201, updated.text
    assert updated.json()["kept"] == paths
    saved = await http.get(f"{URL}/{created.json()['id']}/files", headers=headers)
    assert len(saved.json()["files"]) == len(paths) + 1


async def test_the_host_installs_a_personal_skill_and_installs_again_as_a_new_version(http):
    made = await http.post(f"{URL}/install", json=files(**{"SKILL.md": skill_md(), "references__template.md": "# 周报"}),
                           headers=as_user("carol"))
    assert made.status_code == 201, made.text
    body = made.json()
    assert (body["name"], body["created"], body["envMissing"]) == ("weekly-report", True, [])
    assert body["version"], "个人技能装上就发布"

    listed = (await http.get(URL, headers=as_user("carol"))).json()
    assert [item["name"] for item in listed["items"]] == ["weekly-report"]
    assert (await http.get(URL, headers=as_user("dave"))).json()["items"] == [], "别人的当作没有"

    again = await http.post(f"{URL}/install", json=files(**{"SKILL.md": skill_md(body="新的整理办法。")}),
                            headers=as_user("carol"))
    assert again.status_code == 201, again.text
    assert (again.json()["id"], again.json()["created"]) == (body["id"], False), "同名再装是换新版本，不新建"
    assert again.json()["version"] != body["version"]
    back = (await http.get(f"{URL}/{body['id']}/files", headers=as_user("carol"))).json()
    contents = {item["path"]: base64.b64decode(item["content"]).decode() for item in back["files"]}
    assert list(contents) == ["SKILL.md"] and "新的整理办法" in contents["SKILL.md"], "取回的是现在生效的那一版"
    assert (await http.get(f"{URL}/{body['id']}/files", headers=as_user("dave"))).status_code == 404


async def test_the_skill_pipeline_still_checks_the_package(http):
    """校验和技能页上传是同一份（package.py、manifest.py）：没过的原因连同哪个文件交回，路径不对、内容不是 base64 当场说明。"""
    nameless = await http.post(f"{URL}/install", json=files(**{"SKILL.md": "---\ndescription: x\n---\n\n正文\n"}),
                               headers=as_user("carol"))
    assert nameless.status_code == 422 and "SKILL.md" in nameless.json()["detail"], nameless.text
    missing = await http.post(f"{URL}/install", json=files(**{"notes.md": "没有 SKILL.md"}), headers=as_user("carol"))
    assert missing.status_code == 422, missing.text
    for path in ("../evil.md", "/abs.md", "a//b.md", "a\\b.md"):
        bad = await http.post(f"{URL}/install", json={"files": [{"path": path, "content": ""}]}, headers=as_user("carol"))
        assert bad.status_code == 422 and "路径" in bad.json()["detail"], path
    garbled = await http.post(f"{URL}/install", json={"files": [{"path": "SKILL.md", "content": "不是 base64"}]},
                              headers=as_user("carol"))
    assert garbled.status_code == 422 and "base64" in garbled.json()["detail"]
    assert (await http.post(f"{URL}/install", json={"oops": 1}, headers=as_user("carol"))).status_code == 422
    assert (await http.get(URL, headers={"authorization": "Bearer nope"})).status_code == 401
    assert (await http.get(URL)).status_code == 401


async def test_required_env_left_unfilled_and_the_names_already_taken(env, http):
    """声明了必填环境变量的，装好交回还没填的（提示用户去「我的技能」里填）；起名查重给出他能用的全部技能名（含空间技能）。"""
    env_block = "env:\n  SALES_API_KEY required 销售系统的接口密钥\n"
    body = skill_md(name="sales-sync", body="用环境变量 SALES_API_KEY 调销售系统。", env=env_block)
    made = await http.post(f"{URL}/install", json=files(**{"SKILL.md": body}), headers=as_user("carol"))
    assert made.status_code == 201, made.text
    assert made.json()["envMissing"] == ["SALES_API_KEY"]
    assert made.json()["env"][0]["required"] is True

    shared = await env.skills.service.install(actor("alice"), "workspace", skill_zip("contract-extract"))
    await env.skills.service.publish(actor("alice"), shared.id, scope="workspace")
    taken = {(item["name"], item["source"]) for item in (await http.get(URL, headers=as_user("carol"))).json()["taken"]}
    assert {("contract-extract", "workspace"), ("sales-sync", "personal")} <= taken


async def test_a_skill_uploaded_inside_a_folder_comes_back_at_the_root(env, http):
    """技能页上传的包常把 SKILL.md 放在唯一的一级目录下：取回时去掉这一层，改完原样交回也认。"""
    view = await env.skills.service.install(actor("carol"), "personal", skill_zip("folded", folder="folded/"))
    back = (await http.get(f"{URL}/{view.id}/files", headers=as_user("carol"))).json()
    assert sorted(item["path"] for item in back["files"]) == ["SKILL.md", "references/guide.md"]
    again = await http.post(f"{URL}/install", json={"files": back["files"]}, headers=as_user("carol"))
    assert again.status_code == 201 and again.json()["id"] == view.id, again.text


async def test_binary_files_of_the_current_version_can_be_kept(env, http):
    """改已有技能时，工作区里放不下的二进制文件（模板、图片）不交，keep 里写上就从现在那一版原样带上；交了同名的以交的为准。"""
    template = bytes(range(256)) * 4
    made = await http.post(f"{URL}/install", json=files(**{"SKILL.md": skill_md(), "assets__template.docx": template,
                                                         "assets__logo.png": b"old-logo"}), headers=as_user("carol"))
    assert made.status_code == 201, made.text
    again = await http.post(f"{URL}/install", json={**files(**{"SKILL.md": skill_md(body="改过的。"),
                                                                "assets__logo.png": b"new-logo"}),
                                                     "keep": ["assets/template.docx", "assets/logo.png", "assets/gone.png"]},
                            headers=as_user("carol"))
    assert again.status_code == 201, again.text
    assert again.json()["kept"] == ["assets/template.docx"], "交了的不从旧版带，旧版没有的带不上"
    back = (await http.get(f"{URL}/{made.json()['id']}/files", headers=as_user("carol"))).json()
    contents = {item["path"]: base64.b64decode(item["content"]) for item in back["files"]}
    assert contents["assets/template.docx"] == template and contents["assets/logo.png"] == b"new-logo"
    fresh = await http.post(f"{URL}/install", json={**files(**{"SKILL.md": skill_md(name="brand-new")}),
                                                     "keep": ["assets/template.docx"]}, headers=as_user("carol"))
    assert fresh.json()["kept"] == [], "新装的没有旧版可带"


async def test_the_public_entry_records_the_install_like_an_upload(env):
    """本机宿主走公开入口：路径上没有空间，审计的操作者和空间取令牌里的，动作同技能页上传个人技能。"""
    class Sink:
        def __init__(self) -> None:
            self.events: list = []

        async def record(self, event):
            self.events.append(event)

    sink = Sink()
    app = FastAPI()
    app.add_middleware(AuditMiddleware, sink=sink, default_workspace_id="default")
    app.include_router(build_host_installs_router(env.skills, verify, path_prefix=PUBLIC_PREFIX))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        made = await http.post(f"{PUBLIC_PREFIX}/install", json=files(**{"SKILL.md": skill_md()}), headers=as_user("carol"))
        assert made.status_code == 201, made.text
    [event] = sink.events
    assert (event.workspace_id, event.actor_id, event.action) == ("ws1", "carol", "skill.install_personal")
    assert (event.resource_type, event.resource_id) == ("skill", made.json()["id"])
