"""某人在对话里能用的技能（for_user）：本会话清单（企业、空间、个人）加上宿主内置的技能，@ 菜单用；
技能市场（market）：上架给这个人的全部技能，各带装没装，「技能」页用。

内置技能这个人在本空间用不了的（下架了、收窄后不在内、没装）不列；和会话清单里的技能同名的也不列（宿主那边同名时只给会话清单里那份）。
"""

from collections.abc import Sequence

from sqlalchemy.ext.asyncio import async_sessionmaker

from .bundled import BundledSkills
from .catalog import SkillCatalog
from .errors import NOT_IN_MARKET, SkillNotFound
from .installs import MarketSkill, switch
from .layers import BUNDLED, DEFAULT, usable
from .service import AccessChecker
from .views import AvailableSkill, catalog_entry

SOURCE_ORDER = {"platform": 0, "bundled": 1, "workspace": 2, "personal": 3}


class SkillAvailability:
    def __init__(self, sessionmaker: async_sessionmaker, access: AccessChecker, catalog: SkillCatalog,
                 bundled: BundledSkills) -> None:
        self._sessionmaker = sessionmaker
        self._access = access
        self._catalog = catalog
        self._bundled = bundled

    async def for_user(self, workspace_id: str, user_id: str, *,
                       named: Sequence[str] = ()) -> tuple[AvailableSkill, ...]:
        """named：所在对话的范围点了名的技能（例如专家带的），没装也算。"""
        entries = await self._catalog.for_session(workspace_id, user_id, named=named)
        own = [AvailableSkill(name=e.name, description=e.description, source=e.scope, version=e.version,
                              user_invocable=e.user_invocable, kind=e.kind, kind_definition=e.kind_definition)
               for e in entries]
        hidden = {skill.name for skill in own} | set(await self._catalog.bundled_off(workspace_id, user_id, named=named))
        bundled = [skill for skill in await self._bundled.list() if skill.name not in hidden]
        return tuple(sorted((*own, *bundled), key=lambda s: (SOURCE_ORDER.get(s.source, 9), s.name)))

    async def market(self, workspace_id: str, user_id: str) -> tuple[MarketSkill, ...]:
        if not self._access.check(user_id, workspace_id, "workspace", "use"):
            return ()
        reached, skipped, settings, switches = await self._catalog.market(workspace_id, user_id)
        listed = []
        for item in reached:
            entry = catalog_entry(item.row)
            category = settings.get(item.key, DEFAULT).category if entry.scope == "platform" else item.row.category
            listed.append(MarketSkill(
                key=item.key, name=entry.name, description=entry.description, source=entry.scope, version=entry.version,
                category=category, installed=item.installed, user_invocable=entry.user_invocable,
                inactive=skipped.get(item.row.id, (None, None))[1], kind=entry.kind,
                kind_definition=entry.kind_definition))
        # 同 layers.UpperSkills.list：企业技能有同名的，内置那份不列
        taken = {skill.name for skill in listed if skill.source == "platform"}
        for skill in await self._bundled.list():
            key = f"{BUNDLED}{skill.name}"
            setting = settings.get(key, DEFAULT)
            if skill.name not in taken and usable(self._access, workspace_id, user_id, key, setting):
                listed.append(MarketSkill(
                    key=key, name=skill.name, description=skill.description, source="bundled", version="",
                    category=setting.category, installed=switches.get(key, not setting.optional),
                    user_invocable=skill.user_invocable))
        return tuple(sorted(listed, key=lambda s: (SOURCE_ORDER.get(s.source, 9), s.name)))

    async def content(self, workspace_id: str, user_id: str, key: str) -> str:
        """市场里一个技能的 SKILL.md 正文，装之前先看清它做什么；不在他市场里的当不存在。"""
        if not key.startswith(BUNDLED):
            return await self._catalog.market_content(workspace_id, user_id, key)
        if not any(skill.key == key for skill in await self.market(workspace_id, user_id)):
            raise SkillNotFound(NOT_IN_MARKET)
        return next((skill.content for skill in await self._bundled.list() if f"{BUNDLED}{skill.name}" == key), "")

    async def set_installed(self, workspace_id: str, user_id: str, key: str, installed: bool) -> None:
        """装、卸市场里的一个技能；不在他市场里的（没上架、没给他）当不存在。"""
        if not any(skill.key == key for skill in await self.market(workspace_id, user_id)):
            raise SkillNotFound(NOT_IN_MARKET)
        await switch(self._sessionmaker, workspace_id, user_id, key, installed)
