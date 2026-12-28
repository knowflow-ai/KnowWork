"""宿主客户端：坏帧不阻塞、订阅与控制请求分池、超时、路径参数编码、错误体解析。"""

import json

import httpx
import pytest

from knowwork_server.kernel.contract import (
    INVALID_FRAME_KIND,
    AnswerModeSpec,
    KernelError,
    KnowledgeCatalog,
    KnowledgeEntry,
    OutlineEntry,
    QuestionAnswer,
    QuestionAnswerItem,
    SessionLogExists,
    SessionNotFound,
    SessionOwner,
    SessionPolicy,
    SessionSpec,
    SkillGate,
    TurnAttachment,
    TurnContext,
    TurnInput,
    TurnMention,
    WorkspaceEntry,
    WorkspaceFileStat,
    WorkspaceListing,
    WorkspaceMatch,
    WorkspaceSearch,
    WorkspaceSearchResult,
)
from knowwork_server.kernel.host_client import CONTROL_TIMEOUT, STREAM_TIMEOUT, HostKernel, parse_frame
from knowwork_server.kernel.locale import resolve_turn_language

pytestmark = pytest.mark.anyio


def test_parse_valid_frame_ignores_unknown_fields():
    frame = parse_frame(json.dumps({"epoch": "e", "cursor": 3, "kind": "agent/status", "time": 1,
                                    "data": {"status": "idle"}, "newField": 1}))
    assert frame is not None and frame.cursor == 3 and frame.schema_version == "kernel.v1"


@pytest.mark.parametrize("line", ["", "   ", "{not json", json.dumps({"kind": "x"}), json.dumps([1, 2]),
                                  json.dumps({"epoch": "e", "cursor": -1, "kind": "x"})])
def test_unlocatable_lines_are_dropped(line):
    assert parse_frame(line) is None


@pytest.mark.parametrize("raw", [
    {"epoch": "e", "cursor": 4, "kind": "", "time": 1},
    {"epoch": "e", "cursor": 4, "kind": "k" * 300, "time": 1},
    {"epoch": "e", "cursor": 4, "time": "yesterday", "kind": "x"},
])
def test_invalid_but_locatable_frames_become_placeholders(raw):
    frame = parse_frame(json.dumps(raw))
    assert frame is not None and frame.kind == INVALID_FRAME_KIND and frame.cursor == 4
    assert frame.data["reason"] == "invalid_frame"


async def test_bad_frames_do_not_stop_the_subscription():
    lines = [
        json.dumps({"epoch": "e", "cursor": 1, "kind": "a", "time": 1}),
        "{garbage",
        json.dumps({"epoch": "e", "cursor": 2, "kind": "", "time": 1}),
        "",
        json.dumps({"epoch": "e", "cursor": 3, "kind": "b", "time": 1}),
    ]

    def handler(request):
        return httpx.Response(200, content="\n".join(lines).encode())

    stream = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, stream_client=stream)
    frames = [f async for f in kernel.subscribe("s1")]
    assert [(f.cursor, f.kind) for f in frames] == [(1, "a"), (2, INVALID_FRAME_KIND), (3, "b")]
    await kernel.aclose()


async def test_control_and_stream_clients_are_separate_with_timeouts():
    kernel = HostKernel("http://h", "t" * 32)
    assert kernel._client is not kernel._stream_client
    assert kernel._client.timeout == CONTROL_TIMEOUT and CONTROL_TIMEOUT.read == 30.0
    assert kernel._stream_client.timeout == STREAM_TIMEOUT and STREAM_TIMEOUT.read == 15.0
    pool = kernel._stream_client._transport._pool
    assert pool._max_connections >= 2**31, "订阅客户端不应有连接数上限"
    await kernel.aclose()


async def test_subscribe_sends_one_position_per_source():
    """续读位置按来源各带一个 after=<来源>:<序号>（根会话与各个子 Agent）；没有位置时从头读"""
    seen = []

    def handler(request):
        seen.append(request.url.params.get_list("after"))
        return httpx.Response(200, content=b"")

    stream = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, stream_client=stream)
    assert [f async for f in kernel.subscribe("s1", positions={"host": 9, "host:kid": 2})] == []
    assert [f async for f in kernel.subscribe("s1")] == []
    assert seen == [["host:9", "host:kid:2"], []]
    await kernel.aclose()


@pytest.mark.parametrize(("body", "armed"), [({"goal": {"armed": True, "phase": "active"}}, True),
                                             ({"goal": {"armed": False}}, False), ({"goal": None}, False)])
async def test_goal_armed_reads_the_official_goal_state(body, armed):
    def handler(request):
        assert request.url.path == "/v1/sessions/s1/goal"
        return httpx.Response(200, json=body)

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    assert await kernel.goal_armed("s1") is armed
    await kernel.aclose()


async def test_workspace_files_go_to_the_official_workspace_files_routes():
    """文件页：列目录带 path 查询参数，搜索照官方的字段名发；回来的条目、匹配照官方结构取；文件标签问版本号带 path"""
    seen = []

    def handler(request):
        seen.append((request.method, request.url.path, dict(request.url.params),
                     json.loads(request.content) if request.content else None))
        if request.url.path.endswith("/files/stat"):
            return httpx.Response(200, json={"version": "123:4", "size": 4})
        if request.url.path.endswith("/files"):
            return httpx.Response(200, json={"path": "out", "truncated": True, "entries": [
                {"name": "a.md", "type": "file", "size": 3}, {"name": "img", "type": "directory"}]})
        return httpx.Response(200, json={"matches": [{"path": "out/a.md", "type": "file"}],
                                         "truncated": False, "incomplete": True})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    listing = await kernel.list_workspace("s1", "out")
    found = await kernel.search_workspace("s1", WorkspaceSearch(query="a", excluded_paths=("node_modules",)))
    stat = await kernel.stat_workspace_file("s1", "out/a.md")
    assert listing == WorkspaceListing(path="out", truncated=True, entries=(
        WorkspaceEntry(name="a.md", type="file", size=3), WorkspaceEntry(name="img", type="directory")))
    assert found == WorkspaceSearchResult(matches=(WorkspaceMatch(path="out/a.md", type="file"),), incomplete=True)
    assert stat == WorkspaceFileStat(version="123:4", size=4)
    assert seen == [
        ("GET", "/v1/sessions/s1/files", {"path": "out"}, None),
        ("POST", "/v1/sessions/s1/files/search", {}, {"query": "a", "excludedPaths": ["node_modules"],
                                                     "includeHidden": False, "respectGitignore": True}),
        ("GET", "/v1/sessions/s1/files/stat", {"path": "out/a.md"}, None),
    ]
    await kernel.aclose()


async def test_path_segments_are_encoded():
    seen = []

    def handler(request):
        seen.append(request.url.raw_path.decode())
        return httpx.Response(200, json={"approvalId": "x", "outcome": "rejected"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    await kernel.decide_approval("s1", "../../model-credential?x=1", allow=False)
    assert seen == ["/v1/sessions/s1/approvals/..%2F..%2Fmodel-credential%3Fx%3D1"]
    await kernel.aclose()


@pytest.mark.parametrize(("status", "body", "error_type", "code"), [
    (404, {"error": {"code": "session_not_found", "message": "x"}}, SessionNotFound, "session_not_found"),
    (500, "plain text", KernelError, "internal"),
    (502, ["not", "an", "object"], KernelError, "internal"),
    (503, {"error": "string"}, KernelError, "internal"),
])
async def test_error_bodies_of_any_shape_are_mapped(status, body, error_type, code):
    def handler(request):
        if isinstance(body, str):
            return httpx.Response(status, content=body.encode())
        return httpx.Response(status, json=body)

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    with pytest.raises(error_type) as caught:
        await kernel.send("s1", TurnInput(text="hi"))
    assert caught.value.code == code and caught.value.status == status
    await kernel.aclose()


async def test_send_carries_turn_attachments_only_when_present():
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(202, json={"messageId": "m1", "mode": "followup"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    file = TurnAttachment(name="合同.docx", path="input/合同.docx", bytes=10, sha256="a" * 64,
                          extracted_path="input/合同.md")
    pending = file.model_copy(update={"extraction_pending": True})
    await kernel.send("s1", TurnInput(text="改一下", attachments=(file,)))
    await kernel.send("s1", TurnInput(text="再看看"))
    await kernel.send("s1", TurnInput(text="还在解析", attachments=(pending,)))
    assert seen[0]["attachments"] == [{"name": "合同.docx", "path": "input/合同.docx", "bytes": 10,
                                       "sha256": "a" * 64, "extractedPath": "input/合同.md"}]
    assert "attachments" not in seen[1]
    assert seen[2]["attachments"][0]["extractionPending"] is True, "解析还没完成要告诉宿主，那个文件现在还没有"
    assert "extractionPending" not in seen[0]["attachments"][0]
    assert "textChars" not in seen[0]["attachments"][0], "没有可读的文字时不带"


async def test_send_carries_the_reading_plan():
    """给模型读的文字：放得下的带全文，放不下的带字数、页数与目录。"""
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(202, json={"messageId": "m1", "mode": "followup"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    small = TurnAttachment(name="说明.txt", path="input/说明.txt", bytes=6, sha256="a" * 64,
                           text="付款 30 天", text_chars=6)
    big = TurnAttachment(name="年报.pdf", path="input/年报.pdf", bytes=9, sha256="b" * 64,
                         extracted_path="input/年报.md", text_chars=90000, text_pages=30,
                         outline=(OutlineEntry(line=1, text="第 1 页：封面"),), digest_path="input/年报.导读.md",
                         digest_pending=True, working_copy_path="年报.pdf")
    await kernel.send("s1", TurnInput(text="看看", attachments=(small, big)))
    first, second = seen[0]["attachments"]
    assert (first["text"], first["textChars"]) == ("付款 30 天", 6) and "outline" not in first
    assert (second["textChars"], second["textPages"], second["outline"]) == (90000, 30, [{"line": 1, "text": "第 1 页：封面"}])
    assert "text" not in second
    assert (second["digestPath"], second["digestPending"]) == ("input/年报.导读.md", True)
    assert "digestPath" not in first
    assert second["workingCopyPath"] == "年报.pdf" and "workingCopyPath" not in first
    shown = TurnAttachment(name="截图.png", path="input/截图.png", bytes=8, sha256="c" * 64, image_media_type="image/png")
    await kernel.send("s1", TurnInput(text="看图", attachments=(shown,)))
    assert seen[1]["attachments"][0]["imageMediaType"] == "image/png", "能看图时告诉宿主直接把这张图放进消息"
    assert "imageMediaType" not in first
    await kernel.aclose()
    await kernel.aclose()


async def test_send_carries_the_chosen_language_or_the_one_resolved_from_the_prompt():
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(202, json={"messageId": "m1", "mode": "followup"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    await kernel.send("s1", TurnInput(text="帮我总结 RAGFlow 的 API"))
    await kernel.send("s1", TurnInput(text="Summarize the API"))
    await kernel.send("s1", TurnInput(text="Zleap-AI/SAG-Wiki", language="zh"))  # 聊天页选了中文
    await kernel.send("s1", TurnInput(text="总结一下", language="en"))
    assert [body["language"] for body in seen] == ["zh", "en", "zh", "en"]
    await kernel.aclose()


async def test_send_carries_the_time_zone_only_when_known():
    """提问人的时区随消息给宿主；没有时不带，宿主用部署时区（IM、后台会话、工作流都走这条）。"""
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(202, json={"messageId": "m1", "mode": "followup"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    await kernel.send("s1", TurnInput(text="这份合同到期了吗", time_zone="Asia/Shanghai"))
    await kernel.send("s1", TurnInput(text="再看看"))
    assert seen[0]["timeZone"] == "Asia/Shanghai"
    assert "timeZone" not in seen[1]
    await kernel.aclose()


async def test_send_carries_the_answer_mode():
    """回答方式每条消息都带：宿主按消息进入步骤的时机切换，不带等于智能体。"""
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(202, json={"messageId": "m1", "mode": "followup"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    await kernel.send("s1", TurnInput(text="整理一下"))
    await kernel.send("s1", TurnInput(text="报销标准", answer_mode="quick"))
    spec = AnswerModeSpec(tools=("todo_write",), prompt="本轮按扩展的规则作答")
    await kernel.send("s1", TurnInput(text="查一下", answer_mode="custom", answer_mode_spec=spec))
    assert [body["answerMode"] for body in seen] == ["agent", "quick", "custom"]
    assert "answerModeSpec" not in seen[1], "内置的回答方式不带额外内容"
    assert seen[2]["answerModeSpec"] == {"tools": ["todo_write"], "prompt": "本轮按扩展的规则作答"}
    await kernel.aclose()


def test_turn_language_rule_any_han_character_means_chinese():
    assert resolve_turn_language("短剧有哪些代表作品？") == "zh"
    assert resolve_turn_language("Explain 微短剧 please") == "zh"
    assert resolve_turn_language("What are micro-dramas?") == "en"
    assert resolve_turn_language("Zleap-AI/SAG-Wiki", "zh") == "zh", "显式指定的语言优先"


async def test_skills_token_and_gate_without_required_tool_reach_the_host():
    seen = []

    def handler(request):
        seen.append((request.method, request.url.raw_path.decode(), json.loads(request.content or b"{}")))
        return httpx.Response(201, json={"sessionId": "s1", "status": "idle", "epoch": "e1"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    spec = SessionSpec(session_id="s1", skills_token="s" * 40, policy=SessionPolicy(gate=SkillGate(max_nudges=1)))
    await kernel.open_session(spec)
    await kernel.rotate_skill_credential("s1", "n" * 40)
    (_, path, body), (method, rotate_path, rotate_body) = seen
    assert path == "/v1/sessions" and body["skills"] == {"token": "s" * 40}
    assert body["policy"] == {"gate": {"maxNudges": 1}} and "tools" not in body
    assert (method, rotate_path, rotate_body) == ("PUT", "/v1/sessions/s1/skill-credential", {"token": "n" * 40})
    await kernel.aclose()


async def test_the_owner_reaches_the_host_only_when_given():
    """对话的属主（空间、人）随打开会话带给宿主：宿主上的多用户适配层据此记录、过滤属主级资源（定时任务）。"""
    seen = []

    def handler(request):
        seen.append(json.loads(request.content or b"{}"))
        return httpx.Response(201, json={"sessionId": "s1", "status": "idle", "epoch": "e1"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    await kernel.open_session(SessionSpec(session_id="s1", owner=SessionOwner(workspace_id="ws_a", user_id="u1")))
    await kernel.open_session(SessionSpec(session_id="s2"))
    assert seen[0]["owner"] == {"workspaceId": "ws_a", "userId": "u1"}
    assert "owner" not in seen[1]
    await kernel.aclose()


async def test_queue_is_listed_and_updated_with_encoded_ids():
    seen = []

    def handler(request):
        seen.append((request.method, request.url.raw_path.decode(), request.content.decode() or None))
        if request.method == "GET":
            return httpx.Response(200, json=[{"id": "m1", "text": "第二句"}])
        return httpx.Response(200, json={"accepted": True, "settled": True, "status": "idle"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    assert [(q.id, q.text) for q in await kernel.list_queue("s1")] == [("m1", "第二句")]
    await kernel.update_queue("s1", "a/b", "edit", "改")
    await kernel.update_queue("s1", "m1", "remove")
    await kernel.resume_queue("s1")
    await kernel.cancel("s1", keep_queue=True)
    assert seen[1][:2] == ("POST", "/v1/sessions/s1/queue/a%2Fb")
    assert [json.loads(body) for _, _, body in seen[1:]] == [{"kind": "edit", "text": "改"}, {"kind": "remove"}, {}, {"keepQueue": True}]
    assert [path for _, path, _ in seen[3:]] == ["/v1/sessions/s1/queue", "/v1/sessions/s1/cancel"]
    await kernel.aclose()


async def test_question_countdown_fields_and_steps():
    """限时提问带剩余时长（宿主按官方截止时间算），认领与到时按编码后的题号调宿主"""
    seen = []

    def handler(request):
        seen.append((request.method, request.url.raw_path.decode()))
        if request.method == "GET":
            item = {"sessionId": "s1", "questions": [{"id": "fmt", "question": "格式？", "options": []}]}
            return httpx.Response(200, json=[{**item, "id": "call_1", "state": "open", "timed": True, "remainingMs": 1500},
                                             {**item, "id": "call_2", "state": "open", "timed": False}])
        return httpx.Response(200, json={})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    assert [q.remaining_ms for q in await kernel.pending_questions("s1")] == [1500, None]
    await kernel.hold_question("s1", "a/b")
    await kernel.time_out_question("s1", "call_1")
    assert seen[1:] == [("POST", "/v1/sessions/s1/questions/a%2Fb/hold"),
                        ("POST", "/v1/sessions/s1/questions/call_1/timeout")]
    await kernel.aclose()


async def test_questions_are_listed_and_answered_with_encoded_ids():
    seen = []

    def handler(request):
        seen.append((request.method, request.url.raw_path.decode(), request.content.decode() or None))
        if request.method == "GET":
            return httpx.Response(200, json=[{"id": "call_1", "sessionId": "s1", "state": "continued", "timed": True,
                                              "questions": [{"id": "fmt", "question": "格式？", "multiSelect": True,
                                                             "options": [{"label": "PDF", "description": "版式"}]}]}])
        return httpx.Response(200, json={"questionId": "call_1", "state": "queued"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    [pending] = await kernel.pending_questions("s1")
    assert (pending.id, pending.state) == ("call_1", "continued")
    [question] = pending.questions
    assert (question.id, question.multi_select, question.header) == ("fmt", True, None)
    assert [(o.label, o.description) for o in question.options] == [("PDF", "版式")]
    answer = QuestionAnswer(answers=(QuestionAnswerItem(id="fmt", selected=("PDF",)),
                                     QuestionAnswerItem(id="note", custom="按月")))
    await kernel.answer_question("s1", "../x?y", answer)
    assert seen[1][:2] == ("POST", "/v1/sessions/s1/questions/..%2Fx%3Fy")
    assert json.loads(seen[1][2]) == {"answers": [{"id": "fmt", "selected": ["PDF"]},
                                                  {"id": "note", "selected": [], "custom": "按月"}]}
    await kernel.aclose()


async def test_answer_errors_keep_the_host_code():
    def handler(request):
        return httpx.Response(404, json={"error": {"code": "question_not_found", "message": "x"}})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    with pytest.raises(KernelError) as caught:
        await kernel.answer_question("s1", "call_1", QuestionAnswer(answers=(QuestionAnswerItem(id="q"),)))
    assert (caught.value.code, caught.value.status) == ("question_not_found", 404)
    assert not isinstance(caught.value, SessionNotFound)
    await kernel.aclose()


async def test_send_carries_the_knowledge_catalog_only_when_computed():
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(202, json={"messageId": "m1", "mode": "followup"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    catalog = KnowledgeCatalog(bases=(KnowledgeEntry(id="builtin.kb1", name="合同库", description="采购合同",
                                                     fields=("部门（文本）", "签订日期（日期）")),), omitted=2)
    await kernel.send("s1", TurnInput(text="查合同", knowledge=catalog))
    await kernel.send("s1", TurnInput(text="再查", knowledge=KnowledgeCatalog()))
    await kernel.send("s1", TurnInput(text="还查"))
    assert seen[0]["knowledge"] == {"bases": [{"id": "builtin.kb1", "name": "合同库", "description": "采购合同",
                                               "fields": ["部门（文本）", "签订日期（日期）"]}], "omitted": 2}
    assert seen[1]["knowledge"] == {"bases": [], "omitted": 0}, "空目录也要发：宿主据此撤掉旧目录"
    assert "knowledge" not in seen[2], "没算出来就不发，宿主沿用上一轮的"
    await kernel.aclose()


async def test_send_carries_the_extension_context_only_when_computed():
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(202, json={"messageId": "m1", "mode": "followup"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    await kernel.send("s1", TurnInput(text="一", context=TurnContext(standing="你的记忆：用表格", turn="相关：A 项目",
                                                                    persona="你是专家「经营分析」")))
    await kernel.send("s1", TurnInput(text="二", context=TurnContext()))
    await kernel.send("s1", TurnInput(text="三"))
    assert seen[0]["context"] == {"standing": "你的记忆：用表格", "turn": "相关：A 项目", "persona": "你是专家「经营分析」"}
    assert seen[1]["context"] == {"standing": "", "turn": "", "persona": ""}, "空的也要发：宿主据此说一句不再适用、换回默认人设"
    assert "context" not in seen[2], "没算出来就不发，宿主沿用上一轮的"
    await kernel.aclose()


async def test_bundled_skills_are_read_from_the_host():
    def handler(request: httpx.Request) -> httpx.Response:
        assert (request.method, request.url.path) == ("GET", "/v1/skills/bundled")
        return httpx.Response(200, json={"skills": [
            {"name": "office-docx", "description": "处理 Word 文档", "userInvocable": True, "content": "# Word"},
            {"name": "office-xlsx", "description": "处理表格", "userInvocable": False}]})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t", client=client)
    found = await kernel.bundled_skills()
    assert [(s.name, s.user_invocable, s.content) for s in found] == [
        ("office-docx", True, "# Word"), ("office-xlsx", False, "")]
    await kernel.aclose()


async def test_send_carries_extension_mentions_with_kind_and_label():
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(202, json={"messageId": "m1", "mode": "followup"})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    await kernel.send("s1", TurnInput(text="上月销售额", mentions=(
        TurnMention(type="extension", id="p1", name="销售库", kind="data_source", label="数据源"),
        TurnMention(type="skill", id="weekly-report", name="周报"),
        TurnMention(type="plugin", id="pi_" + "a" * 32, name="报销台账", tools=("ledger_add",)))))
    assert seen[0]["mentions"] == [
        {"type": "extension", "id": "p1", "name": "销售库", "kind": "data_source", "label": "数据源"},
        {"type": "skill", "id": "weekly-report", "name": "周报"},
        {"type": "plugin", "id": "pi_" + "a" * 32, "name": "报销台账", "tools": ["ledger_add"]}], "内置的不多带字段，插件带工具名"
    await kernel.aclose()




async def test_opening_returns_the_official_session_header():
    """宿主开会话时报回官方会话头（业务服务存一份，宿主日志没了时写回）；老宿主不带就是空"""
    header = {"version": 4, "id": "s1", "createdAt": 1, "cwd": "/sessions/s1", "isSeeded": False}
    bodies = iter([{"sessionId": "s1", "status": "idle", "epoch": "e1", "header": header},
                   {"sessionId": "s2", "status": "idle", "epoch": "e1"}])

    def handler(request):
        return httpx.Response(201, json=next(bodies))

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    opened = await kernel.open_session(SessionSpec(session_id="s1"))
    assert (opened.epoch, opened.header) == ("e1", header)
    assert (await kernel.open_session(SessionSpec(session_id="s2"))).header is None
    await kernel.aclose()


async def test_restoring_a_log_streams_ndjson_and_maps_refusals():
    """写回会话日志：NDJSON，第一行会话头、之后每行一个事件；宿主上已有日志抛 SessionLogExists"""
    seen = []

    async def handler(request):
        seen.append((request.method, request.url.raw_path.decode(), request.headers["content-type"],
                     (await request.aread()).decode()))
        if len(seen) == 1:
            return httpx.Response(201, json={"sessionId": "s1", "events": 2})
        return httpx.Response(409, json={"error": {"code": "session_log_exists", "message": "已有"}})

    async def events():
        yield {"type": "turn/start", "seq": 0, "time": 1, "data": {"text": "中文"}}
        yield {"type": "turn/end", "seq": 1, "time": 2, "data": {}}

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    assert await kernel.restore_log("s/1", {"id": "s/1"}, events()) == 2
    method, path, content_type, body = seen[0]
    assert (method, path, content_type) == ("PUT", "/v1/sessions/s%2F1/log", "application/x-ndjson")
    lines = [json.loads(line) for line in body.splitlines()]
    assert lines[0] == {"header": {"id": "s/1"}} and [e["seq"] for e in lines[1:]] == [0, 1]
    assert "中文" in body, "中文原样发，不转义"
    with pytest.raises(SessionLogExists):
        await kernel.restore_log("s/1", {"id": "s/1"}, events())
    await kernel.aclose()


async def test_im_assistant_calls_follow_the_host_admin_routes():
    """个人助理的机器人管理（宿主 multi-user/im-admin.mjs）：路径、参数、驼峰字段到合同模型；宿主的错误码转成对应的异常。"""
    from knowwork_server.kernel.contract import ImNotFound, ImOwner, ImUnavailable

    seen = []
    bot = {"id": "bot-1", "label": "张三的助理", "platform": "lark", "appId": "cli_1", "enabled": True,
           "owner": {"workspaceId": "w1", "userId": "u1"}, "createdAt": 5, "state": {"kind": "failed", "error": "连不上"}}

    def handler(request):
        seen.append((request.method, request.url.path, dict(request.url.params),
                     request.content.decode() if request.content else ""))
        path = request.url.path
        if path == "/v1/im/provisions":
            return httpx.Response(201, json={"id": "p1", "state": "waiting", "owner": {"workspaceId": "w1", "userId": "u1"},
                                             "url": "https://open.feishu.cn/x", "code": "AB"})
        if path == "/v1/im/bots":
            return httpx.Response(200, json=[bot])
        if path == "/v1/im/bots/bot-1/check":
            return httpx.Response(200, json={"kind": "incomplete", "issues": [{"code": "scopes", "message": "m", "items": ["a"]}]})
        if request.url.raw_path == b"/v1/im/bots/bot%2F2":  # 路径参数整段编码，斜杠改变不了路由
            return httpx.Response(404, json={"error": {"code": "bot_not_found", "message": "没有"}})
        return httpx.Response(503, json={"error": {"code": "im_unavailable", "message": "没挂"}})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    run = await kernel.im_start_provision(ImOwner(workspace_id="w1", user_id="u1"), "张三的助理")
    assert (run.id, run.state, run.owner.user_id, run.url, run.code) == ("p1", "waiting", "u1", "https://open.feishu.cn/x", "AB")
    assert '"workspaceId":"w1"' in seen[0][3].replace(" ", "")
    bots = await kernel.im_bots("w1", "u1")
    assert seen[1][2] == {"workspaceId": "w1", "userId": "u1"}
    assert (bots[0].app_id, bots[0].created_at, bots[0].state.kind, bots[0].state.error) == ("cli_1", 5, "failed", "连不上")
    report = await kernel.im_check("bot-1")
    assert (report.kind, report.issues[0].items) == ("incomplete", ("a",))
    with pytest.raises(ImNotFound):
        await kernel.im_bot("bot/2")
    with pytest.raises(ImUnavailable):
        await kernel.im_remove("bot-3")
    await kernel.aclose()


async def test_im_assistant_existing_app_and_binding_codes():
    """填已有应用的凭据建机器人、重新要绑定码：字段名照宿主，待绑定的 bound 是 False；应用重复、已经绑定都转成 ImConflict。"""
    from knowwork_server.kernel.contract import ImConflict, ImOwner

    seen = []
    bot = {"id": "bot-1", "label": "张三的助理", "platform": "lark", "appId": "cli_1", "enabled": True, "bound": False,
           "owner": {"workspaceId": "w1", "userId": "u1"}, "createdAt": 5, "state": {"kind": "starting"}}

    def handler(request):
        seen.append((request.method, request.url.path, json.loads(request.content) if request.content else None))
        if request.method == "POST" and request.url.path == "/v1/im/bots":
            if seen[-1][2]["appId"] == "cli_dup":
                return httpx.Response(409, json={"error": {"code": "bot_conflict", "message": "接过了"}})
            return httpx.Response(201, json={"bot": bot, "binding": {"code": "012345", "expiresAt": 600000}})
        if request.url.path == "/v1/im/bots/bot-1/binding":
            return httpx.Response(201, json={"code": "543210", "expiresAt": 700000})
        return httpx.Response(409, json={"error": {"code": "bot_bound", "message": "绑定过了"}})

    client = httpx.AsyncClient(base_url="http://h", transport=httpx.MockTransport(handler))
    kernel = HostKernel("http://h", "t" * 32, client=client)
    owner = ImOwner(workspace_id="w1", user_id="u1")
    created, binding = await kernel.im_create_bot(owner, "张三的助理", "cli_1", "s3cret")
    assert seen[0][2] == {"owner": {"workspaceId": "w1", "userId": "u1"}, "label": "张三的助理", "appId": "cli_1",
                          "secret": "s3cret"}
    assert (created.id, created.bound, binding.code, binding.expires_at) == ("bot-1", False, "012345", 600000)
    renewed = await kernel.im_issue_binding("bot-1")
    assert (seen[1][:2], renewed.code) == (("POST", "/v1/im/bots/bot-1/binding"), "543210")
    with pytest.raises(ImConflict) as conflict:
        await kernel.im_create_bot(owner, "x", "cli_dup", "s")
    assert conflict.value.code == "bot_conflict"
    with pytest.raises(ImConflict) as bound:
        await kernel.im_issue_binding("bot-2")
    assert bound.value.code == "bot_bound"
    await kernel.aclose()
