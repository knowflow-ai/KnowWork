"""独立 API 接收重试、并发、宿主超时及已有客户端兼容。"""

import asyncio

import httpx
import pytest
from sqlalchemy import select

from knowwork_server.conversations.models import ConversationRequest

from .fakes import FakeKernel
from .test_conversation_api import ANSWER, AUTH, CONV, api

pytestmark = pytest.mark.anyio


async def test_concurrent_and_retried_messages(sessionmaker, conversation_id, monkeypatch):
    kernel = FakeKernel()
    left, a = api(kernel, sessionmaker)
    right, b = api(kernel, sessionmaker)
    start, finish = asyncio.Event(), asyncio.Event()
    original = kernel.send

    async def blocked(cid, turn):
        start.set()
        await finish.wait()
        return await original(cid, turn)

    monkeypatch.setattr(kernel, "send", blocked)
    path = f"{CONV}/{conversation_id}/messages"
    headers = {**AUTH, "Idempotency-Key": "origin.1"}
    body = {"text": "同一次请求"}
    try:
        async with left, right:
            task = asyncio.create_task(left.post(path, headers=headers, json=body))
            await asyncio.wait_for(start.wait(), 3)
            busy = await right.post(path, headers=headers, json=body)
            assert busy.status_code == 409 and "正在处理" in busy.text
            finish.set()
            first = await task
            repeated = await right.post(path, headers=headers, json={**body, "mode": "followup"})
            assert first.status_code == repeated.status_code == 202
            assert repeated.json() == first.json() == {"messageId": "m1"}
            changed = await left.post(path, headers=headers, json={"text": "不同内容"})
            assert changed.status_code == 409 and "其他操作" in changed.text
            collision = await right.post(f"{CONV}/{conversation_id}/cancel", headers=headers)
            assert collision.status_code == 409 and not kernel.cancelled
            assert len(kernel.sent) == 1
            for _ in range(2):
                assert (await right.post(path, headers=AUTH, json=body)).status_code == 202
            assert len(kernel.sent) == 3
            async with sessionmaker() as db:
                row = await db.scalar(
                    select(ConversationRequest).where(ConversationRequest.conversation_id == conversation_id)
                )
                assert row.response == {"messageId": "m1"} and body["text"] not in str(vars(row))
    finally:
        finish.set()
        await a.close()
        await b.close()


async def test_unknown_result_does_not_dispatch_again(sessionmaker, conversation_id):
    kernel = FakeKernel()
    kernel.send_effects.append(httpx.ReadTimeout("lost reply"))
    client, pump = api(kernel, sessionmaker)
    headers = {**AUTH, "Idempotency-Key": "lost"}
    path = f"{CONV}/{conversation_id}/messages"
    async with client:
        failed = await client.post(path, headers=headers, json={"text": "请求"})
        assert failed.status_code in (502, 503, 504)
    await pump.close()
    client, pump = api(kernel, sessionmaker)
    async with client:
        retried = await client.post(path, headers=headers, json={"text": "请求"})
        assert retried.status_code == 409 and "结果尚未确认" in retried.text
        assert not kernel.sent
    await pump.close()


async def test_retry_cancel_decide_answer(sessionmaker, conversation_id, monkeypatch):
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker)
    decisions = []

    async def decide(cid, approval_id, allow):
        decisions.append((cid, approval_id, allow))

    monkeypatch.setattr(kernel, "decide_approval", decide)
    async with client:
        for key, (path, body) in enumerate(
            [("cancel", None), ("approvals/a1", {"allow": True}), ("questions/call_1", ANSWER)]
        ):
            headers = {**AUTH, "Idempotency-Key": str(key)}
            for _ in range(2):
                result = await client.post(f"{CONV}/{conversation_id}/{path}", json=body, headers=headers)
                assert result.status_code == 200, result.text
    assert len(decisions) == len(kernel.answered) == len(kernel.cancelled) == 1
    await pump.close()


async def test_retries_of_queued_actions(sessionmaker, conversation_id):
    kernel = FakeKernel()
    client, pump = api(kernel, sessionmaker)
    base = f"{CONV}/{conversation_id}/queue"
    async with client:
        for _ in range(2):
            for method, path, body in [
                ("PATCH", "m1", {"text": "修订"}),
                ("DELETE", "m1", None),
                ("POST", "m2/steer", None),
                ("POST", "resume", None),
            ]:
                headers = {**AUTH, "Idempotency-Key": f"{method}.{path.replace('/', '.')}"}
                result = await client.request(method, f"{base}/{path}", json=body, headers=headers)
                assert result.status_code == 200, result.text
        conflict = await client.post(f"{base}/m3/steer", headers={**AUTH, "Idempotency-Key": "POST.m2.steer"})
        assert conflict.status_code == 409
    assert len(kernel.queue_steps) == 4
    await pump.close()
