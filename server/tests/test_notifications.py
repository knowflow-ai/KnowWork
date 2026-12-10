"""站内通知（notifications/）：各模块在自己的事务里 notify 给几个人发一条，同一个人同一个去重键只有一条；本人只看得到
自己在这个空间的、最近 30 天的，新的在前、带有没有未读；点一条标那一条已读，或全部已读；链接只收站内地址；人被移出
空间时删他在这个空间的；90 天前的可以清掉。"""

import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from fastapi import FastAPI, Header
from sqlalchemy import select, update

from knowwork_server.access.service import AccessService
from knowwork_server.auth.principal import Principal
from knowwork_server.db.base import in_workspace
from knowwork_server.notifications import NotificationService, build_notifications_router, notify, purge
from knowwork_server.notifications.models import Notification

pytestmark = pytest.mark.anyio


@pytest.fixture
async def env(sessionmaker):
    ws, other = ("ws_" + uuid.uuid4().hex[:10] for _ in range(2))
    access = AccessService(sessionmaker)
    assert await access.reload()
    for workspace in (ws, other):
        await access.create_workspace(workspace_id=workspace, name="通知", owner_user_id="boss")
        await access.add_member("boss", workspace, "alice", "editor")
    service = NotificationService(sessionmaker)
    access.on_member_removed(service.forget_member)

    async def principal(x_user: str = Header()) -> Principal:
        return Principal(user_id=x_user, auth_method="session")

    app = FastAPI()
    app.include_router(build_notifications_router(service, principal))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://kw") as http:
        yield ws, other, http, service, access, sessionmaker


async def send(sessionmaker, ws, users, **kwargs) -> int:
    with in_workspace(ws):
        async with sessionmaker.begin() as session:
            return await notify(session, ws, users, kind="suggestions.weekly", **kwargs)


def by(user: str) -> dict:
    return {"x-user": user}


async def test_each_person_gets_one_per_dedupe_key_and_sees_only_their_own(env):
    ws, other, http, _, _, sessionmaker = env
    weekly = {"title": "差旅与报销：这周新出 3 条建议", "link": "/library/kb_1?tab=improve", "object": "library:kb_1",
              "dedupe": "2026-W50:library:kb_1"}
    assert await send(sessionmaker, ws, ["alice", "boss", "alice"], **weekly) == 2
    assert await send(sessionmaker, ws, ["alice"], **weekly) == 0, "重跑不会发两遍"
    await send(sessionmaker, ws, ["alice"], title="星辰商贸销售：这周解决了 2 条", link="/metrics?project=p1")
    await send(sessionmaker, other, ["alice"], title="别的空间的", link="/library")

    body = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("alice"))).json()
    assert [item["title"] for item in body["items"]] == ["星辰商贸销售：这周解决了 2 条", "差旅与报销：这周新出 3 条建议"]
    assert body["unread"] is True
    first = body["items"][1]
    assert (first["link"], first["object"], first["read"]) == ("/library/kb_1?tab=improve", "library:kb_1", False)

    assert (await http.post(f"/api/workspaces/{ws}/me/notifications/{first['id']}/read",
                            headers=by("boss"))).status_code == 204, "别人的标不了（什么都不做）"
    assert (await http.post(f"/api/workspaces/{ws}/me/notifications/{first['id']}/read",
                            headers=by("alice"))).status_code == 204
    items = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("alice"))).json()["items"]
    assert [item["read"] for item in items] == [False, True]
    boss = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("boss"))).json()
    assert [(item["title"], item["read"]) for item in boss["items"]] == [("差旅与报销：这周新出 3 条建议", False)]

    assert (await http.post(f"/api/workspaces/{ws}/me/notifications/read", headers=by("alice"))).status_code == 204
    assert (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("alice"))).json()["unread"] is False
    assert (await http.get(f"/api/workspaces/{other}/me/notifications", headers=by("alice"))).json()["unread"] is True


async def test_links_stay_inside_the_site(env):
    ws, _, _, _, _, sessionmaker = env
    for bad in ("https://evil.example/x", "//evil.example/x", "library"):
        with pytest.raises(ValueError):
            await send(sessionmaker, ws, ["alice"], title="x", link=bad)


async def test_removed_members_lose_their_notifications_and_old_ones_can_be_purged(env):
    ws, other, http, _, access, sessionmaker = env
    await send(sessionmaker, ws, ["alice", "boss"], title="新的", link="/library")
    await send(sessionmaker, other, ["alice"], title="别的空间的", link="/library")
    await access.remove_member("boss", ws, "alice")
    with in_workspace(ws):
        async with sessionmaker() as session:

            left = (await session.scalars(select(Notification.user_id).where(Notification.workspace_id == ws))).all()
    assert left == ["boss"], "移出空间的人在这个空间的通知删掉，别的空间的留着"
    assert (await http.get(f"/api/workspaces/{other}/me/notifications", headers=by("alice"))).json()["items"]

    with in_workspace(ws):
        async with sessionmaker.begin() as session:
            await session.execute(update(Notification).where(Notification.workspace_id == ws)
                                  .values(created_at=datetime.now(UTC) - timedelta(days=91)))
            await purge(session, ws)
    assert (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("boss"))).json()["items"] == []


async def test_merge_folds_unread_ones_about_the_same_object_and_starts_again_after_reading(env):
    """新建议一条条来：同一种、同一个对象没读的并成一条（件数累加、说明换成最新的、排到最前），读过以后再有才另起一条；
    每个人各算各的。"""
    ws, _, http, _, _, sessionmaker = env
    gaps = {"title": "差旅与报销：有新的知识缺口", "link": "/library?tab=gaps&kb=kb_1", "object": "library:kb_1",
            "merge": True}
    await send(sessionmaker, ws, ["alice", "boss"], body="问到「借款」时也查「备用金」", count=2, **gaps)
    await send(sessionmaker, ws, ["alice"], title="星辰商贸销售：有新的建议", link="/metrics", object="analytics:p1",
               merge=True)
    assert await send(sessionmaker, ws, ["alice"], body="库里没有：境外出差标准", **gaps) == 1
    items = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("alice"))).json()["items"]
    assert [(i["object"], i["count"], i["body"]) for i in items] == [
        ("library:kb_1", 3, "库里没有：境外出差标准"), ("analytics:p1", 1, "")], "并进去的排到最前"
    boss = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("boss"))).json()["items"]
    assert [(i["count"], i["body"]) for i in boss] == [(2, "问到「借款」时也查「备用金」")], "别人的不受影响"

    await http.post(f"/api/workspaces/{ws}/me/notifications/{items[0]['id']}/read", headers=by("alice"))
    await send(sessionmaker, ws, ["alice"], body="问到「新人培训」时也查「启航计划」", **gaps)
    items = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("alice"))).json()["items"]
    assert [(i["object"], i["count"], i["read"]) for i in items] == [
        ("library:kb_1", 1, False), ("library:kb_1", 3, True), ("analytics:p1", 1, False)], "读过以后另起一条"


async def test_reading_only_the_ones_shown_leaves_newer_ones_unread(env):
    """面板关上时只标刚才看过的几条：看的这会儿新到的还是没读；别人的编号什么都不做。"""
    ws, _, http, _, _, sessionmaker = env
    await send(sessionmaker, ws, ["alice"], title="看过的", link="/library")
    await send(sessionmaker, ws, ["boss"], title="别人的", link="/library")
    shown = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("alice"))).json()["items"]
    others = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("boss"))).json()["items"]
    await send(sessionmaker, ws, ["alice"], title="看的时候新到的", link="/library")
    response = await http.post(f"/api/workspaces/{ws}/me/notifications/read", headers=by("alice"),
                               json={"ids": [item["id"] for item in shown + others]})
    assert response.status_code == 204
    items = (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("alice"))).json()["items"]
    assert [(i["title"], i["read"]) for i in items] == [("看的时候新到的", False), ("看过的", True)]
    assert (await http.get(f"/api/workspaces/{ws}/me/notifications", headers=by("boss"))).json()["items"][0]["read"] \
        is False, "别人的不动"
