"""从 npm 添加插件（空间的管理员加，个人的本人加；通用任务框架上的 plugin.npm）：取包、补齐依赖，再走和手工上传一样的检查、登记、试装。

填包名和版本后，登记表先占一行「检查中」（还没有压缩包，不会对任何人生效），同一事务排这条任务；原来那一版能用的，
占在 pending 里，原来的照常生效。取好以后交给 UploadService.fetched 当一次上传处理。

执行时登记表已经不在等这一版（删了、又填了别的版本、手工传了一份）就作废。取不了的写明原因；连不上软件源、沙箱起不来按服务
问题重试，用完了也写明。
"""

from typing import Protocol

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..access.rls import set_workspace
from ..db.base import in_workspace
from ..jobs import Claim, Done, JobContext, JobError, JobFailure, JobKind, JobRunner
from .models import STATUS_CHECKING, STATUS_FAILED, PluginInstallation
from .npm_fetch import Refused, Unavailable
from .service import Invalid

KIND = JobKind("plugin.npm", pool="core", max_tries=3, timeout_seconds=600.0, label="从 npm 添加插件")


class Fetcher(Protocol):
    async def fetch(self, workspace_id: str, name: str, version: str) -> bytes: ...


class Uploads(Protocol):
    async def fetched(self, actor: str, workspace_id: str, plugin_id: str, version: str, data: bytes,
                      targets: list[str]) -> None: ...


def awaiting(row: PluginInstallation | None, version: str) -> bool:
    """登记表这一行还在等 npm 上的这一版：检查中、版本对得上、还没有压缩包。"""
    if row is None:
        return False
    if row.pending:
        return (row.pending.get("status") == STATUS_CHECKING and row.pending.get("version") == version
                and not row.pending.get("archive_digest"))
    return row.status == STATUS_CHECKING and row.version == version and not row.archive_digest


async def _refuse(session: AsyncSession, workspace_id: str, plugin_id: str, version: str, reason: str) -> None:
    await set_workspace(session, workspace_id)
    row = await session.get(PluginInstallation, plugin_id, with_for_update=True)
    if row is None or row.workspace_id != workspace_id or not awaiting(row, version):
        return
    if row.pending:
        row.pending = {**row.pending, "status": STATUS_FAILED, "status_reason": reason[:480]}
    else:
        row.status, row.status_reason = STATUS_FAILED, reason[:480]


class NpmJob:
    def __init__(self, sessionmaker: async_sessionmaker, uploads: Uploads, fetcher: Fetcher) -> None:
        self._sessions = sessionmaker
        self._uploads = uploads
        self._fetcher = fetcher

    def register(self, runner: JobRunner) -> None:
        runner.register(KIND, self.handle, self.give_up)

    async def handle(self, ctx: JobContext) -> Done | None:
        name, version = str(ctx.payload.get("name") or ""), str(ctx.payload.get("version") or "")
        workspace_id, plugin_id = ctx.workspace_id, ctx.subject_id
        with in_workspace(workspace_id):
            async with self._sessions() as session:
                row = await session.get(PluginInstallation, plugin_id)
        if not awaiting(row, version):
            return None
        try:
            async with ctx.stage("fetch"):
                data = await self._fetcher.fetch(workspace_id, name, version)
            await self._uploads.fetched(str(ctx.payload.get("actor") or ""), workspace_id, plugin_id, version, data,
                                        [str(item) for item in ctx.payload.get("targets") or ()])
        except (Refused, Invalid) as error:
            reason = str(error)

            async def apply(session: AsyncSession) -> None:
                await _refuse(session, workspace_id, plugin_id, version, reason)

            return Done(apply=apply, note="plugin_rejected")
        except Unavailable as error:
            raise JobError("npm_unavailable", str(error)) from error
        return None

    async def give_up(self, session: AsyncSession, claim: Claim, failure: JobFailure) -> None:
        await _refuse(session, claim.workspace_id, claim.subject_id, str(claim.payload.get("version") or ""),
                      f"{failure.message}。可以重新添加再试；这个部署不能上外网的，请上传打好依赖的安装包")
