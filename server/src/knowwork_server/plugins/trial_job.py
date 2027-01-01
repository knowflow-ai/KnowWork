"""试装上传的空间插件（通用任务框架上的 plugin.trial）。

开了试装（KNOWWORK_PLUGIN_TRIAL 不是 off）时，上传或升级的空间插件先记成「检查中」，同一事务里排这条任务；worker 起
一次性的宿主真的加载一遍（hosts/trial.py），结果写回登记表：通过的记下新增的工具和试装通过的是哪份包、变成可用，
没通过的变成「没通过」并写明原因。检查中、没通过的都不生效（UploadService.effective 只取可用的），只有试装通过的那份包
进共享宿主（UploadService.shared_for）。

没开试装时服务端不运行包里的代码，不排任务，空间插件直接可用、只在桌面端的本机对话里生效（页面上写明没在服务端试装）。
个人插件只给本机对话用，不试装。

载荷里带着压缩包摘要：执行时登记表那一行已经换了包（又传了一次）或删了，这条任务就作废，结果不写。
载荷带 pending 的是待生效新版本（同名再传、原来那一版能用时，uploads.py 的 _save）：试的是 pending 里那份包，原来那一版
一直照常生效；通过了把 pending 的字段换上、清空，没通过只在 pending 里写明原因。
试装环境本身起不来按服务问题重试；重试用完就记成「没通过」，原因写明是没能试装、可以重新上传再试。
"""

import logging
from typing import Protocol

from sqlalchemy import func, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..access.rls import set_workspace
from ..db.base import in_workspace
from ..hosts.launcher import HostPlugin
from ..hosts.trial import TrialResult, TrialUnavailable
from ..jobs import Claim, Done, JobContext, JobError, JobFailure, JobKind, JobRunner
from .archive import MAX_ARCHIVE_BYTES
from .models import STATUS_CHECKING, STATUS_FAILED, STATUS_READY, TARGET_DEVICE, PluginInstallation

# 待生效新版本记下、换上时照搬的字段：和登记表上同名的列一一对应（试装结果另算）。上传服务放进 pending 时用同一份
STAGED_FIELDS = ("source", "version", "description", "title", "detail", "components", "archive_digest", "archive_bytes",
                 "targets", "capabilities", "declared_tools", "data_tables", "page")

log = logging.getLogger(__name__)

KIND = JobKind("plugin.trial", pool="core", max_tries=3, timeout_seconds=600.0, label="试装上传的插件")


class Trial(Protocol):
    async def run(self, label: str, plugin: HostPlugin, modules: tuple[str, ...], service: str = "") -> TrialResult: ...


class Blobs(Protocol):
    async def get(self, digest: str, *, max_bytes: int) -> bytes: ...


async def _settle(session: AsyncSession, workspace_id: str, plugin_id: str, digest: str, values: dict) -> None:
    """只改还在检查这份包的那一行：中途又传了一次（摘要变了）或删了，不写。"""
    await set_workspace(session, workspace_id)
    await session.execute(update(PluginInstallation).where(
        PluginInstallation.workspace_id == workspace_id, PluginInstallation.id == plugin_id,
        PluginInstallation.archive_digest == digest, PluginInstallation.status == STATUS_CHECKING).values(**values))


async def _settle_pending(session: AsyncSession, workspace_id: str, plugin_id: str, digest: str, ok: bool,
                          reason: str, tools: tuple[str, ...], *, proven: bool = True,
                          page: dict | None = None) -> None:
    """待生效新版本的结果：只认 pending 里还在检查这份包的那一行。通过了把 pending 的字段换上、清空；没通过只在 pending
    里写明原因，原来那一版不动。"""
    await set_workspace(session, workspace_id)
    row = await session.get(PluginInstallation, plugin_id, with_for_update=True)
    pending = row.pending if row is not None and row.workspace_id == workspace_id else None
    if not pending or pending.get("archive_digest") != digest or pending.get("status") != STATUS_CHECKING:
        return
    if ok:
        for key in STAGED_FIELDS:
            # 同包补试装期间管理员可能收窄适用范围，保留其最新设置。
            if key == "targets" and pending.get("previous_targets") not in (None, row.targets):
                continue
            if key in pending:
                setattr(row, key, pending[key])
        row.status, row.status_reason, row.tool_names, row.pending = STATUS_READY, "", list(tools), None
        row.page = page if page is not None else row.page
        row.trialed_digest = digest if proven else None
        row.updated_at = func.now()
    else:
        row.pending = {**pending, "status": STATUS_FAILED, "status_reason": reason[:480]}


class TrialJob:
    def __init__(self, sessionmaker: async_sessionmaker, blobs: Blobs, trial: Trial) -> None:
        self._sessions = sessionmaker
        self._blobs = blobs
        self._trial = trial

    def register(self, runner: JobRunner) -> None:
        runner.register(KIND, self.handle, self.give_up)

    async def handle(self, ctx: JobContext) -> Done | None:
        digest = str(ctx.payload.get("digest") or "")
        staged = bool(ctx.payload.get("pending"))
        with in_workspace(ctx.workspace_id):
            async with self._sessions() as session:
                row = await session.get(PluginInstallation, ctx.subject_id)
        if row is None:
            return None
        # 试哪一份：待生效新版本试 pending 里那份，否则试登记表上这一行
        source = (row.pending or {}) if staged else {
            "archive_digest": row.archive_digest, "status": row.status,
            "declared_tools": row.declared_tools, "components": row.components, "targets": row.targets, "page": row.page}
        if source.get("archive_digest") != digest or source.get("status") != STATUS_CHECKING:
            return None
        declared = tuple(source.get("declared_tools") or ())
        modules = tuple(dict.fromkeys(str(item.get("module") or "") for item in source.get("components") or ()
                                      if isinstance(item, dict) and item.get("module")))
        page = dict(source.get("page") or {})
        service = str((page.get("backend") or {}).get("service") or "")
        blobs = self._blobs

        async def load() -> bytes:
            return await blobs.get(digest, max_bytes=MAX_ARCHIVE_BYTES)

        async with ctx.stage("trial") as stage:
            try:
                result = await self._trial.run(row.id.removeprefix("pi_")[:16], HostPlugin(row.plugin, digest, load),
                                               modules, service)
            except TrialUnavailable as error:
                raise JobError("trial_unavailable", "试装用的宿主起不来，稍后自动重试", detail=str(error)) from error
            stage.record(ok=result.ok, tools=len(result.tools))
        # 只给本机对话用的，在这里等的可能是本机宿主才有的服务（官方网页层）：代码加载成功就算过，但不记成试装通过，
        # 进不了共享宿主（uploads.py 的 _shared 看 trialed_digest）
        proven = result.ok
        if not result.ok and result.waiting and list(source.get("targets") or ()) == [TARGET_DEVICE]:
            result, declared = TrialResult(True, "", result.tools), ()
        # 清单里声明的工具必须真的登记了：工具名重不重复、@ 插件时优先用哪些都按清单算
        missing = [tool for tool in declared if tool not in result.tools]
        if result.ok and missing:
            result = TrialResult(False, f"package.json 的 knowwork.tools 里的 {'、'.join(missing[:5])} 装上后"
                                        "没有登记，核对插件代码里登记的工具名", result.tools)
        values = {"status": STATUS_READY if result.ok else STATUS_FAILED, "status_reason": result.reason,
                  "tool_names": list(result.tools), **({"trialed_digest": digest} if result.ok and proven else {})}
        if result.ok and service:
            page = {**page, "methods": list(result.methods)}
            values = {**values, "page": page}
        workspace_id, plugin_id = ctx.workspace_id, ctx.subject_id

        async def apply(session: AsyncSession) -> None:
            if staged:
                await _settle_pending(session, workspace_id, plugin_id, digest, result.ok, result.reason, result.tools,
                                      proven=proven, page=page)
            else:
                await _settle(session, workspace_id, plugin_id, digest, values)

        return Done(apply=apply, note=None if result.ok else "plugin_rejected")

    async def give_up(self, session: AsyncSession, claim: Claim, failure: JobFailure) -> None:
        reason = f"没能试装（{failure.message}），可以重新上传再试；一直这样请联系系统管理员"
        digest = str(claim.payload.get("digest") or "")
        if claim.payload.get("pending"):
            await _settle_pending(session, claim.workspace_id, claim.subject_id, digest, False, reason, ())
        else:
            await _settle(session, claim.workspace_id, claim.subject_id, digest,
                          {"status": STATUS_FAILED, "status_reason": reason[:480]})
