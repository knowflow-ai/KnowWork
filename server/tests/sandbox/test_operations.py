"""合同操作与工作区文件：执行身份默认 root、附件经 archive 放入、产物清单与读取、exec 超时整组杀与截断、文件读写列目录。"""

import asyncio

import pytest

from knowwork_server.sandbox import pdf_batches, scripts
from knowwork_server.sandbox.containers import SandboxKey
from knowwork_server.sandbox.contract import PdfBatches, SandboxError, SandboxFile, SandboxTooLarge
from knowwork_server.sandbox.execution import WATCHDOG_GRACE_SECONDS
from knowwork_server.workpath import parse

from .fake_docker import Behavior, FakeDocker, tar_members, tar_payload
from .helpers import SID, WS

pytestmark = pytest.mark.anyio


def script_responder(table, users=None):
    """按脚本常量分派：argv 形如 ["sh", "-c", 脚本, "kw", 参数…]。"""
    def respond(argv, user):
        if users is not None:
            users.append(user)
        if len(argv) > 2 and argv[2] in table:
            return table[argv[2]](argv[4:])
        return Behavior()
    return respond


async def _touch(module):
    await module.sandbox.exec(WS, SID, ["true"], timeout_seconds=1, max_output_bytes=10)


async def test_exec_runs_as_root_in_workspace_by_default(make):
    fake = FakeDocker(responder=lambda argv, user: Behavior(stdout="你好\n".encode() * 5, stderr=b"warn", exit_code=2))
    fake, module = make(fake)
    result = await module.sandbox.exec(WS, SID, ["python", "x.py"], timeout_seconds=5, max_output_bytes=1000)
    assert (result.exit_code, result.stdout, result.stderr) == (2, "你好\n" * 5, "warn")
    assert not result.timed_out and not result.truncated
    record = fake.exec_by_argv(["python", "x.py"])
    assert record.user == "root" and record.workdir == "/workspace"
    assert record.cmd[:3] == ["sh", "-c", scripts.EXEC_WRAPPER]
    assert record.cmd[5] == str(5 + WATCHDOG_GRACE_SECONDS)  # 容器内看门狗
    assert scripts.ACTIVITY_MARKER in scripts.EXEC_WRAPPER


async def test_exec_user_can_be_chosen_per_call_or_by_config(make):
    fake, module = make()
    await module.sandbox.exec(WS, SID, ["id"], timeout_seconds=1, max_output_bytes=10, user="1000:1000")
    assert fake.exec_by_argv(["id"]).user == "1000:1000"
    with pytest.raises(SandboxError, match="账号"):
        await module.sandbox.exec(WS, SID, ["id"], timeout_seconds=1, max_output_bytes=10, user=" ")
    fake2, module2 = make(exec_user="1000:1000")
    await module2.sandbox.exec(WS, SID, ["whoami"], timeout_seconds=1, max_output_bytes=10)
    assert fake2.exec_by_argv(["whoami"]).user == "1000:1000"


async def test_put_input_places_file_via_archive(make):
    fake, module = make(max_input_bytes=10)
    result = await module.sandbox.put_input(WS, SID, "报告.pdf", b"12345")
    assert result == SandboxFile(name="报告.pdf", size=5)
    _cid, path, data = fake.archives[-1]
    member = tar_members(data)[0]
    assert path == "/" and member.name == "workspace/input/报告.pdf"
    assert (member.uid, member.gid, oct(member.mode)) == (0, 0, "0o444")
    assert tar_payload(data, member.name) == b"12345"


async def test_put_input_owner_follows_exec_user(make):
    fake, module = make(exec_user="1000")
    await module.sandbox.put_input(WS, SID, "a", b"x")
    member = tar_members(fake.archives[-1][2])[0]
    assert (member.uid, member.gid) == (1000, 1000)


@pytest.mark.parametrize("name", ["", ".", "..", "a/b", "x\n", "a" * 300])
async def test_put_input_rejects_bad_names(make, name):
    _fake, module = make()
    with pytest.raises(SandboxError, match="文件名"):
        await module.sandbox.put_input(WS, SID, name, b"x")


async def test_put_input_rejects_oversize(make):
    _fake, module = make(max_input_bytes=3)
    with pytest.raises(SandboxTooLarge):
        await module.sandbox.put_input(WS, SID, "a", b"1234")


async def test_read_delivered_without_sandbox_does_not_create_one(make):
    fake, module = make()
    with pytest.raises(SandboxError, match="还没有沙箱"):
        await module.sandbox.read_delivered(WS, SID, parse("/workspace/a.txt"), max_bytes=10)
    assert "create" not in fake.calls


async def test_read_delivered_limits_and_errors(make):
    table = {scripts.READ_DELIVERED: lambda args: Behavior(stdout=b"abc") if args[0] == "/workspace/ok"
             else Behavior(exit_code={"/workspace/big": 9, "/workspace/gone": 3}[args[0]])}
    _fake, module = make(FakeDocker(responder=script_responder(table)))
    await _touch(module)
    assert await module.sandbox.read_delivered(WS, SID, parse("/workspace/ok"), max_bytes=10) == b"abc"
    with pytest.raises(SandboxTooLarge):
        await module.sandbox.read_delivered(WS, SID, parse("/workspace/big"), max_bytes=10)
    with pytest.raises(SandboxError, match="不存在"):
        await module.sandbox.read_delivered(WS, SID, parse("/workspace/gone"), max_bytes=10)
    with pytest.raises(SandboxTooLarge):  # 文件在检查后又变大：输出被截断
        await module.sandbox.read_delivered(WS, SID, parse("/workspace/ok"), max_bytes=2)
    with pytest.raises(SandboxTooLarge):
        await module.sandbox.read_delivered(WS, SID, parse("/workspace/ok"), max_bytes=0)
    with pytest.raises(SandboxError):
        await module.sandbox.read_delivered(WS, SID, parse("/etc/passwd"), max_bytes=10)


async def test_exec_truncates_output_per_stream(make):
    _fake, module = make(FakeDocker(responder=lambda argv, user: Behavior(stdout=b"x" * 100, stderr=b"y" * 3)))
    result = await module.sandbox.exec(WS, SID, ["cat"], timeout_seconds=5, max_output_bytes=10)
    assert result.truncated and result.stdout == "x" * 10 and result.stderr == "yyy"


async def test_exec_timeout_kills_process_group(make):
    fake, module = make(FakeDocker(responder=lambda argv, user: Behavior(stdout=b"started", hang=True)))
    result = await module.sandbox.exec(WS, SID, ["sleep", "100"], timeout_seconds=0.3, max_output_bytes=100)
    assert result.timed_out and result.stdout == "started" and result.exit_code == 137
    assert fake.kills == [fake.exec_by_argv(["sleep", "100"]).token]


async def test_exec_stream_that_survives_the_kill_is_closed(make, monkeypatch):
    monkeypatch.setattr("knowwork_server.sandbox.execution.DRAIN_SECONDS", 0.1)
    monkeypatch.setattr("knowwork_server.sandbox.docker_backend.SETTLE_SECONDS", 0.05)
    _fake, module = make(FakeDocker(responder=lambda argv, user: Behavior(hang=True, ignore_kill=True)))
    started = asyncio.get_running_loop().time()
    result = await module.sandbox.exec(WS, SID, ["sleep", "100"], timeout_seconds=0.2, max_output_bytes=100)
    assert result.timed_out and asyncio.get_running_loop().time() - started < 3


async def test_cancelled_exec_still_kills_process_group(make):
    fake, module = make(FakeDocker(responder=lambda argv, user: Behavior(hang=True)))
    task = asyncio.create_task(module.sandbox.exec(WS, SID, ["sleep", "9"], timeout_seconds=60,
                                                   max_output_bytes=10))
    for _ in range(100):
        await asyncio.sleep(0.01)
        if any(record.running for record in fake.execs.values()):
            break
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert len(fake.kills) == 1


async def test_exec_stream_failure_maps_to_unavailable(make):
    fake, module = make()
    await _touch(module)
    fake.connect_error = True
    with pytest.raises(SandboxError, match="暂时不可用"):
        await _touch(module)


@pytest.mark.parametrize("command,timeout,cap", [([], 1, 10), (["a\x00"], 1, 10), (["a"], 0, 10),
                                                 (["a"], 601, 10), (["a"], 1, 0)])
async def test_exec_validates_arguments(make, command, timeout, cap):
    _fake, module = make()
    with pytest.raises(SandboxError):
        await module.sandbox.exec(WS, SID, command, timeout_seconds=timeout, max_output_bytes=cap)


async def test_write_file_prepares_as_exec_user_then_extracts_into_parent(make):
    prepared, users = [], []
    table = {scripts.PREPARE_WRITE: lambda args: prepared.append(args) or Behavior()}
    fake, module = make(FakeDocker(responder=script_responder(table, users)))
    assert await module.sandbox.write_file(WS, SID, parse("out/r.md"), "内容".encode()) == 6
    assert prepared == [["/workspace/out/r.md"]] and users[-1] == "root"
    _cid, path, data = fake.archives[-1]
    member = tar_members(data)[0]
    assert path == "/workspace/out" and member.name == "r.md" and (member.uid, member.mode) == (0, 0o644)
    assert tar_payload(data, "r.md") == "内容".encode()


async def test_write_file_failures(make):
    table = {scripts.PREPARE_WRITE: lambda args: Behavior(exit_code=6)}
    fake, module = make(FakeDocker(responder=script_responder(table)), max_write_bytes=4)
    with pytest.raises(SandboxError, match="权限"):
        await module.sandbox.write_file(WS, SID, parse("a"), b"x")
    assert fake.archives == []
    with pytest.raises(SandboxTooLarge):
        await module.sandbox.write_file(WS, SID, parse("a"), b"12345")
    for bad in ("/workspace/input/a", "/etc/passwd", "../x", "/workspace", "/workspace/output"):
        with pytest.raises(SandboxError):
            await module.sandbox.write_file(WS, SID, parse(bad), b"x")


@pytest.mark.parametrize("status", [500, 503])
async def test_docker_unavailable_maps_to_generic_message(make, status):
    fake, module = make()
    fake.fail_all = status
    with pytest.raises(SandboxError) as caught:
        await _touch(module)
    assert str(caught.value) == "沙箱服务暂时不可用，请稍后再试"
    assert SandboxKey.of(WS, SID).name not in str(caught.value)


async def test_preview_limits_do_not_change_attachment_limits(make):
    from knowwork_server.documents.preview import DEFAULT_LIMITS
    from knowwork_server.sandbox import SandboxSettings

    mib = 1024 * 1024
    settings = SandboxSettings()
    assert settings.preview_input_limit == DEFAULT_LIMITS.max_pdf_bytes == 200 * mib
    assert settings.max_input_bytes == 20 * mib
    assert DEFAULT_LIMITS.timeout_for(20 * mib) == 180
    assert DEFAULT_LIMITS.timeout_for(200 * mib) == 600
    assert SandboxSettings(max_input_bytes=123).preview_input_limit == 123
    table = {scripts.CONVERT_OFFICE: lambda args: Behavior(stdout=b"%PDF-" + args[-1].encode())}
    _, module = make(FakeDocker(responder=script_responder(table)), max_input_bytes=3, max_preview_input_bytes=4)
    result = await module.sandbox.convert_to_pdf(WS, SID, "pptx", b"1234", max_bytes=10, timeout_seconds=600)
    assert result == b"%PDF-600"
    with pytest.raises(SandboxTooLarge):
        await module.sandbox.convert_to_pdf(WS, SID, "pptx", b"12345", max_bytes=10, timeout_seconds=600)
    with pytest.raises(SandboxTooLarge):
        await module.sandbox.put_input(WS, SID, "file", b"1234")


async def test_live_pdf_range_protocol(make):
    from knowwork_server.byte_ranges import ByteRange

    def respond(argv, user):
        if len(argv) > 3 and argv[3] == scripts.READ_PDF_RANGE:
            assert argv[4:6] == ["/workspace/file.pdf", "pdf"]
            return Behavior(stdout=b"209715200 " + b"a" * 64 + b"\nxyz")
        return Behavior()

    _, module = make(FakeDocker(responder=respond))
    await _touch(module)
    part = await module.sandbox.read_pdf_range(WS, SID, parse("file.pdf"), ByteRange(3, 6),
                                              max_bytes=200 << 20, max_pdf_bytes=200 << 20, timeout_seconds=600)
    assert (part.data, part.start, part.total) == (b"xyz", 3, 200 << 20)


async def test_pdf_batch_stream_handles_fragmented_headers_and_rejects_truncation():
    import struct
    from unittest.mock import AsyncMock

    def frame(count, data):
        return struct.pack("!II", count, len(data)) + data

    first, second, full = frame(3, b"%PDF-one"), frame(1, b"%PDF-two"), frame(0, b"%PDF-full")
    pipe = AsyncMock()
    pipe.read.side_effect = [(1, first[:4]), (2, b"warning"), (1, first[4:] + second + full[:10]), (1, full[10:])]
    publish = AsyncMock()
    batches = PdfBatches(3, publish)
    assert await pdf_batches.receive(pipe, batches, 100) == b"%PDF-full"
    assert [c.args for c in publish.await_args_list] == [(3, b"%PDF-one"), (1, b"%PDF-two")]
    for bad in (first[:-1], frame(4, b"%PDF-X"), frame(0, b"x"), struct.pack("!II", 1, 101)):
        pipe.read.side_effect = [(1, bad), None]
        with pytest.raises(SandboxError):
            await pdf_batches.receive(pipe, batches, 100)


async def test_partial_export_reuses_original_on_failure(make, monkeypatch):
    from unittest.mock import AsyncMock

    calls = []
    convert = AsyncMock(side_effect=SandboxError("引擎不可用"))
    monkeypatch.setattr(pdf_batches, "convert", convert)
    table = {scripts.CONVERT_OFFICE: lambda args: calls.append(args) or Behavior(stdout=b"%PDF-full")}
    fake, module = make(FakeDocker(responder=script_responder(table)))
    result = await module.sandbox.convert_to_pdf(WS, SID, "pptx", b"slides", max_bytes=100, timeout_seconds=600,
                                                  batches=PdfBatches(3, AsyncMock()), include_hidden_slides=True)
    assert convert.await_args.args[-1] is True
    assert calls[0][4] == "pdf:impress_pdf_Export:" + pdf_batches.HIDDEN_SLIDES
    assert result == b"%PDF-full" and convert.await_args.args[2] == calls[0][0]
    name = calls[0][0].lstrip("/") + "/in.pptx"
    assert [tar_payload(data, name) for _, _, data in fake.archives
            if name in {m.name for m in tar_members(data)}] == [b"slides"]


async def test_partial_export_cancellation_cleans_up_original(make, monkeypatch):
    from unittest.mock import AsyncMock

    convert = AsyncMock(side_effect=asyncio.CancelledError)
    monkeypatch.setattr(pdf_batches, "convert", convert)
    fake, module = make()
    with pytest.raises(asyncio.CancelledError):
        await module.sandbox.convert_to_pdf(WS, SID, "pptx", b"slides", max_bytes=100, timeout_seconds=12,
                                            batches=PdfBatches(3, AsyncMock()))
    assert fake.exec_by_argv(["rm", "-rf", "--", convert.await_args.args[2]]).workdir == "/"


async def test_batch_timeout_does_not_start_another_full_conversion(make, monkeypatch):
    from unittest.mock import AsyncMock

    async def slow(*args):
        await asyncio.sleep(0.02)
        raise TimeoutError

    monkeypatch.setattr(pdf_batches, "convert", slow)
    fallback = False

    def convert(args):
        nonlocal fallback
        fallback = True
        return Behavior(stdout=b"%PDF-full")

    _, module = make(FakeDocker(responder=script_responder({scripts.CONVERT_OFFICE: convert})))
    with pytest.raises(SandboxError, match="超时"):
        await module.sandbox.convert_to_pdf(WS, SID, "pptx", b"slides", max_bytes=100, timeout_seconds=0.01,
                                            batches=PdfBatches(3, AsyncMock()))
    assert not fallback
