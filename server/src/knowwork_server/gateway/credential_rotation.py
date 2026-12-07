"""模型网关短期令牌的轮换。

- 启动时试一次、最多等 INITIAL_TIMEOUT 秒；没成也照常启动，在后台按短退避接着试（宿主有了令牌才调得了模型，没下发前
  对话报运行时暂时不可用）。以前是不成功就不启动，K8s 上会和宿主互相等死：共享宿主的官方存储（定时任务表）存在业务服务，
  宿主要等业务服务的内部端口能用才就绪，业务服务又要等宿主收下令牌才启动。后来改成试 4 次再启动，
  12-05 停机演练里每次等 30 秒连接超时、加退避拖了约 3 分钟，宿主也跟着干等，所以只试一次、超时短；
- 下发成功之后（启动时一次成，或失败后又成了，多半是宿主刚就绪、刚重启）调 on_recovered 登记的事，例如把可选模型推给宿主；
- 之后按 TTL 的三分之一定期轮换；失败按 5 → 10 → 30 秒短退避重试，旧令牌在有效期内仍可用；
- 宿主重启后宿主侧凭据可能已丢，调用 rotate_now() 立即补发（事件泵发现 epoch 变化、发送走恢复时）；
- 间隔按墙上时钟算，循环只是每隔一小段（TICK_SECONDS）看一眼到没到期。asyncio 的计时用单调时钟，
  macOS 睡眠时它不走，而令牌的有效期是墙上时间：合盖半小时醒来，令牌早过期了，按单调时钟却还要再等几分钟
  才轮换，这期间每一轮都因模型网关 401 失败（2026-10-20 实测）。每轮开始前另调 ensure_fresh() 兜底。
"""

import asyncio
import contextlib
import logging
import time
from collections.abc import Awaitable, Callable

log = logging.getLogger(__name__)

RETRY_DELAYS = (5.0, 10.0, 30.0)
INITIAL_ATTEMPTS = 1
INITIAL_TIMEOUT = 5.0
TICK_SECONDS = 15.0


class CredentialRotator:
    def __init__(self, push: Callable[[str], Awaitable[None]], issue: Callable[[], str], *, interval: float,
                 retry_delays: tuple[float, ...] = RETRY_DELAYS, initial_attempts: int = INITIAL_ATTEMPTS,
                 initial_timeout: float = INITIAL_TIMEOUT, clock: Callable[[], float] = time.time) -> None:
        self._push = push
        self._issue = issue
        self._interval = interval
        self._tick = min(TICK_SECONDS, interval / 4)
        self._retry_delays = retry_delays
        self._initial_attempts = initial_attempts
        self._initial_timeout = initial_timeout
        self._recovered: Callable[[], Awaitable[None]] | None = None
        self._clock = clock
        self._rotated_at: float | None = None  # 墙上时钟：上次下发成功的时间
        self._lock = asyncio.Lock()
        self._task: asyncio.Task | None = None

    def on_recovered(self, callback: Callable[[], Awaitable[None]]) -> None:
        """登记下发成功之后要做的事（失败只记日志）。"""
        self._recovered = callback

    async def start(self) -> None:
        failures = 0
        for attempt in range(self._initial_attempts):
            try:
                await asyncio.wait_for(self._rotate(), self._initial_timeout)
                failures = 0
                break
            except Exception:
                failures += 1
                if attempt == self._initial_attempts - 1:
                    log.warning("initial model token rotation failed %d times; starting anyway and retrying in the "
                                "background (the host is not ready yet)", failures, exc_info=True)
                    break
                delay = self._delay(attempt)
                log.warning("initial model token rotation failed, retry in %.1fs", delay, exc_info=True)
                await asyncio.sleep(delay)
        if failures == 0:
            await self._after_success()
        self._task = asyncio.create_task(self._forever(failures), name="model-token-rotation")

    async def _after_success(self) -> None:
        if self._recovered is None:
            return
        try:
            await self._recovered()
        except Exception:
            log.exception("follow-up after a model token rotation failed")

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task

    async def rotate_now(self) -> None:
        """立即补发一次；失败只记日志，由定期轮换继续兜底。"""
        try:
            await self._rotate()
        except Exception:
            log.exception("immediate model token rotation failed")

    async def ensure_fresh(self) -> None:
        """每轮开始前调用：距上次下发已满一个间隔（例如电脑刚从睡眠醒来）就立即补发。失败只记日志。"""
        try:
            await self._rotate(only_if_due=True)
        except Exception:
            log.exception("model token refresh before turn failed")

    def _due(self) -> bool:
        return self._rotated_at is None or self._clock() - self._rotated_at >= self._interval

    async def _rotate(self, *, only_if_due: bool = False) -> None:
        async with self._lock:
            if only_if_due and not self._due():
                return  # 排队等锁时别人已经补发过了
            await self._push(self._issue())
            self._rotated_at = self._clock()

    def _delay(self, attempt: int) -> float:
        return self._retry_delays[min(attempt, len(self._retry_delays) - 1)]

    async def _forever(self, failures: int = 0) -> None:
        """failures：启动时没下发成功的次数，非零时按短退避接着试，不等满一个间隔"""
        while True:
            await asyncio.sleep(self._tick if failures == 0 else self._delay(failures - 1))
            if failures == 0 and not self._due():
                continue
            try:
                await self._rotate()
            except Exception:
                failures += 1
                log.exception("model token rotation failed (%d in a row)", failures)
                continue
            if failures:
                failures = 0
                await self._after_success()
