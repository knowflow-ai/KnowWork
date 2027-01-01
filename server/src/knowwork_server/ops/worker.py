"""worker 进程：跑所有后台任务（通用任务框架 jobs）。

以前这里是空壳，附件解析的消费者从没被启动过，需要 MinerU 解析的附件一直排着。现在：
- 附件解析（attachment.parse）注册进任务执行器；按授权启用的扩展经 setup_worker 注册自己的任务类型；
- 一条连接 LISTEN 任务通知，新任务入队立即领取；没有通知时按 KNOWWORK_JOB_IDLE_SECONDS 轮询兜底；
- 解析结果要放进会话的沙箱容器，所以 worker 和 api 一样要连 Docker（compose 的沙箱叠加文件给两者都挂了）；
- SIGTERM 后不再领取，手上的任务在宽限期内退回排队（KNOWWORK_JOB_GRACE_SECONDS）；
- 每 15 秒写一次心跳（jobs/heartbeat.py），系统设置里的运行面板读它。
用法：`python -m knowwork_server.ops.worker`
"""

import asyncio
import contextlib
import logging
import signal
import sys
from dataclasses import dataclass

import httpx
from redis.asyncio import Redis
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker

from ..access.models import Workspace
from ..access.service import AccessService
from ..attachments import Attachments, build_attachments
from ..config import Settings, get_settings
from ..conversations.background import BackgroundTurns, background_signer
from ..conversations.transcripts import Transcripts
from ..db.base import make_engine, make_held_engine, make_sessionmaker, make_workspace_sessionmaker
from ..docparse import DocumentParsers
from ..extensions import Extensions, WorkerContext, installed_extensions
from ..extensions.expiry import EXIT_LICENSE_ENDED, stop_when_license_ends
from ..hosts.assembly import build_launcher, trial_enabled
from ..hosts.trial import PluginTrial
from ..identity.directory_accounts import DirectoryAccounts
from ..identity.lookup import identity_lookup
from ..jobs import JobRunner, listen
from ..jobs.gate import build_gate
from ..jobs.heartbeat import Heartbeat
from ..jobs.settings import JobSettings
from ..kernel.tokens import derive_key
from ..knowledge.answer_check import AnswerChecker
from ..models import ModelClient, catalog_for_worker
from ..plugins.npm_fetch import NpmFetcher
from ..plugins.npm_job import NpmJob
from ..plugins.trial_job import TrialJob
from ..plugins.uploads import UploadService
from ..sandbox import SandboxModule, SandboxSettings, build_sandbox
from ..sandbox.egress import EGRESS_TOKEN_PURPOSE
from ..sandbox.unavailable import UnavailableSandbox
from ..storage import namespaced_stores, plugin_store, session_stores
from . import logredact
from .eventloop import loop_factory

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Worker:
    engine: AsyncEngine
    sessionmaker: async_sessionmaker  # 不声明空间的工厂：读工作空间表、心跳这类全局表
    runner: JobRunner
    attachments: Attachments
    sandbox: SandboxModule | None
    settings: JobSettings
    extensions: Extensions
    http: httpx.AsyncClient  # 内部模型客户端用
    heartbeat: Heartbeat
    redis: Redis | None = None  # 闸门用的 Redis 客户端，关停时关掉
    held_engine: AsyncEngine | None = None  # 任务通知的 LISTEN 一直占着一条连接，不占 engine 的连接池（见 db/base.py）

    async def workspaces(self) -> list[str]:
        """每轮都从工作空间表读：新建的空间不用重启 worker 就有人领它的任务；关闭了的空间不再执行。"""
        async with self.sessionmaker() as session:
            return list((await session.scalars(select(Workspace.id).where(Workspace.deleted_at.is_(None))
                                               .order_by(Workspace.id))).all())

    async def serve(self, stop: asyncio.Event) -> None:
        listener = asyncio.create_task(listen(self.held_engine or self.engine, self.runner.on_notify, stop))
        # 心跳在手上的任务退完（宽限期）之后才停：停机过程中面板上照样看得到这个 worker 在跑什么
        drained = asyncio.Event()
        beating = asyncio.create_task(self.heartbeat.run(drained))
        try:
            await self.runner.run_forever(self.workspaces, stop,
                                          idle_seconds=self.settings.job_idle_seconds,
                                          grace_seconds=self.settings.job_grace_seconds)
        finally:
            stop.set()
            drained.set()
            await asyncio.gather(listener, beating, return_exceptions=True)

    async def aclose(self) -> None:
        for extension in self.extensions.active:
            try:
                await extension.aclose()
            except Exception:  # 一个扩展关不干净不影响别的资源释放
                log.exception("closing extension %s failed", extension.name)
        await self.attachments.aclose()
        await self.http.aclose()
        if self.redis is not None:
            await self.redis.aclose()
        if self.sandbox is not None:
            await self.sandbox.aclose()
        if self.held_engine is not None:
            await self.held_engine.dispose()
        await self.engine.dispose()


def build_worker(settings: Settings, jobs: JobSettings | None = None, *,
                 extensions: Extensions | None = None) -> Worker:
    jobs = jobs or JobSettings()
    engine = make_engine(settings.database_url, pool_size=settings.db_pool_size, max_overflow=settings.db_max_overflow)
    scoped = make_workspace_sessionmaker(engine)  # 每条任务以它所在的空间读写（见 jobs.runner）
    plain = make_sessionmaker(engine)
    # 沙箱后端可能由扩展提供（sandbox/providers.py）：装配沙箱之前就要知道装了哪些扩展
    extensions = extensions or installed_extensions()
    # 出网口令的签名密钥与 api 同一把（会话容器两边都建，口令要互认）
    sandbox = build_sandbox(SandboxSettings(), providers=extensions.sandbox_backends,
                            egress_key=derive_key(settings.master_key.get_secret_value(), EGRESS_TOKEN_PURPOSE))
    stores = session_stores(settings)
    session_sandbox = sandbox.sandbox if sandbox else UnavailableSandbox()
    gate, redis = build_gate(jobs.redis_url)
    # 文档解析服务的配置在管理后台里改，worker 每次解析前取（几秒缓存），不用重启
    parsers = DocumentParsers(plain, settings.master_key.get_secret_value())
    attachments = build_attachments(scoped, stores, session_sandbox, parsers=parsers, gate=gate)
    if sandbox is not None:
        sandbox.on_created(attachments.service.restage)  # 这边新建了会话容器，也把已就绪的附件放进去
    runner = JobRunner(scoped, pools=jobs.pools)
    attachments.parse_job.register(runner)
    attachments.expire_job.register(runner)
    http = httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=120.0))
    models = ModelClient(catalog_for_worker(plain, settings.master_key.get_secret_value()), http)
    # 回合结束后判断知识库答上了没有，每个空间一小时一批（入队在 api 进程的 knowledge.search_log）
    checker = AnswerChecker(scoped, models)
    checker.register(runner)
    attachments.digest_job(models).register(runner)  # 长附件的导读：要调模型，模型客户端建好以后再接
    trial = trial_enabled(settings.plugin_trial, sandbox_enabled=sandbox is not None)
    if trial:
        # 开了试装：空间插件在这里试装（起一次性的宿主），api 进程上传时排任务
        launcher = build_launcher(settings, docker_engine=sandbox.docker_engine if sandbox else None, sandbox=sandbox)
        TrialJob(scoped, plugin_store(settings), PluginTrial(launcher)).register(runner)
    if sandbox is not None:
        # 从 npm 添加插件：在一次性的会话沙箱里取包、补齐依赖，取好了当一次上传处理
        uploads = UploadService(scoped, AccessService(plain, mirror=False), plugin_store(settings),
                                cloud=trial, npm=True)
        NpmJob(scoped, uploads, NpmFetcher(sandbox.sandbox, settings.plugin_npm_registry)).register(runner)
    context = WorkerContext(settings=settings, engine=engine, sessionmaker=scoped, runner=runner, stores=stores,
                            sandbox=session_sandbox, models=models, gate=gate, mineru=attachments.mineru,
                            parser_kinds=parsers.kinds,
                            stores_for=lambda namespace: namespaced_stores(settings, namespace),
                            access=AccessService(plain, mirror=False), accounts=DirectoryAccounts(plain),
                            identities=identity_lookup(plain),
                            turns=BackgroundTurns(settings.internal_url,
                                                  background_signer(settings.master_key.get_secret_value()), http),
                            transcripts=Transcripts(plain), on_answers_judged=checker.on_judged)
    extensions = _setup_extensions(extensions, context)
    heartbeat = Heartbeat(plain, runner, gate, version=settings.version)  # 心跳表不分空间
    return Worker(engine=engine, sessionmaker=plain, runner=runner, attachments=attachments, sandbox=sandbox, settings=jobs,
                  extensions=extensions, http=http, heartbeat=heartbeat, redis=redis,
                  held_engine=make_held_engine(settings.database_url))


def _setup_extensions(extensions: Extensions, context: WorkerContext) -> Extensions:
    """逐个注册启用的扩展的任务；某个扩展报错只去掉它，附件解析与别的扩展照常。"""
    for extension in extensions.active:
        try:
            extension.setup_worker(context)
        except Exception:
            log.exception("setting up extension %s in worker failed", extension.name)
            extensions = extensions.without(extension, "扩展装配失败，详情见 worker 日志")
    return extensions


async def run(stop: asyncio.Event | None = None) -> bool:
    """跑到 stop 置位为止；返回 True 表示是授权运行中到期、没续上停的（见 extensions/expiry.py）。"""
    settings = get_settings()  # 配置不完整立即失败，不带病运行
    stop = stop or asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError, RuntimeError):
            loop.add_signal_handler(sig, stop.set)
    worker = build_worker(settings)
    log.info("worker started")
    # 到期续不上时置 stop：手上的任务照常在宽限期内退回排队，重启后不再执行扩展的任务
    watcher = asyncio.create_task(stop_when_license_ends(worker.extensions, stop))
    try:
        await worker.serve(stop)
    finally:
        if not watcher.done():
            watcher.cancel()
        await worker.aclose()
    log.info("worker stopped")
    return watcher.done() and not watcher.cancelled() and watcher.exception() is None and watcher.result()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    logredact.install()
    if asyncio.run(run(), loop_factory=loop_factory()):
        sys.exit(EXIT_LICENSE_ENDED)


if __name__ == "__main__":
    main()
