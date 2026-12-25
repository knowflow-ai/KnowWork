"""上传的插件：空间插件（管理员上传、授权给全空间或一部分人）与个人插件（成员自己上传，只有本人用）。

一个人实际生效的上传插件 = 管理员定为默认启用且给了他的 + 管理员定为可选、给了他、他自己开着的
+ 他自己装并开着的（空间允许个人安装、包名不在禁用清单里）。同名时空间的优先；空间里已有同名插件时个人不能再装一份
（防止绕过授权）。「适用于」决定它装到哪：云端对话（共享宿主，按会话装）、本机对话（他电脑上的桌面端）。

只有一个共享宿主（方案 tech-design-shared-host-plugins）：空间插件经空间管理员上架进共享宿主；个人插件只给本机对话用，
在用户自己的电脑上跑，不进服务端。

压缩包存对象存储、按内容摘要寻址；上传时只做静态检查（archive.py），不执行包里的代码。开了试装（KNOWWORK_PLUGIN_TRIAL）
时，空间插件另在 worker 里试装一遍（trial_job.py）：上传后先是「检查中」，通过了才可用、才进共享宿主。
"""

import asyncio
import logging
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from typing import Any, Protocol

from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import async_sessionmaker

from ..db.base import in_workspace
from ..jobs import enqueue
from .archive import MAX_ARCHIVE_BYTES, ArchiveInvalid, InspectedArchive, inspect_archive
from .catalog import CATALOG
from .data_tables import tables_from_json
from .models import (
    MODE_OFF,
    MODE_ON,
    MODE_OPTIONAL,
    MODES,
    SOURCE_NPM,
    SOURCE_UPLOAD,
    STATUS_CHECKING,
    STATUS_READY,
    TARGET_CLOUD,
    TARGET_DEVICE,
    TARGETS,
    UPLOADED,
    PluginDatum,
    PluginInstallation,
    PluginRecord,
    PluginRecordChange,
    PluginSwitch,
    PluginWorkspaceSetting,
)
from .npm_fetch import Refused, require_exact
from .npm_job import KIND as NPM_KIND
from .npm_job import awaiting
from .placement import Placement, placement_of
from .records import DataTarget
from .service import WORKSPACE, Forbidden, Invalid
from .trial_job import KIND as TRIAL_KIND
from .trial_job import STAGED_FIELDS
from .ui_manifest import PluginUi
from .zip_upload import as_tgz

log = logging.getLogger(__name__)
RESOURCE_TYPE = "plugin"
EVERYONE = "role:editor"  # 「全体成员」：同技能、MCP 的「给谁用」
# 插件的三档（资源授权的动作，高档含低档）：使用、编辑（改共享数据）、管理（审批）；含义在插件数据的权限规则里
TIER_USE, TIER_EDIT, TIER_OWNER = "use", "edit", "owner"
TIERS = (TIER_USE, TIER_EDIT, TIER_OWNER)
SCOPE_WORKSPACE, SCOPE_PERSONAL = "workspace", "personal"
MAX_BLOCKED = 200
MAX_REJECT_REASON = 500  # 同技能提交「不通过」的原因上限
RESERVED_NAMES = frozenset(plugin.key for plugin in CATALOG)  # 预置插件的键，上传的插件不能用



def _ui_json(ui: PluginUi) -> dict[str, Any]:
    """存进清单的界面：编号、标题、位置、源码文件（app），声明了的话还有能连的地址（connectDomains）、能加载资源的地址
    （resourceDomains）。列界面的接口原样交给页面，页面按地址给这个界面生成内容安全策略。"""
    plain = {key: value for key, value in asdict(ui).items()
             if key not in ("connect_domains", "resource_domains") and value != ""}
    domains = {"connectDomains": list(ui.connect_domains), "resourceDomains": list(ui.resource_domains)}
    return {**plain, **{key: value for key, value in domains.items() if value}}

class Access(Protocol):
    def check(self, user_id: str, workspace_id: str, resource: str, action: str) -> bool: ...

    async def set_grants(self, actor_id: str, workspace_id: str, resource: str,
                         grants: Mapping[str, str]) -> tuple[Any, ...]: ...

    async def list_grants(self, actor_id: str, workspace_id: str, *, subject: str | None = None,
                          resource: str | None = None) -> tuple[Any, ...]: ...


class Blobs(Protocol):
    async def put(self, data: bytes) -> str: ...

    async def get(self, digest: str, *, max_bytes: int) -> bytes: ...


# 空间插件带上也不行的模块：桌面端特意停掉的插件管理，打开了模型就能往本机宿主里装别的插件
_NEVER_SHARED = ("@deepseek-ai/dsh-plugin-manager", "@deepseek-ai/dsh-client-ui-plugin-manager")


def _require_inserts_only(inspected: InspectedArchive) -> None:
    """空间插件的配置补丁只许插入新条目：停用、改动别的条目会动到我们自己的组合，在共享宿主里还影响所有人的对话。
    个人插件只在本人的电脑上跑（机器归他一人），不拦。"""
    if inspected.other_patches:
        raise Invalid("空间插件的配置补丁只能插入自己的条目，不能停用或改动别的条目：" + "、".join(inspected.other_patches[:5]))
    banned = [module for module in inspected.foreign_modules if module.startswith(_NEVER_SHARED)]
    if banned:
        raise Invalid("空间插件不能带上插件管理（它能往宿主里再装别的插件）：" + "、".join(banned[:5]))


def _placement(inspected: InspectedArchive) -> Placement:
    return placement_of(inspected.name, inspected.capabilities, inspected.foreign_modules,
                        official_client=inspected.ui_manifest.official_client)


def _placement_of_row(row: PluginInstallation) -> Placement:
    modules = [str(item.get("module") or "") for item in row.components or () if isinstance(item, dict)]
    return placement_of(row.plugin, row.capabilities or (), [module for module in modules if module],
                        official_client=row.official_client)


def _placed(placement: Placement, wanted: Sequence[str], current: Sequence[str] = ()) -> list[str]:
    """空间插件实际放在哪：不能给云端对话用的，两边都要时只留本机（页面照返回的说明原因）；只要云端的、现在正给云端用着的
    （升级后会从大家的云端对话里消失）不悄悄改，拒绝并说清原因。"""
    if placement.cloud or TARGET_CLOUD not in wanted:
        return list(wanted)
    why = "；".join(placement.cloud_blockers)
    if TARGET_CLOUD in current:
        raise Invalid(f"这一版不能给云端对话用（{why}），而现在的版本正在云端对话里用。请先把「适用于」改成只有本机对话，或换一个版本")
    if TARGET_DEVICE not in wanted:
        raise Invalid(f"这个插件不能给云端对话用：{why}。云端对话的宿主是所有人共用的，请改选「本机对话」")
    return [target for target in wanted if target != TARGET_CLOUD]


async def _drop_records(session: Any, workspace_id: str, which: Any) -> None:
    """删一批记录和它们的改动记录（插件删了、成员移出时）。"""
    chosen = select(PluginRecord.id).where(PluginRecord.workspace_id == workspace_id, which)
    await session.execute(delete(PluginRecordChange).where(PluginRecordChange.workspace_id == workspace_id,
                                                           PluginRecordChange.record_id.in_(chosen)))
    await session.execute(delete(PluginRecord).where(PluginRecord.workspace_id == workspace_id, which))


class NotFound(Exception):
    pass


@dataclass(frozen=True)
class PluginSettings:
    allow_personal: bool = True  # 允许成员安装个人插件
    allow_personal_device: bool = True  # 允许成员给本机对话装个人插件
    blocked: tuple[str, ...] = ()  # 禁用清单（包名）


@dataclass(frozen=True)
class Installed:
    """一个上传的插件。scope：workspace 空间插件、personal 个人插件。"""

    id: str
    name: str
    version: str
    description: str
    scope: str
    owner: str  # 个人插件的属主；空间插件为空
    mode: str  # 空间插件的档；个人插件恒为 optional（开关在本人手里）
    targets: tuple[str, ...]
    capabilities: tuple[str, ...]
    tools: tuple[str, ...]
    status: str
    reason: str
    size: int
    narrowed: bool = False
    # 空间插件给谁用、各是什么档：[{subject, action}]，action 是 use 使用 / edit 编辑 / owner 管理（只有管理员的列表里带）
    grants: tuple[dict, ...] = ()
    blocked: bool = False
    submitted: bool = False  # 个人插件：本人已经提交给管理员、等管理员转成空间插件
    rejection: str = ""  # 个人插件：管理员退回了最近一次提交，这是原因；没退回为空
    updated_by: str | None = None
    title: str = ""  # 作者写的标题（插件页卡片上显示它，没有显示包名）
    components: tuple[dict, ...] = ()  # 组件清单（archive.Component）；说明文档太长，单独取（detail）
    ui: tuple[dict, ...] = ()  # 界面清单里的界面（ui_manifest.PluginUi）
    app_only_tools: tuple[str, ...] = ()  # 只给界面调的工具
    official_client: bool = False  # 包里带官方客户端界面：我们的页面不显示，工具和技能照常
    # 待生效的新版本：{version, status, reason}（同名再传、原来那一版能用时，新包单独试装，通过了才换上）；没有为空
    update: dict | None = None
    cloud_blockers: tuple[str, ...] = ()  # 为什么不能给云端对话用（placement.py）；能用时为空
    notes: tuple[str, ...] = ()  # 装上以后要知道的
    fetching: bool = False  # 正在从 npm 取这一版（还没有压缩包）
    source: str = SOURCE_UPLOAD  # upload 上传的、npm 从 npm 添加的


@dataclass(frozen=True)
class Mine:
    """「我的插件」里上传的一行。"""

    id: str
    name: str
    version: str
    description: str
    scope: str
    targets: tuple[str, ...]
    capabilities: tuple[str, ...]
    status: str
    reason: str
    enabled: bool
    locked: bool  # 管理员定了默认启用，自己不能关
    blocked: bool  # 包名在禁用清单里：开着也不生效
    submitted: bool = False  # 自己装的：已经提交给管理员
    rejection: str = ""  # 自己装的：管理员退回了最近一次提交，这是原因；没退回为空
    title: str = ""
    components: tuple[dict, ...] = ()
    tools: tuple[str, ...] = ()  # 试装时看到它新增的工具
    ui: tuple[dict, ...] = ()
    official_client: bool = False
    update: dict | None = None  # 同 Installed.update


@dataclass(frozen=True)
class EffectiveUpload:
    """宿主（共享宿主或桌面端）要装的一个插件。"""

    id: str
    name: str
    version: str
    digest: str
    size: int


def _view(row: PluginInstallation, *, blocked: frozenset[str] = frozenset(),
          grants: tuple[dict, ...] = ()) -> Installed:
    placement = _placement_of_row(row)
    return Installed(id=row.id, name=row.plugin, version=row.version, description=row.description,
                     scope=SCOPE_PERSONAL if row.owner_user_id else SCOPE_WORKSPACE, owner=row.owner_user_id,
                     mode=row.mode, targets=tuple(row.targets), capabilities=tuple(row.capabilities),
                     tools=tuple(row.tool_names), status=row.status, reason=row.status_reason,
                     size=row.archive_bytes, narrowed=row.narrowed, grants=grants,
                     blocked=bool(row.owner_user_id) and row.plugin in blocked,
                     submitted=row.submitted_at is not None, rejection=row.reject_reason or "",
                     updated_by=row.updated_by, title=row.title,
                     components=tuple(row.components or ()), ui=tuple(row.ui or ()),
                     app_only_tools=tuple(row.app_only_tools or ()), official_client=row.official_client,
                     update=_update_of(row), cloud_blockers=placement.cloud_blockers, notes=placement.notes,
                     fetching=awaiting(row, row.version) and not row.pending, source=row.source)


def _update_of(row: PluginInstallation) -> dict | None:
    """待生效新版本给页面看的那几样：版本、试装状态、没通过的原因"""
    pending = row.pending
    if not pending:
        return None
    return {"version": str(pending.get("version") or ""), "status": str(pending.get("status") or ""),
            "reason": str(pending.get("status_reason") or "")}


# 再提交或被转成空间插件时，清掉上次退回的记录
_NOT_REJECTED: dict[str, Any] = {"rejected_at": None, "reject_reason": ""}


def _shared(row: PluginInstallation) -> bool:
    """进共享宿主的：空间插件，试装通过的就是现在这份包。"""
    return not row.owner_user_id and bool(row.archive_digest) and row.trialed_digest == row.archive_digest


def _targets(raw: Sequence[str] | None) -> list[str]:
    wanted = [target for target in TARGETS if target in (raw if raw is not None else TARGETS)]
    if not wanted or (raw is not None and any(item not in TARGETS for item in raw)):
        raise Invalid("「适用于」至少选一个：云端对话、本机对话")
    return wanted


class _Superseded(Exception):
    """从 npm 取好的这一份已经没人在等。"""


class UploadService:
    def __init__(self, sessionmaker: async_sessionmaker, access: Access, blobs: Blobs, *,
                 cloud: bool = False, ui_network: bool = False, npm: bool = False) -> None:
        self._sessions = sessionmaker
        self._access = access
        self._blobs = blobs
        # 这个部署开没开试装：开了空间插件才试装、才给云端对话用（试装通过的进共享宿主）；没开时空间插件只在本机对话
        # （桌面端）里生效。个人插件不管开没开都只给本机对话用
        self.cloud = cloud
        self.ui_network = ui_network
        self.npm = npm  # 能不能从 npm 添加：取包在会话沙箱里做，部署没开沙箱就不行

    # ---- 权限 ----

    def _admin(self, user_id: str, workspace_id: str) -> bool:
        return self._access.check(user_id, workspace_id, WORKSPACE, "edit")

    def _require_admin(self, actor: str, workspace_id: str) -> None:
        if not self._admin(actor, workspace_id):
            raise Forbidden()

    def _require_member(self, actor: str, workspace_id: str) -> None:
        if not self._access.check(actor, workspace_id, WORKSPACE, "use"):
            raise Forbidden()

    def _granted(self, user_id: str, workspace_id: str, row: PluginInstallation) -> bool:
        """空间插件给没给这个人：没收窄是全空间；收窄后看资源授权，管理员一直有。"""
        return (not row.narrowed or self._admin(user_id, workspace_id)
                or self._access.check(user_id, workspace_id, f"{RESOURCE_TYPE}:{row.id}", "use"))

    async def tier(self, workspace_id: str, user_id: str, row: PluginInstallation) -> str | None:
        """这个人对这个插件是什么档（插件数据的权限规则用）：owner 管理 / edit 编辑 / use 使用；用不了是 None。
        空间插件看资源授权（高档含低档），给了他用（没收窄）至少是使用。空间所有者按默认权限就是管理；空间管理员同所有者，
        也是管理：和他在技能、工具、知识库上的默认权限一致，「给谁用」本来归他改，不给也挡不住他。
        个人插件只有装它的人，是管理。"""
        if row.owner_user_id:
            return TIER_OWNER if row.owner_user_id == user_id else None
        if not self._access.check(user_id, workspace_id, WORKSPACE, "use"):
            return None
        if self._admin(user_id, workspace_id):
            return TIER_OWNER
        resource = f"{RESOURCE_TYPE}:{row.id}"
        for tier in (TIER_OWNER, TIER_EDIT):
            if self._access.check(user_id, workspace_id, resource, tier):
                return tier
        return TIER_USE if self._granted(user_id, workspace_id, row) else None

    async def data_target(self, workspace_id: str, user_id: str, plugin: str) -> DataTarget | None:
        """插件数据表（records.py）用的那一份安装：这个人此刻生效的（云端、本机任一种对话）、包名是 plugin 的那一份，
        同名的空间插件优先于个人插件；带它声明的表和这个人的档位（资源授权的管理档就是清单里的 manage）。"""
        rows = [row for target in TARGETS for row in await self.effective_rows(workspace_id, user_id, target)
                if row.plugin == plugin]
        if not rows:
            return None
        row = next((item for item in rows if not item.owner_user_id), rows[0])
        tier = await self.tier(workspace_id, user_id, row)
        return DataTarget(installation_id=row.id, tables=tables_from_json(row.data_tables),
                          tier="manage" if tier == TIER_OWNER else tier)

    # ---- 读库 ----

    async def _rows(self, workspace_id: str, *owners: str) -> list[PluginInstallation]:
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                query = select(PluginInstallation).where(PluginInstallation.workspace_id == workspace_id,
                                                         PluginInstallation.source.in_(UPLOADED))
                if owners:
                    query = query.where(PluginInstallation.owner_user_id.in_(owners))
                return list(await session.scalars(query.order_by(PluginInstallation.plugin)))

    async def _row(self, workspace_id: str, plugin_id: str) -> PluginInstallation:
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                row = await session.scalar(select(PluginInstallation).where(
                    PluginInstallation.workspace_id == workspace_id, PluginInstallation.id == plugin_id,
                    PluginInstallation.source.in_(UPLOADED)))
        if row is None:
            raise NotFound()
        return row

    async def _switches(self, workspace_id: str, user_id: str) -> dict[str, bool]:
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                rows = await session.execute(select(PluginSwitch.plugin, PluginSwitch.enabled).where(
                    PluginSwitch.workspace_id == workspace_id, PluginSwitch.user_id == user_id))
        return dict(rows.all())

    async def settings(self, workspace_id: str) -> PluginSettings:
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                row = await session.get(PluginWorkspaceSetting, workspace_id)
        if row is None:
            return PluginSettings()
        return PluginSettings(allow_personal=row.allow_personal, allow_personal_device=row.allow_personal_device,
                              blocked=tuple(row.blocked))

    # ---- 管理员 ----

    async def set_settings(self, actor: str, workspace_id: str, settings: PluginSettings) -> PluginSettings:
        self._require_admin(actor, workspace_id)
        blocked = tuple(dict.fromkeys(name.strip() for name in settings.blocked if name.strip()))
        if len(blocked) > MAX_BLOCKED or any(len(name) > 128 for name in blocked):
            raise Invalid(f"禁用清单最多 {MAX_BLOCKED} 个包名，每个不超过 128 个字符")
        values = {"allow_personal": settings.allow_personal, "allow_personal_device": settings.allow_personal_device,
                  "blocked": list(blocked), "updated_by": actor, "updated_at": func.now()}
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(insert(PluginWorkspaceSetting).values(workspace_id=workspace_id, **values)
                                      .on_conflict_do_update(index_elements=["workspace_id"], set_=values))
        return replace(settings, blocked=blocked)

    async def workspace_list(self, actor: str, workspace_id: str) -> tuple[tuple[Installed, ...], tuple[Installed, ...]]:
        """（空间插件, 成员安装的个人插件）。空间插件带收窄后给了谁。"""
        self._require_admin(actor, workspace_id)
        rows = await self._rows(workspace_id)
        blocked = frozenset((await self.settings(workspace_id)).blocked)
        shared = []
        for row in (r for r in rows if not r.owner_user_id):
            shared.append(_view(row, grants=await self._grants_of(actor, workspace_id, row)))
        return tuple(shared), tuple(_view(row, blocked=blocked) for row in rows if row.owner_user_id)

    async def _grants_of(self, actor: str, workspace_id: str, row: PluginInstallation) -> tuple[dict, ...]:
        """空间插件上的全部显式授权（给谁用带档位，含资源授权页授的），按对象排；没收窄又没给全体成员单独授档时，
        补一条「全体成员 使用」（没收窄本来就是全空间能用）。"""
        found = {grant.subject: grant.action
                 for grant in await self._access.list_grants(actor, workspace_id, resource=f"{RESOURCE_TYPE}:{row.id}")}
        if not row.narrowed:
            found.setdefault(EVERYONE, TIER_USE)
        return tuple({"subject": subject, "action": found[subject]} for subject in sorted(found))

    async def update(self, actor: str, workspace_id: str, plugin_id: str, *, mode: str | None = None,
                     targets: Sequence[str] | None = None, grants: Mapping[str, str] | None = None) -> Installed:
        """改空间插件的档、适用于、给谁用。给谁用带档位（对象 → 使用、编辑或管理），整体替换这个插件上的授权：选了
        全体成员就是不收窄，否则收窄到选中的对象。授权与标记分两步写，顺序保证中途失败也不会放大：收窄时先写授权再立
        标记，放开时先撤标记再写授权。"""
        self._require_admin(actor, workspace_id)
        row = await self._row(workspace_id, plugin_id)
        if row.owner_user_id:
            raise Invalid("个人插件由本人管理；不想让它生效请把包名加进禁用清单")
        if mode is not None and mode not in MODES:
            raise Invalid("档位只能是关闭、默认启用或可选")
        changes: dict[str, Any] = {"updated_by": actor}
        if mode is not None:
            changes["mode"] = mode
        if targets is not None:
            changes["targets"] = _targets(targets)
            if TARGET_CLOUD not in row.targets:  # 本来就给云端用着的不动，只管新勾上的
                blockers = _placement_of_row(row).cloud_blockers
                if TARGET_CLOUD in changes["targets"] and blockers:
                    raise Invalid("这个插件不能给云端对话用：" + "；".join(blockers))
                if TARGET_CLOUD in changes["targets"] and self.cloud and row.status == STATUS_READY and not _shared(row):
                    raise Invalid("这个插件没有在服务端试装通过，不能给云端对话用（可能要用桌面端才有的服务）")
        if grants is not None and any(tier not in TIERS for tier in grants.values()):
            raise Invalid("档位只能是使用、编辑或管理")
        resource = f"{RESOURCE_TYPE}:{row.id}"
        if grants is not None and EVERYONE not in grants:
            await self._access.set_grants(actor, workspace_id, resource, grants)
            changes["narrowed"] = True
        elif grants is not None:
            changes["narrowed"] = False
        await self._write(workspace_id, plugin_id, changes)
        if grants is not None and EVERYONE in grants:
            await self._access.set_grants(actor, workspace_id, resource, grants)
        fresh = await self._row(workspace_id, plugin_id)
        return _view(fresh, grants=await self._grants_of(actor, workspace_id, fresh))

    async def _write(self, workspace_id: str, plugin_id: str, changes: dict[str, Any]) -> None:
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                row = await session.get(PluginInstallation, plugin_id)
                if row is None or row.workspace_id != workspace_id:
                    raise NotFound()
                for key, value in changes.items():
                    setattr(row, key, value)

    # ---- 从 npm 添加（npm_job.py 在后台取包）----

    async def add_from_npm(self, actor: str, workspace_id: str, name: str, version: str,
                           targets: Sequence[str] | None = None) -> Installed:
        """先在登记表占一行、排任务；取好以后 fetched 当一次上传处理。原来那一版能用时占在 pending 里，照常生效。"""
        self._require_admin(actor, workspace_id)
        if not self.npm:
            raise Invalid("这个部署没有开启会话沙箱，不能从 npm 添加；请上传打好依赖的安装包")
        try:
            require_exact(name, version)
        except Refused as error:
            raise Invalid(str(error)) from error
        if name in RESERVED_NAMES:
            raise Invalid(f"插件包名 {name} 和预置插件重名")
        wanted = _targets(targets)
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                live = await session.scalar(select(PluginInstallation).where(
                    PluginInstallation.workspace_id == workspace_id, PluginInstallation.owner_user_id == "",
                    PluginInstallation.plugin == name).with_for_update())
                if live is not None and live.status == STATUS_READY:
                    if live.version == version:
                        raise Invalid(f"空间里现在就是 {name} {version}")
                    live.pending = {"version": version, "status": STATUS_CHECKING, "status_reason": ""}
                    live.updated_by = actor
                    plugin_id, wanted = live.id, list(live.targets)  # 升级不动原来的适用于
                else:
                    values = {"version": version, "status": STATUS_CHECKING, "status_reason": "", "archive_digest": None,
                              "trialed_digest": None, "pending": None, "source": SOURCE_NPM, "updated_by": actor,
                              "updated_at": func.now()}
                    plugin_id = await session.scalar(
                        insert(PluginInstallation)
                        .values(id=f"pi_{uuid.uuid4().hex}", workspace_id=workspace_id, owner_user_id="", plugin=name,
                                mode=MODE_OFF, targets=wanted, **values)
                        .on_conflict_do_update(constraint="uq_plugin_installation", set_=values)
                        .returning(PluginInstallation.id))
                await enqueue(session, NPM_KIND, workspace_id=workspace_id, subject_id=plugin_id,
                              payload={"name": name, "version": version, "actor": actor, "targets": wanted})
        return _view(await self._row(workspace_id, plugin_id))

    async def fetched(self, actor: str, workspace_id: str, plugin_id: str, version: str, data: bytes,
                      targets: Sequence[str]) -> None:
        """npm 上的包取好了：和手工上传走同样的检查、登记、试装。不合规矩抛 Invalid（任务写成没通过）。"""
        try:
            inspected = await asyncio.to_thread(inspect_archive, data)
        except ArchiveInvalid as error:
            raise Invalid(str(error)) from error
        try:
            row = await self._row(workspace_id, plugin_id)
        except NotFound:
            return
        if not awaiting(row, version):
            return
        if (inspected.name, inspected.version) != (row.plugin, version):
            raise Invalid(f"取回来的是 {inspected.name} {inspected.version}，和要的不一样")
        try:
            await self._accept(actor, workspace_id, inspected, data, list(targets), awaited=plugin_id)
        except _Superseded:
            log.info("取好的插件没人等了，作废：%s %s", inspected.name, version)

    async def _accept(self, actor: str, workspace_id: str, inspected: InspectedArchive, data: bytes,
                      wanted: list[str], *, keep_targets: bool = False, awaited: str | None = None) -> Installed:
        """登记一个空间插件的包（检查已经过了）：规矩、重名、放在哪，存包，写登记表、排试装。"""
        _require_inserts_only(inspected)
        await self._require_unique_tools(workspace_id, "", inspected)
        # 还没有包的（正在从 npm 取）不算已经在用
        had = next((row.targets for row in await self._rows(workspace_id, "")
                    if row.plugin == inspected.name and row.archive_digest), [])
        if keep_targets:
            wanted = [target for target in TARGETS if target in wanted or target in had]
        wanted = _placed(_placement(inspected), wanted, had)
        await self._blobs.put(data)
        return await self._save(actor, workspace_id, "", inspected, wanted, awaited=awaited)

    # ---- 上传与删除（管理员传空间插件，成员传个人插件）----

    async def install(self, actor: str, workspace_id: str, scope: str, data: bytes,
                      targets: Sequence[str] | None = None, *, keep_targets: bool = False) -> Installed:
        """keep_targets：同名升级时适用于取原来的加上这次的（宿主替他装：本机造的插件拿到云端对话里再改，两边都还能用）；
        他自己在插件页上传时照他这次选的。"""
        personal = scope == SCOPE_PERSONAL
        settings = await self.settings(workspace_id)
        if personal:
            self._require_member(actor, workspace_id)
            if not settings.allow_personal:
                raise Invalid("这个空间没有开放成员安装个人插件，请联系空间管理员")
        else:
            self._require_admin(actor, workspace_id)
        wanted = _targets(targets)
        if personal:  # 个人插件只给本机对话用（网页端没有个人插件），给了云端的不算
            if not settings.allow_personal_device:
                raise Invalid("这个空间没有开放给本机对话安装个人插件")
            if targets is not None and TARGET_DEVICE not in wanted:
                raise Invalid("个人插件只给桌面端的本机对话用；要在云端对话里用，请提交给空间管理员转成空间插件")
            wanted = [TARGET_DEVICE]
        try:
            data = await asyncio.to_thread(as_tgz, data)  # 往下只有 .tgz 一种格式
            inspected = await asyncio.to_thread(inspect_archive, data)
        except ArchiveInvalid as error:
            raise Invalid(str(error)) from error
        if inspected.name in RESERVED_NAMES:
            # 预置插件的键和上传插件的包名在同一张登记表、同一份个人开关里：撞名会覆盖预置那一行、开关串在一起
            raise Invalid(f"插件包名 {inspected.name} 和预置插件重名，请在 package.json 里换一个名字")
        if personal:
            if inspected.name in settings.blocked:
                raise Invalid(f"空间管理员禁用了 {inspected.name}，不能安装")
            if any(row.plugin == inspected.name for row in await self._rows(workspace_id, "")):
                raise Invalid(f"空间里已经有 {inspected.name}，不能自己再装一份；要用请联系空间管理员授权")
        else:
            return await self._accept(actor, workspace_id, inspected, data, wanted, keep_targets=keep_targets)
        await self._require_unique_tools(workspace_id, actor, inspected)
        await self._blobs.put(data)
        return await self._save(actor, workspace_id, actor, inspected, wanted)

    async def _require_unique_tools(self, workspace_id: str, owner: str, inspected: InspectedArchive) -> None:
        """工具名在一个人用的插件里不能重复：宿主里工具名是全局的，后加载的同名工具登记失败、整个插件跑不起来（报
        「tool ... is already registered」）。装的时候就拦，说清和哪个插件的哪几个重名，智能体照着换前缀。
        个人插件（owner 是他）和他自己别的个人插件、没关掉的空间插件比；空间插件（owner 为空）和别的空间插件比（关着的也比，
        管理员随时会开）。同名的是升级，不算和自己撞。预置插件是官方的，工具名这里不知道，装上以后宿主报没跑起来时兜住。"""
        tools = set(inspected.ui_manifest.tools)
        if not tools:
            return
        for row in await self._rows(workspace_id, *(("", owner) if owner else ("",))):
            if row.plugin == inspected.name or (owner and not row.owner_user_id and row.mode == MODE_OFF):
                continue
            clash = sorted(tools & set(row.declared_tools or ()))
            if clash:
                where = "你装的" if row.owner_user_id else "空间里的"
                raise Invalid(f"工具名 {'、'.join(clash)} 和{where}插件「{row.title or row.plugin}」（{row.plugin}）重名："
                              "工具名在所有插件里不能重复，请换一个这个插件独有的前缀")

    async def _save(self, actor: str, workspace_id: str, owner: str, inspected: InspectedArchive,
                    targets: list[str], *, checked: PluginInstallation | None = None, mode: str | None = None,
                    awaited: str | None = None) -> Installed:
        """同一个属主下同名的再传一次是升级：换版本与压缩包，档位、给谁用、个人开关不动。mode 是新装时的档（不给按默认：
        个人插件可选、空间插件关闭），升级时不用。
        空间插件在开了试装时记成检查中、同一事务里排试装（个人插件只给本机用，不试装）；checked 是同一份包已经试装通过的
        那一行（转成空间插件时），结果照搬。
        原来那一版能用时不直接换：新包放进 pending 单独试装，原来那一版照常生效，通过了才换上（trial_job.py），
        没通过留着原来的、pending 里写明原因。原来那一版本来就不能用（检查中、没通过）的直接换。
        awaited 是在等这份包的那一行（从 npm 取的）：锁住再核对，中途被删、被换就抛 _Superseded，不把删掉的又建出来。"""
        if checked is not None and checked.status != STATUS_CHECKING:
            # 同一份包试装过就照搬结果（含试装通过的是哪份包：转成空间插件后直接能进共享宿主）
            trial = {"tool_names": list(checked.tool_names), "status": checked.status,
                     "status_reason": checked.status_reason,
                     "trialed_digest": checked.trialed_digest if checked.trialed_digest == inspected.digest else None}
        else:
            trial = {"tool_names": [], "status": STATUS_CHECKING if self.cloud and not owner else STATUS_READY,
                     "status_reason": ""}
        values = {"source": SOURCE_NPM if awaited else SOURCE_UPLOAD,
                  "version": inspected.version, "description": inspected.description, "title": inspected.title,
                  "detail": inspected.detail, "components": [asdict(item) for item in inspected.components],
                  "archive_digest": inspected.digest, "archive_bytes": inspected.size, "targets": targets,
                  "capabilities": list(inspected.capabilities), **trial, "updated_by": actor,
                  "ui": [_ui_json(item) for item in inspected.ui_manifest.ui],
                  "declared_tools": list(inspected.ui_manifest.tools),
                  "app_only_tools": list(inspected.ui_manifest.app_only_tools),
                  "official_client": inspected.ui_manifest.official_client,
                  "data_tables": inspected.data_tables,
                  "updated_at": func.now()}
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                live = await session.scalar(select(PluginInstallation).where(
                    PluginInstallation.workspace_id == workspace_id, PluginInstallation.owner_user_id == owner,
                    PluginInstallation.plugin == inspected.name).with_for_update())
                if awaited and (live is None or live.id != awaited or not awaiting(live, inspected.version)):
                    raise _Superseded()
                if live is not None and checked is None and self.cloud and not owner and live.status == STATUS_READY:
                    await self._stage(session, live, values, actor)
                    plugin_id = live.id
                else:
                    plugin_id = await self._replace(session, workspace_id, owner, inspected, values, trial, mode)
        return _view(await self._row(workspace_id, plugin_id))

    @staticmethod
    async def _stage(session, live: PluginInstallation, values: dict[str, Any], actor: str) -> None:
        """原来那一版能用：新包放进 pending 排试装（同一份包再传一次什么都不用变）。"""
        digest = values["archive_digest"]
        if live.archive_digest == digest:
            if live.pending and not live.pending.get("archive_digest"):  # 占着等 npm 取包的，不用再等
                live.pending = None
            return
        live.pending = {**{key: values[key] for key in STAGED_FIELDS}, "status": STATUS_CHECKING, "status_reason": ""}
        live.updated_by = actor
        await enqueue(session, TRIAL_KIND, workspace_id=live.workspace_id, subject_id=live.id,
                      payload={"digest": digest, "pending": True})

    @staticmethod
    async def _replace(session, workspace_id: str, owner: str, inspected: InspectedArchive, values: dict[str, Any],
                       trial: dict[str, Any], mode: str | None = None) -> str:
        """新装，或原来那一版本来就不能用：直接写这一版（有待生效的一并清掉），要试装的同一事务里排上。
        mode 只在新装时用；原来就有这一行的（升级）档位不动。"""
        values = {**values, "pending": None}
        plugin_id = await session.scalar(
            insert(PluginInstallation)
            .values(id=f"pi_{uuid.uuid4().hex}", workspace_id=workspace_id, owner_user_id=owner,
                    plugin=inspected.name,
                    mode=mode or (MODE_OPTIONAL if owner else MODE_OFF), narrowed=False, **values)
            .on_conflict_do_update(constraint="uq_plugin_installation", set_=values)
            .returning(PluginInstallation.id))
        if trial["status"] == STATUS_CHECKING:
            await enqueue(session, TRIAL_KIND, workspace_id=workspace_id, subject_id=plugin_id,
                          payload={"digest": inspected.digest})
        if owner:  # 自己装的默认开着；升级时不动他原来的开关
            await session.execute(
                insert(PluginSwitch).values(workspace_id=workspace_id, user_id=owner, plugin=inspected.name,
                                            enabled=True).on_conflict_do_nothing())
        return plugin_id

    async def remove(self, actor: str, workspace_id: str, plugin_id: str) -> Installed:
        """管理员删空间插件。压缩包留在对象存储里（按摘要共用，回收以后做）。"""
        self._require_admin(actor, workspace_id)
        row = await self._row(workspace_id, plugin_id)
        if row.owner_user_id:
            raise Invalid("个人插件由本人管理；不想让它生效请把包名加进禁用清单")
        # 给谁用、各档的授权都清掉（没收窄时也可能单独授过编辑、管理）
        await self._access.set_grants(actor, workspace_id, f"{RESOURCE_TYPE}:{row.id}", {})
        return await self._delete(workspace_id, row)

    async def remove_own(self, actor: str, workspace_id: str, plugin_id: str) -> Installed:
        """本人删自己装的个人插件。"""
        self._require_member(actor, workspace_id)
        row = await self._row(workspace_id, plugin_id)
        if row.owner_user_id != actor:
            raise NotFound()
        return await self._delete(workspace_id, row)

    async def _delete(self, workspace_id: str, row: PluginInstallation) -> Installed:
        plugin_id = row.id
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(delete(PluginInstallation).where(PluginInstallation.id == plugin_id))
                switches = delete(PluginSwitch).where(PluginSwitch.workspace_id == workspace_id,
                                                      PluginSwitch.plugin == row.plugin)
                if row.owner_user_id:
                    await session.execute(switches.where(PluginSwitch.user_id == row.owner_user_id))
                else:
                    # 删空间插件：各人对它的开关一起清掉；自己另装了同名个人插件的人，开关是那份个人插件的，留着
                    owners = select(PluginInstallation.owner_user_id).where(
                        PluginInstallation.workspace_id == workspace_id, PluginInstallation.plugin == row.plugin,
                        PluginInstallation.owner_user_id != "")
                    await session.execute(switches.where(PluginSwitch.user_id.not_in(owners)))
                await self._drop_data(session, workspace_id, row)
        return _view(row)

    @staticmethod
    async def _drop_data(session: Any, workspace_id: str, row: PluginInstallation) -> None:
        """插件删了，它留下的数据（plugins/data.py，按包名存）跟着删：只删再没有同名插件的人的。空间里还有同名插件时谁的都留着；
        删空间插件时，自己另装了同名个人插件的人的留着（那份个人插件还在用）。"""
        # 共享表的记录归这一份安装：谁的都删
        await _drop_records(session, workspace_id, PluginRecord.installation_id == row.id)
        left = set((await session.scalars(select(PluginInstallation.owner_user_id).where(
            PluginInstallation.workspace_id == workspace_id, PluginInstallation.plugin == row.plugin))).all())
        if "" in left:
            return
        data = delete(PluginDatum).where(PluginDatum.workspace_id == workspace_id, PluginDatum.plugin == row.plugin)
        # 按人的表的记录同键值数据：按包名存、跟着人走，删法一样
        person = and_(PluginRecord.plugin == row.plugin, PluginRecord.installation_id.is_(None))
        if row.owner_user_id:
            data = data.where(PluginDatum.user_id == row.owner_user_id)
            person = and_(person, PluginRecord.owner_user_id == row.owner_user_id)
        elif left:
            data = data.where(PluginDatum.user_id.not_in(left))
            person = and_(person, PluginRecord.owner_user_id.not_in(left))
        await session.execute(data)
        await _drop_records(session, workspace_id, person)

    @staticmethod
    async def forget_member(session: Any, workspace_id: str, user_id: str) -> None:
        """成员被移出空间（在移出的同一个事务里调用，app.py 登记）：删掉他在这个空间的个人插件、插件开关和插件数据
        （键值、按人的表、他个人插件那一份的共享表）。已经转成空间插件的那份归空间，不受影响；他在空间插件的共享表里
        建的记录留着（创建人显示为已离开的成员）。"""
        own = select(PluginInstallation.id).where(PluginInstallation.workspace_id == workspace_id,
                                                  PluginInstallation.owner_user_id == user_id)
        await _drop_records(session, workspace_id, or_(
            and_(PluginRecord.installation_id.is_(None), PluginRecord.owner_user_id == user_id),
            PluginRecord.installation_id.in_(own)))
        for table, owner in ((PluginDatum, PluginDatum.user_id), (PluginSwitch, PluginSwitch.user_id),
                             (PluginInstallation, PluginInstallation.owner_user_id)):
            await session.execute(delete(table).where(table.workspace_id == workspace_id, owner == user_id))

    # ---- 成员 ----

    async def _visible(self, workspace_id: str, user_id: str) -> tuple[list[PluginInstallation], PluginSettings]:
        """这个人看得到的上传插件：给了他的空间插件（没关的）和他自己装的；同名时只留空间的。"""
        rows = await self._rows(workspace_id, "", user_id)
        if not rows:
            return [], PluginSettings()
        shared = [row for row in rows if not row.owner_user_id and row.mode != MODE_OFF
                  and self._granted(user_id, workspace_id, row)]
        taken = {row.plugin for row in rows if not row.owner_user_id}
        own = [row for row in rows if row.owner_user_id == user_id and row.plugin not in taken]
        return [*shared, *own], await self.settings(workspace_id)

    async def mine(self, actor: str, workspace_id: str) -> tuple[Mine, ...]:
        self._require_member(actor, workspace_id)
        rows, settings = await self._visible(workspace_id, actor)
        switches = await self._switches(workspace_id, actor) if rows else {}
        return tuple(self._mine(row, switches, settings) for row in rows)

    @staticmethod
    def _mine(row: PluginInstallation, switches: dict[str, bool], settings: PluginSettings) -> Mine:
        locked = not row.owner_user_id and row.mode == MODE_ON
        return Mine(id=row.id, name=row.plugin, version=row.version, description=row.description,
                    scope=SCOPE_PERSONAL if row.owner_user_id else SCOPE_WORKSPACE, targets=tuple(row.targets),
                    capabilities=tuple(row.capabilities), status=row.status, reason=row.status_reason,
                    enabled=locked or switches.get(row.plugin, False), locked=locked,
                    blocked=bool(row.owner_user_id) and (row.plugin in settings.blocked or not settings.allow_personal),
                    submitted=row.submitted_at is not None, rejection=row.reject_reason or "", title=row.title,
                    components=tuple(row.components or ()), tools=tuple(row.tool_names), ui=tuple(row.ui or ()),
                    official_client=row.official_client, update=_update_of(row))

    async def detail(self, actor: str, workspace_id: str, plugin_id: str, *, as_admin: bool) -> str:
        """说明文档（上传时从包里读的 Markdown）。管理员（插件管理页）看空间里的任何一个；成员看「我的插件」里有的。"""
        if as_admin:
            self._require_admin(actor, workspace_id)
            return (await self._row(workspace_id, plugin_id)).detail
        self._require_member(actor, workspace_id)
        rows, _ = await self._visible(workspace_id, actor)
        row = next((item for item in rows if item.id == plugin_id), None)
        if row is None:
            raise NotFound()
        return row.detail

    async def switch(self, actor: str, workspace_id: str, plugin_id: str, enabled: bool) -> Mine:
        self._require_member(actor, workspace_id)
        rows, settings = await self._visible(workspace_id, actor)
        row = next((item for item in rows if item.id == plugin_id), None)
        if row is None:
            raise NotFound()
        if not row.owner_user_id and row.mode == MODE_ON:
            raise Invalid("这个插件由管理员设为默认启用，不能自己关")
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                await session.execute(
                    insert(PluginSwitch).values(workspace_id=workspace_id, user_id=actor, plugin=row.plugin,
                                                enabled=enabled)
                    .on_conflict_do_update(index_elements=["workspace_id", "user_id", "plugin"],
                                           set_={"enabled": enabled, "updated_at": func.now()}))
        return self._mine(row, {row.plugin: enabled}, settings)

    # ---- 提交给管理员：个人插件 → 空间插件 ----

    async def submit(self, actor: str, workspace_id: str, plugin_id: str) -> Mine:
        """本人把自己装的插件提交给空间管理员。管理员在「成员安装的」里看到，决定转成空间插件还是退回。
        被退回过的改好了再提交，上次退回的原因清掉。"""
        self._require_member(actor, workspace_id)
        row = await self._row(workspace_id, plugin_id)
        if row.owner_user_id != actor:
            raise NotFound()
        await self._write(workspace_id, plugin_id, {"submitted_at": func.now(), **_NOT_REJECTED})
        fresh = await self._row(workspace_id, plugin_id)
        return self._mine(fresh, await self._switches(workspace_id, actor), await self.settings(workspace_id))

    async def withdraw(self, actor: str, workspace_id: str, plugin_id: str) -> Mine:
        """本人撤回还在等管理员处理的提交。"""
        self._require_member(actor, workspace_id)
        row = await self._close_submission(workspace_id, plugin_id, {}, owner=actor)
        return self._mine(row, await self._switches(workspace_id, actor), await self.settings(workspace_id))

    async def reject(self, actor: str, workspace_id: str, plugin_id: str, reason: str) -> Installed:
        """管理员退回成员提交的个人插件，要写原因（本人在插件页看得到）。插件仍留给他自己用，改好了可以再提交。"""
        self._require_admin(actor, workspace_id)
        reason = (reason or "").strip()
        if not reason or len(reason) > MAX_REJECT_REASON:
            raise Invalid(f"请写退回的原因，最多 {MAX_REJECT_REASON} 个字")
        row = await self._close_submission(workspace_id, plugin_id,
                                           {"rejected_at": func.now(), "reject_reason": reason})
        return _view(row, blocked=frozenset((await self.settings(workspace_id)).blocked))

    async def _close_submission(self, workspace_id: str, plugin_id: str, changes: dict[str, Any], *,
                                owner: str | None = None) -> PluginInstallation:
        """收掉一份还在等的提交（本人撤回、管理员退回）。锁住这一行再看它还在不在等：本人撤回和管理员退回同时点时，
        后到的那个说「没有在等的提交」，不会把撤回记成退回或反过来。owner 给了就只认他自己装的，别人的当作不存在。"""
        with in_workspace(workspace_id):
            async with self._sessions.begin() as session:
                row = await session.scalar(select(PluginInstallation).where(
                    PluginInstallation.workspace_id == workspace_id, PluginInstallation.id == plugin_id,
                    PluginInstallation.source.in_(UPLOADED)).with_for_update())
                if row is None or (owner is not None and row.owner_user_id != owner):
                    raise NotFound()
                if not row.owner_user_id:
                    raise Invalid("只有成员提交的个人插件能退回")
                if row.submitted_at is None:
                    raise Invalid("这个插件没有在等管理员处理的提交")
                for key, value in {"submitted_at": None, **changes}.items():
                    setattr(row, key, value)
        return await self._row(workspace_id, plugin_id)

    async def adopt(self, actor: str, workspace_id: str, plugin_id: str) -> Installed:
        """管理员把成员的个人插件转成空间插件（同一份压缩包；管理员自己在桌面端造的也一样，不用先提交）：新转的默认启用
        （提交上来、管理员转过来就是给大家用的，不用再定一次档）、给全体成员、能放的地方都适用（placement.py），试装通过就生效，管理员可以再改。
        空间里已经有同名的就是升级：换成这份包，档位、给谁用不动；开了试装时新包
        先单独试装，通过了才换上，原来那一版照常（同重新上传）。原来那份个人插件留着，但同名时空间的优先，它不再单独生效。"""
        self._require_admin(actor, workspace_id)
        row = await self._row(workspace_id, plugin_id)
        if not row.owner_user_id or not row.archive_digest:
            raise Invalid("只能把成员安装的个人插件转成空间插件")
        existing = next((item for item in await self._rows(workspace_id, "") if item.plugin == row.plugin), None)
        # 按包重新检查一遍：空间插件的规矩比个人插件严（补丁只许插入本插件的行），界面清单也从包里读，跟着过去
        data = await self._blobs.get(row.archive_digest, max_bytes=MAX_ARCHIVE_BYTES)
        try:
            inspected = await asyncio.to_thread(inspect_archive, data)
        except ArchiveInvalid as error:
            raise Invalid(str(error)) from error
        _require_inserts_only(inspected)
        await self._require_unique_tools(workspace_id, "", inspected)
        trialed = row if row.trialed_digest and row.trialed_digest == row.archive_digest else None
        had = list(existing.targets) if existing is not None else []
        targets = _placed(_placement(inspected), had or TARGETS, had)
        adopted = await self._save(actor, workspace_id, "", inspected, targets, checked=trialed, mode=MODE_ON)
        await self._write(workspace_id, plugin_id, {"submitted_at": None, **_NOT_REJECTED})
        return adopted

    # ---- 给宿主 ----

    async def effective(self, workspace_id: str, user_id: str, target: str) -> tuple[EffectiveUpload, ...]:
        """这个人此刻在 target（cloud 云端对话、device 本机对话）上生效的上传插件，按包名排序。
        空间里一个上传的插件都没有时只查一次库。"""
        return tuple(EffectiveUpload(id=row.id, name=row.plugin, version=row.version, digest=row.archive_digest or "",
                                     size=row.archive_bytes)
                     for row in await self.effective_rows(workspace_id, user_id, target))

    async def effective_rows(self, workspace_id: str, user_id: str, target: str) -> tuple[PluginInstallation, ...]:
        """同 effective，给要看登记表其余字段（界面清单等，plugins/ui_service.py）的调用方，按包名排序。"""
        rows, settings = await self._visible(workspace_id, user_id)
        rows = [row for row in rows if row.status == STATUS_READY and target in row.targets and row.archive_digest]
        if not rows:
            return ()
        switches = await self._switches(workspace_id, user_id)
        chosen = []
        for row in rows:
            if row.owner_user_id:
                allowed = (settings.allow_personal and row.plugin not in settings.blocked
                           and (target != TARGET_DEVICE or settings.allow_personal_device))
                on = allowed and switches.get(row.plugin, False)
            else:
                on = row.mode == MODE_ON or switches.get(row.plugin, False)
            if on:
                chosen.append(row)
        return tuple(sorted(chosen, key=lambda item: item.plugin))

    async def cloud_rows(self, workspace_id: str, user_id: str) -> tuple[PluginInstallation, ...]:
        """这个人的云端对话里实际装着的上传插件：进共享宿主的空间插件（试装通过的那份包）。插件界面按它列、按它核对。"""
        rows = await self.effective_rows(workspace_id, user_id, TARGET_CLOUD)
        return tuple(row for row in rows if _shared(row))

    async def shared_for(self, workspace_id: str, user_id: str) -> tuple[EffectiveUpload, ...]:
        """这个人的云端对话要在共享宿主里装的上传插件（方案 tech-design-shared-host-plugins §3.1）：对他生效、适用于云端的
        空间插件，而且试装通过的就是现在这份包。个人插件不进共享宿主（网页端没有个人插件，本机的在桌面端）。"""
        return tuple(EffectiveUpload(id=row.id, name=row.plugin, version=row.version, digest=row.archive_digest or "",
                                     size=row.archive_bytes)
                     for row in await self.effective_rows(workspace_id, user_id, TARGET_CLOUD) if _shared(row))

    async def effective_for(self, actor: str, workspace_id: str, target: str) -> tuple[EffectiveUpload, ...]:
        """接口用：先核对是成员。"""
        self._require_member(actor, workspace_id)
        return await self.effective(workspace_id, actor, target)

    async def blob(self, digest: str) -> bytes:
        """按摘要取压缩包（共享宿主按合同里的摘要来取、试装时取；调用方已经算过该给哪份）。"""
        return await self._blobs.get(digest, max_bytes=MAX_ARCHIVE_BYTES)

    async def own_archive(self, actor: str, workspace_id: str, plugin_id: str) -> tuple[Installed, bytes]:
        """本人装的个人插件的压缩包（创造模式改已有插件用）：关着的也能取；空间插件、别人的当作没有。"""
        self._require_member(actor, workspace_id)
        row = await self._row(workspace_id, plugin_id)
        if row.owner_user_id != actor or not row.archive_digest:
            raise NotFound()
        return _view(row), await self._blobs.get(row.archive_digest, max_bytes=MAX_ARCHIVE_BYTES)

    async def archive(self, actor: str, workspace_id: str, plugin_id: str) -> tuple[Installed, str, bytes]:
        """下载压缩包：管理员，或这个插件对他生效（任一种对话）的人。桌面端同步用。返回（插件, 摘要, 内容）。"""
        self._require_member(actor, workspace_id)
        row = await self._row(workspace_id, plugin_id)
        allowed = self._admin(actor, workspace_id)
        for target in TARGETS:
            allowed = allowed or any(item.id == plugin_id for item in await self.effective(workspace_id, actor, target))
        if not allowed or not row.archive_digest:
            raise NotFound()
        return _view(row), row.archive_digest, await self._blobs.get(row.archive_digest, max_bytes=MAX_ARCHIVE_BYTES)
