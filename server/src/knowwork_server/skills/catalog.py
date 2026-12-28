"""本会话可用技能清单的编译，以及宿主拉取技能内容。

- 只有已发布、已启用的技能进入清单。三段：企业技能（发到本空间、本空间没下架、没收窄或收窄后这个人在内，layers.py）、
  空间技能（按 RBAC 的 use 可见集合过滤）、个人技能（只给本人）。前两段还要这个人装着（installs.py）；这段对话的范围点了名的
  （named，例如专家带的技能）不看装没装，权限照看；
- 名称与认领的专业工具在清单内必须唯一：上层优先（企业 > 空间 > 个人），下层撞名或撞认领就跳过并记日志，
  不让一个技能的问题拖垮整张清单（单个技能编译失败只跳过它）；「已安装」里自己的技能与空间技能列表按同一套规则标出没生效的
  （inactive_personal、inactive_workspace），不另写一套判断；
- 这个人在本空间用不了的内置技能（下架了、收窄后不在内、或没装，bundled_off）随清单一起给宿主，宿主不注册它们；
- 拉内容时按此刻的授权重新编译清单，技能必须仍在清单里；请求的摘要可以是当前发布版本，
  也可以是该技能更早的发布版本（会话钉住打开时的版本），但不能是草稿或别的技能的包。
"""

import asyncio
import hashlib
import io
import logging
import zipfile
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass

from sqlalchemy import select

from ..access.rls import set_workspace
from ..access.workspaces import PLATFORM_WORKSPACE_ID
from .blobstore import BlobStore
from .errors import NOT_IN_MARKET, BlobIntegrityError, SkillFilesTooLarge, SkillNotFound
from .installs import Switches, switches_in
from .layers import (
    BUNDLED,
    DEFAULT,
    PLATFORM,
    Setting,
    platform_rows,
    platform_rows_in,
    settings_in,
    settings_of,
    usable,
)
from .models import Skill, SkillRelease
from .package import PackageLimits
from .service import WORKSPACE, AccessChecker, StorageUnavailable, read_content, scope_key
from .views import CatalogEntry, SkillContent, SkillFile, catalog_entry

log = logging.getLogger(__name__)

MAX_CATALOG = 64
MAX_CONTENT_BYTES = 1024 * 1024
# 附带文件合计（解开后）：宿主加载时落到执行环境（云端每段对话写一次，桌面端每个版本一次），太大的不交
MAX_FILES_BYTES = 50 * 1024 * 1024

# 没进清单的技能：技能 id → (范围, 原因)
Skipped = dict[str, tuple[str, str]]
# 一段对话的范围点了名的技能（conversations/scopes.py）；没有范围、没点名是 None
NamedOf = Callable[[str, str], Awaitable[Sequence[str] | None]]


@dataclass(frozen=True)
class Reached:
    """这个人够得着的一个技能。key 是「装了、卸了什么」里的键；个人技能没有装没装，算装着。"""

    key: str
    row: Skill
    installed: bool


class SkillCatalog:
    def __init__(self, sessionmaker, access: AccessChecker, blobs: BlobStore, *, proxied: bool = False) -> None:
        """proxied：部署开了出网代理，决定清单里哪些凭据算代填、哪些算后备（views.catalog_entry）。"""
        self._sessionmaker = sessionmaker
        self._access = access
        self._blobs = blobs
        self._proxied = proxied
        self._named_of: NamedOf | None = None

    def follow_scopes(self, named_of: NamedOf) -> None:
        """接上对话范围（扩展给的，例如专家）：named_in 按它取这段对话点了名的技能。"""
        self._named_of = named_of

    async def named_in(self, workspace_id: str, session_id: str) -> tuple[str, ...]:
        """这段对话的范围点了名的技能；没有范围、没点名是空的。取不到照样抛：宁可会话打不开，也不少给专家的技能。"""
        return tuple(await self._named_of(workspace_id, session_id) or ()) if self._named_of is not None else ()

    async def for_session(self, workspace_id: str, user_id: str, *,
                          named: Sequence[str] = ()) -> tuple[CatalogEntry, ...]:
        entries, _ = await self._compile(workspace_id, user_id, named)
        return entries

    async def market(self, workspace_id: str, user_id: str) -> tuple[list[Reached], Skipped, dict[str, Setting], Switches]:
        """上架给这个人的企业技能与空间技能（装没装都在）、装了却没生效的、本空间的设置、这个人的选择。"""
        reached, settings, switches = await self._reach(workspace_id, user_id)
        _, skipped = _deduplicate([item.row for item in reached if item.installed])
        return [item for item in reached if item.row.scope != "personal"], skipped, settings, switches

    async def market_content(self, workspace_id: str, user_id: str, key: str) -> str:
        """上架给这个人的一个企业技能或空间技能（装没装都行）现在发布的那一版的 SKILL.md 正文。"""
        reached, _, _ = await self._reach(workspace_id, user_id)
        item = next((item for item in reached if item.key == key and item.row.scope != "personal"), None)
        if item is None:
            raise SkillNotFound(NOT_IN_MARKET)
        return await read_content(self._blobs, {"contentDigest": catalog_entry(item.row).content_digest})

    async def inactive_personal(self, workspace_id: str, user_id: str) -> dict[str, str]:
        """本人已发布、已启用、却进不了会话的个人技能：技能 id → 原因（name_taken 同名的上层技能优先、
        tool_claimed 认领的工具已被上层技能认领、limit 清单满了）。"""
        _, skipped = await self._compile(workspace_id, user_id)
        return {skill_id: reason for skill_id, (scope, reason) in skipped.items() if scope == "personal"}

    async def inactive_workspace(self, workspace_id: str) -> dict[str, str]:
        """已发布、已启用、却被企业技能顶掉的空间技能（不看授权与收窄：企业技能收窄后，用不了它的人那里同名的空间技能
        照常生效，这里仍标出来提醒管理员）。"""
        rows = await self._published(workspace_id, "")
        workspace = [row for row in rows if row.scope == "workspace"]
        _, skipped = _deduplicate([*await self._platform(workspace_id, None), *workspace])
        return {skill_id: reason for skill_id, (scope, reason) in skipped.items() if scope == "workspace"}

    async def bundled_off(self, workspace_id: str, user_id: str, *, named: Sequence[str] = ()) -> tuple[str, ...]:
        """这个人在本空间用不了的内置技能名字：下架了、收窄后不在内，或没装（named 里的不看装没装）。"""
        async with self._sessionmaker() as session, session.begin():
            settings = await settings_in(session, workspace_id)
            switches = await switches_in(session, workspace_id, user_id)

        def given(key: str) -> bool:
            setting = settings.get(key, DEFAULT)
            return usable(self._access, workspace_id, user_id, key, setting) and (
                key[len(BUNDLED):] in named or switches.get(key, not setting.optional))

        # 两边都没有记录的是默认：上架、默认安装
        return tuple(sorted(key[len(BUNDLED):] for key in {*settings, *switches}
                            if key.startswith(BUNDLED) and not given(key)))

    async def _compile(self, workspace_id: str, user_id: str,
                       named: Sequence[str] = ()) -> tuple[tuple[CatalogEntry, ...], Skipped]:
        reached, _, _ = await self._reach(workspace_id, user_id)
        return _deduplicate([item.row for item in reached if item.installed or item.row.name in named],
                            proxied=self._proxied)

    async def _reach(self, workspace_id: str, user_id: str) -> tuple[list[Reached], dict[str, Setting], Switches]:
        """这个人够得着的全部技能（上层在前），各带装没装。"""
        if not self._access.check(user_id, workspace_id, "workspace", "use"):
            return [], {}, {}
        # 每轮发消息都要编一次：几样在一个事务里读（原来各开一个，2026-11-09 压测里每轮 3 个事务）
        async with self._sessionmaker() as session, session.begin():
            rows = await _published_in(session, workspace_id, user_id)
            settings = await settings_in(session, workspace_id)
            switches = await switches_in(session, workspace_id, user_id)
            upper = await platform_rows_in(session, workspace_id)
        visible = self._access.visible_resources(user_id, workspace_id, "skill", "use")
        allowed = [row for row in rows if row.scope == "personal" or visible.allows(row.id)]
        reached = []
        for row in (*self._kept(upper, settings, workspace_id, user_id), *allowed):
            key = f"{PLATFORM if row.scope == 'platform' else WORKSPACE}{row.id}"
            preinstalled = (not settings.get(key, DEFAULT).optional) if row.scope == "platform" else row.default_install
            reached.append(Reached(key=key, row=row,
                                   installed=row.scope == "personal" or switches.get(key, preinstalled)))
        return reached, settings, switches

    async def _platform(self, workspace_id: str, user_id: str | None) -> list[Skill]:
        """本空间没停用的企业技能；给了人时再按收窄过滤（None 是不分人的管理视角）。"""
        settings = await settings_of(self._sessionmaker, workspace_id)
        return self._kept(await platform_rows(self._sessionmaker, workspace_id), settings, workspace_id, user_id)

    def _kept(self, rows: list[Skill], settings: dict[str, Setting], workspace_id: str,
              user_id: str | None) -> list[Skill]:
        def keep(row: Skill) -> bool:
            key = f"{PLATFORM}{row.id}"
            setting = settings.get(key, DEFAULT)
            return not setting.off if user_id is None else usable(self._access, workspace_id, user_id, key, setting)

        return [row for row in rows if keep(row)]

    async def _published(self, workspace_id: str, user_id: str) -> list[Skill]:
        async with self._sessionmaker() as session, session.begin():
            return await _published_in(session, workspace_id, user_id)

    async def load(self, workspace_id: str, user_id: str, name: str, digest: str, *,
                   named: Sequence[str] = ()) -> SkillContent:
        entry = next((e for e in await self.for_session(workspace_id, user_id, named=named) if e.name == name), None)
        if entry is None:
            raise SkillNotFound("技能不在本会话的可用范围内")
        version, content_digest = entry.version, entry.content_digest
        if digest != entry.digest:
            home = PLATFORM_WORKSPACE_ID if entry.scope == "platform" else workspace_id  # 企业技能的发布记录在平台空间
            release = await self._release(home, entry.skill_id, digest)
            if release is None:
                raise SkillNotFound("技能版本不在本会话的可用范围内")
            version, content_digest = release.version, str(release.manifest.get("contentDigest", ""))
        try:
            body = await self._blobs.get(content_digest, max_bytes=MAX_CONTENT_BYTES)
        except BlobIntegrityError as error:
            log.error("skill %s content %s unreadable: %s", name, content_digest, error)
            raise StorageUnavailable() from error
        try:
            text = body.decode("utf-8")
        except UnicodeDecodeError as error:
            raise StorageUnavailable() from error
        return SkillContent(name=name, version=version, digest=digest, content_digest=content_digest, content=text)

    async def files(self, workspace_id: str, user_id: str, name: str, digest: str, *,
                    named: Sequence[str] = ()) -> tuple[SkillFile, ...]:
        """这段会话能用的这个技能在这个摘要上的附带文件（SKILL.md 以外，路径相对技能根目录）：宿主加载时落到执行环境
        （方案 tech-design-skill-resources §4.1）。放行同 load；逐个按发布时记下的 SHA-256 核对。"""
        entry = next((e for e in await self.for_session(workspace_id, user_id, named=named) if e.name == name), None)
        if entry is None:
            raise SkillNotFound("技能不在本会话的可用范围内")
        home = PLATFORM_WORKSPACE_ID if entry.scope == "platform" else workspace_id  # 企业技能的发布记录在平台空间
        release = await self._release(home, entry.skill_id, digest)
        if release is None:
            raise SkillNotFound("技能版本不在本会话的可用范围内")
        listed = [item for item in release.manifest.get("files") or ()
                  if isinstance(item, dict) and item.get("path") != "SKILL.md"]
        if sum(int(item.get("size", 0)) for item in listed) > MAX_FILES_BYTES:
            raise SkillFilesTooLarge()
        if not listed:
            return ()
        try:
            archive = await self._blobs.get(digest, max_bytes=PackageLimits().max_archive_bytes)
        except BlobIntegrityError as error:
            log.error("skill %s archive %s unreadable: %s", name, digest, error)
            raise StorageUnavailable() from error
        return await asyncio.to_thread(_extract, archive, str(release.manifest.get("rootPrefix") or ""), listed)

    async def _release(self, workspace_id: str, skill_id: str, digest: str) -> SkillRelease | None:
        async with self._sessionmaker() as session, session.begin():
            await set_workspace(session, workspace_id)
            return await session.scalar(select(SkillRelease).where(
                SkillRelease.skill_id == skill_id, SkillRelease.archive_digest == digest).limit(1))


async def _published_in(session, workspace_id: str, user_id: str) -> list[Skill]:
    """本空间已发布、已启用的空间技能与这个人的个人技能（行级安全变量切到这个空间）。"""
    await set_workspace(session, workspace_id)
    rows = (await session.scalars(select(Skill).where(
        Skill.workspace_id == workspace_id, Skill.enabled.is_(True), Skill.status == "published",
        Skill.scope_key.in_(("workspace", scope_key("personal", user_id)))))).all()
    # 空间技能优先，其次按名称，保证跳过规则确定
    return sorted(rows, key=lambda row: (row.scope != "workspace", row.name))


def _deduplicate(rows: list[Skill], *, proxied: bool = False) -> tuple[tuple[CatalogEntry, ...], Skipped]:
    names: set[str] = set()
    claimed: dict[str, str] = {}
    entries: list[CatalogEntry] = []
    skipped: Skipped = {}
    for row in rows:
        entry = catalog_entry(row, proxied=proxied)
        clash = next((tool for tool in entry.unlocks if tool in claimed), None)
        if entry.name in names or clash is not None or not entry.content_digest:
            log.warning("skill %s skipped from session catalog (name or claimed tool %s already taken)",
                        entry.name, clash)
            reason = "name_taken" if entry.name in names else "tool_claimed" if clash else "invalid"
            skipped[row.id] = (row.scope, reason)
            continue
        if len(entries) >= MAX_CATALOG:
            skipped[row.id] = (row.scope, "limit")
            continue
        names.add(entry.name)
        claimed.update({tool: entry.name for tool in entry.unlocks})
        entries.append(entry)
    if any(reason == "limit" for _, reason in skipped.values()):
        log.warning("session catalog truncated at %d skills", MAX_CATALOG)
    return tuple(entries), skipped


def _extract(archive: bytes, root: str, listed: list[dict]) -> tuple[SkillFile, ...]:
    """从技能包里取出这几个文件（root 是包里技能根目录的前缀），内容和发布时记下的 SHA-256 对不上就当存储坏了。"""
    found: list[SkillFile] = []
    try:
        with zipfile.ZipFile(io.BytesIO(archive)) as package:
            for item in listed:
                path = str(item["path"])
                data = package.read(root + path)
                digest = hashlib.sha256(data).hexdigest()
                if digest != item.get("sha256"):
                    raise StorageUnavailable()
                found.append(SkillFile(path=path, sha256=digest, content=data))
    except (KeyError, zipfile.BadZipFile) as error:
        raise StorageUnavailable() from error
    return tuple(found)
