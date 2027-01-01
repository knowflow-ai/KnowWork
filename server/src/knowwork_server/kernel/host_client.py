"""内核合同的唯一实现：通过宿主 HTTP 协议调用 DSH 运行时宿主。

两个 HTTP 客户端：
- 控制请求（建会话、发送、取消、审批、回答提问、轮换）共用一个有连接上限的客户端，整体 30 秒超时；
- 事件订阅是长连接，每个会话占一条，单独用一个不限连接数的客户端，读超时 15 秒
  （宿主每 2 秒发一行心跳，15 秒读不到任何字节说明连接已死）。
订阅长连接因此不会占满控制请求的连接池。
"""

import json
import logging
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

import httpx
from pydantic import ValidationError

from .contract import (
    INVALID_FRAME_KIND,
    ActivityItem,
    BundledSkill,
    CancelResult,
    CommandOutcome,
    CommandUnknown,
    HostCommand,
    HostModel,
    ImBinding,
    ImBot,
    ImBotState,
    ImConflict,
    ImIssue,
    ImNotFound,
    ImOwner,
    ImProvision,
    ImReadiness,
    ImUnavailable,
    KernelError,
    KernelEvent,
    ModelUnknown,
    OpenedSession,
    PendingApproval,
    PendingQuestion,
    PluginPageCall,
    PluginPageResult,
    PluginsUnavailable,
    Question,
    QuestionAnswer,
    QuestionOption,
    QueueAction,
    QueuedMessage,
    ScheduleBusy,
    ScheduleNotFound,
    ScheduleTask,
    SessionActivity,
    SessionBusy,
    SessionLogExists,
    SessionNotFound,
    SessionSpec,
    TurnInput,
    WorkOutput,
    WorkspaceEntry,
    WorkspaceFileStat,
    WorkspaceListing,
    WorkspaceMatch,
    WorkspaceSearch,
    WorkspaceSearchResult,
)
from .wire import models_body, session_body, turn_body

log = logging.getLogger(__name__)

_ERRORS = {"session_not_found": SessionNotFound, "session_busy": SessionBusy,
           "model_unknown": ModelUnknown, "command_unknown": CommandUnknown,
           "plugin_unavailable": PluginsUnavailable, "tool_unavailable": PluginsUnavailable,
           "backend_unavailable": PluginsUnavailable, "method_unavailable": PluginsUnavailable,
           "session_log_exists": SessionLogExists, "im_unavailable": ImUnavailable,
           "bot_not_found": ImNotFound, "provision_not_found": ImNotFound,
           "bot_conflict": ImConflict, "bot_bound": ImConflict,
           "schedule_not_found": ScheduleNotFound, "schedule_execution_pending": ScheduleBusy,
           "schedule_conflict": ScheduleBusy}
COMMAND_TIMEOUT = httpx.Timeout(75.0)  # 宿主那边一行命令最多跑 60 秒
# 写回会话日志：长对话几千条事件，宿主整份读完、校验、分批落盘才回
RESTORE_TIMEOUT = httpx.Timeout(300.0, connect=10.0)

CONTROL_TIMEOUT = httpx.Timeout(30.0)
PLUGIN_TOOL_TIMEOUT = httpx.Timeout(130.0)  # 宿主那边单个插件操作最多跑 120 秒
STREAM_TIMEOUT = httpx.Timeout(30.0, read=15.0)


def _raise_for(response: httpx.Response) -> None:
    if response.is_success:
        return
    try:
        body = response.json()
    except ValueError:
        body = None
    error = body.get("error") if isinstance(body, dict) else None
    error = error if isinstance(error, dict) else {}
    code = str(error.get("code", "internal"))
    raise _ERRORS.get(code, KernelError)(code, str(error.get("message", "宿主返回错误")), response.status_code)


def _schedule_task(body: dict) -> ScheduleTask:
    """官方任务条目（dsh-schedule 的 ScheduleCatalogEntry）→ 合同里的视图"""
    target = body.get("target") if isinstance(body.get("target"), dict) else {}
    last = body.get("lastDelivery") if isinstance(body.get("lastDelivery"), dict) else {}
    weekdays = body.get("weekdays") if isinstance(body.get("weekdays"), list) else []
    return ScheduleTask(
        id=str(body["id"]), title=str(body.get("title") or ""), prompt=str(body.get("prompt") or ""),
        kind=str(body.get("kind") or ""), status=body.get("status", "active"), scheduled_at=body.get("scheduledAt"),
        every_seconds=body.get("everySeconds"), time=body.get("time"), time_zone=body.get("timeZone"),
        weekdays=tuple(day for day in weekdays if isinstance(day, int)), expression=body.get("expression"),
        rrule=body.get("rrule"), target_session_id=target.get("sessionId"), last_delivered_at=last.get("deliveredAt"),
        running=body.get("executionActive") is True, run_blocked_until=body.get("deliveryFloorEndsAt"))


def _owner_body(owner: ImOwner) -> dict:
    return {"workspaceId": owner.workspace_id, "userId": owner.user_id}


def _im_owner(body: dict) -> ImOwner:
    return ImOwner(workspace_id=body["workspaceId"], user_id=body["userId"])


def _provision(body: dict) -> ImProvision:
    return ImProvision(id=body["id"], state=body["state"], owner=_im_owner(body["owner"]), url=body.get("url"),
                       code=body.get("code"), bot_id=body.get("botId"), error=body.get("error"),
                       error_code=body.get("errorCode"))


def _im_bot(body: dict) -> ImBot:
    state = body.get("state") or {}
    return ImBot(id=body["id"], label=body["label"], platform=body["platform"], app_id=body["appId"],
                 enabled=body["enabled"] is True, owner=_im_owner(body["owner"]), created_at=int(body.get("createdAt") or 0),
                 state=ImBotState(kind=str(state.get("kind") or "unknown"), error=state.get("error"),
                                  avatar=state.get("avatar")),
                 bound=body.get("bound") is not False)


def _binding(body: dict) -> ImBinding:
    return ImBinding(code=str(body["code"]), expires_at=int(body["expiresAt"]))


def _segment(value: str) -> str:
    """路径参数一律整段编码，`/`、`?` 等字符不能改变请求的路由。"""
    return quote(value, safe="")


def _question(raw: dict) -> Question:
    options = tuple(QuestionOption(label=str(o["label"]), description=o.get("description"))
                    for o in raw.get("options") or ())
    return Question(id=str(raw["id"]), question=str(raw["question"]), header=raw.get("header"),
                    detail=raw.get("detail"), options=options, multi_select=raw.get("multiSelect") is True)


def _answer_body(answer: QuestionAnswer) -> dict:
    return {"answers": [{"id": item.id, "selected": list(item.selected),
                         **({} if item.custom is None else {"custom": item.custom})} for item in answer.answers]}


def parse_commands(body: object) -> tuple[HostCommand, ...]:
    """宿主（服务端经 HTTP、桌面端经主进程）交来的命令清单；格式不对的条目跳过。"""
    raw = body.get("commands") if isinstance(body, dict) else None
    commands = []
    for item in raw if isinstance(raw, list) else []:
        try:
            commands.append(HostCommand(name=item["name"], description=str(item.get("description") or "")[:500],
                                        hint=item.get("hint"), definition_id=item.get("definitionId")))
        except (KeyError, TypeError, AttributeError, ValidationError):
            log.warning("host command entry dropped: %r", str(item)[:200])
    return tuple(commands)


def parse_command_outcome(body: dict) -> CommandOutcome:
    text = body.get("text")
    return CommandOutcome(command_id=str(body.get("commandId") or ""), kind="error" if body.get("kind") == "error"
                          else "success", text=None if text is None else str(text)[:20000])


def parse_frame(line: str) -> KernelEvent | None:
    """把一行 NDJSON 解析成事件帧。

    - 空行是心跳，返回 None；
    - 能读出 epoch 与 cursor 但其余字段不合法时，返回 kernel.invalid 占位帧，让调用方推进游标；
    - 连游标都读不出来的行无法定位，记日志后丢弃（返回 None），不阻塞后续帧。
    """
    if not line.strip():
        return None
    try:
        raw = json.loads(line)
    except ValueError:
        log.warning("host frame is not valid json, dropped (%d bytes)", len(line))
        return None
    try:
        return KernelEvent.model_validate(raw)
    except ValidationError:
        pass
    epoch = raw.get("epoch") if isinstance(raw, dict) else None
    cursor = raw.get("cursor") if isinstance(raw, dict) else None
    usable = isinstance(epoch, str) and 0 < len(epoch) <= 64 and type(cursor) is int and cursor >= 0
    if not usable:
        log.warning("host frame without usable epoch/cursor, dropped")
        return None
    kind = raw.get("kind")
    log.warning("host frame %s/%s failed validation, stored as placeholder", epoch, cursor)
    return KernelEvent(epoch=epoch, cursor=cursor, kind=INVALID_FRAME_KIND,
                       data={"reason": "invalid_frame", "kind": None if kind is None else str(kind)[:64]})


@dataclass(frozen=True)
class PluginEntry:
    """宿主加载器里的一个插件条目。phase：active 在跑、failed 激活失败（diagnostic 是原因）、pending/loading 还没好、
    None 连模块都没导入进来（原因只在宿主日志里）。"""

    entry_id: str
    module: str
    enabled: bool
    phase: str | None
    diagnostic: str = ""


@dataclass(frozen=True)
class PluginInventory:
    entries: tuple[PluginEntry, ...]
    tools: tuple[str, ...]
    methods: tuple[str, ...] | None = None  # 问到的那个后端服务给页面用的方法；没问、宿主里没有这个服务是 None


class HostKernel:
    def __init__(self, base_url: str, token: str, *, client: httpx.AsyncClient | None = None,
                 stream_client: httpx.AsyncClient | None = None) -> None:
        headers = {"authorization": f"Bearer {token}"}
        self._client = client or httpx.AsyncClient(base_url=base_url, headers=headers, timeout=CONTROL_TIMEOUT)
        self._stream_client = stream_client or httpx.AsyncClient(
            base_url=base_url, headers=headers, timeout=STREAM_TIMEOUT,
            limits=httpx.Limits(max_connections=None, max_keepalive_connections=20),
        )

    async def aclose(self) -> None:
        await self._client.aclose()
        await self._stream_client.aclose()

    async def open_session(self, spec: SessionSpec) -> OpenedSession:
        response = await self._client.post("/v1/sessions", json=session_body(spec))
        _raise_for(response)
        body = response.json()
        header = body.get("header")
        return OpenedSession(epoch=str(body["epoch"]), header=header if isinstance(header, dict) else None)

    async def restore_log(self, session_id: str, header: Mapping[str, Any],
                          events: AsyncIterator[Mapping[str, Any]]) -> int:
        """NDJSON 请求体：第一行 {"header": 会话头}，之后每行一个事件，边从库里读边发（长对话不整份进内存）。"""
        async def lines() -> AsyncIterator[bytes]:
            yield json.dumps({"header": header}, ensure_ascii=False).encode() + b"\n"
            async for event in events:
                yield json.dumps(event, ensure_ascii=False).encode() + b"\n"

        response = await self._client.put(f"/v1/sessions/{_segment(session_id)}/log", content=lines(),
                                          headers={"content-type": "application/x-ndjson"}, timeout=RESTORE_TIMEOUT)
        _raise_for(response)
        return int(response.json()["events"])

    async def send(self, session_id: str, turn: TurnInput) -> str:
        response = await self._client.post(f"/v1/sessions/{_segment(session_id)}/messages", json=turn_body(turn),
                                           extensions={"starts_work": True})
        _raise_for(response)
        return str(response.json()["messageId"])

    async def retitle(self, session_id: str, title: str) -> None:
        _raise_for(await self._client.put(f"/v1/sessions/{_segment(session_id)}/title", json={"title": title}))

    async def cancel(self, session_id: str, *, keep_queue: bool = False) -> CancelResult:
        response = await self._client.post(f"/v1/sessions/{_segment(session_id)}/cancel", json={"keepQueue": keep_queue})
        _raise_for(response)
        data = response.json()
        return CancelResult(settled=bool(data["settled"]), status=str(data["status"]))

    async def dispose(self, session_id: str) -> None:
        _raise_for(await self._client.delete(f"/v1/sessions/{_segment(session_id)}"))

    async def forget(self, session_id: str) -> None:
        _raise_for(await self._client.post(f"/v1/sessions/{_segment(session_id)}/forget"))

    async def activity(self, session_id: str) -> tuple[SessionActivity, ...]:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/activity")
        _raise_for(response)
        return tuple(SessionActivity(kind=entry["kind"],
                                     items=tuple(ActivityItem(id=str(item["id"]), label=item.get("label"))
                                                 for item in entry.get("items") or ()))
                     for entry in response.json()["activity"])

    async def stop_activity(self, session_id: str) -> None:
        _raise_for(await self._client.post(f"/v1/sessions/{_segment(session_id)}/stop-activity"))

    async def list_workspace(self, session_id: str, path: str) -> WorkspaceListing:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/files", params={"path": path})
        _raise_for(response)
        body = response.json()
        return WorkspaceListing(path=body.get("path", ""), truncated=bool(body.get("truncated")),
                                entries=tuple(WorkspaceEntry(name=entry["name"], type=entry["type"],
                                                             size=entry.get("size"))
                                              for entry in body.get("entries") or ()))

    async def stat_workspace_file(self, session_id: str, path: str) -> WorkspaceFileStat:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/files/stat", params={"path": path})
        _raise_for(response)
        body = response.json()
        return WorkspaceFileStat(version=body["version"], size=body.get("size"))

    async def search_workspace(self, session_id: str, request: WorkspaceSearch) -> WorkspaceSearchResult:
        response = await self._client.post(f"/v1/sessions/{_segment(session_id)}/files/search", json={
            "query": request.query, "excludedPaths": list(request.excluded_paths),
            "includeHidden": request.include_hidden, "respectGitignore": request.respect_gitignore,
        })
        _raise_for(response)
        body = response.json()
        return WorkspaceSearchResult(truncated=bool(body.get("truncated")), incomplete=bool(body.get("incomplete")),
                                     matches=tuple(WorkspaceMatch(path=match["path"], type=match["type"])
                                                   for match in body.get("matches") or ()))

    async def pending_approvals(self, session_id: str) -> list[PendingApproval]:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/approvals")
        _raise_for(response)
        return [PendingApproval(id=a["id"], tool_name=a["toolName"], call_id=a.get("callId"), reason=a.get("reason"))
                for a in response.json()]

    async def decide_approval(self, session_id: str, approval_id: str, allow: bool) -> None:
        outcome = "allowed-once" if allow else "rejected"
        path = f"/v1/sessions/{_segment(session_id)}/approvals/{_segment(approval_id)}"
        _raise_for(await self._client.post(path, json={"outcome": outcome}))

    async def pending_questions(self, session_id: str) -> list[PendingQuestion]:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/questions")
        _raise_for(response)
        return [PendingQuestion(id=str(q["id"]), state=q["state"], questions=tuple(_question(i) for i in q["questions"]),
                                remaining_ms=q["remainingMs"] if isinstance(q.get("remainingMs"), int) else None)
                for q in response.json()]

    async def answer_question(self, session_id: str, question_id: str, answer: QuestionAnswer) -> None:
        path = f"/v1/sessions/{_segment(session_id)}/questions/{_segment(question_id)}"
        _raise_for(await self._client.post(path, json=_answer_body(answer)))

    async def list_queue(self, session_id: str) -> list[QueuedMessage]:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/queue")
        _raise_for(response)
        return [QueuedMessage(id=str(item["id"]), text=str(item.get("text", ""))) for item in response.json()]

    async def update_queue(self, session_id: str, item_id: str, action: QueueAction, text: str | None = None) -> None:
        path = f"/v1/sessions/{_segment(session_id)}/queue/{_segment(item_id)}"
        payload = {"kind": action, **({"text": text} if text is not None else {})}
        _raise_for(await self._client.post(path, json=payload, extensions={"starts_work": action != "remove"}))

    async def resume_queue(self, session_id: str) -> None:
        _raise_for(await self._client.post(f"/v1/sessions/{_segment(session_id)}/queue", json={},
                                           extensions={"starts_work": True}))

    async def list_work(self, session_id: str) -> tuple[str, ...]:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/work")
        _raise_for(response)
        return tuple(str(item["id"]) for item in response.json())

    async def stop_work(self, session_id: str, work_id: str) -> None:
        path = f"/v1/sessions/{_segment(session_id)}/work/{_segment(work_id)}/stop"
        _raise_for(await self._client.post(path, json={}))

    async def work_output(self, session_id: str, work_id: str) -> WorkOutput:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/work/{_segment(work_id)}/output")
        _raise_for(response)
        body = response.json()
        return WorkOutput(text=str(body.get("text", "")), truncated=body.get("truncated") is True)

    async def hold_question(self, session_id: str, question_id: str) -> None:
        path = f"/v1/sessions/{_segment(session_id)}/questions/{_segment(question_id)}/hold"
        _raise_for(await self._client.post(path))

    async def time_out_question(self, session_id: str, question_id: str) -> None:
        path = f"/v1/sessions/{_segment(session_id)}/questions/{_segment(question_id)}/timeout"
        _raise_for(await self._client.post(path))

    async def rotate_model_credential(self, token: str) -> None:
        _raise_for(await self._client.put("/v1/model-credential", json={"token": token}))

    async def rotate_tool_credential(self, session_id: str, token: str) -> None:
        _raise_for(await self._client.put(f"/v1/sessions/{_segment(session_id)}/tool-credential", json={"token": token}))

    async def rotate_skill_credential(self, session_id: str, token: str) -> None:
        path = f"/v1/sessions/{_segment(session_id)}/skill-credential"
        _raise_for(await self._client.put(path, json={"token": token}))

    async def bundled_skills(self) -> tuple[BundledSkill, ...]:
        response = await self._client.get("/v1/skills/bundled")
        _raise_for(response)
        return tuple(BundledSkill(name=s["name"], description=s["description"], user_invocable=s.get("userInvocable", True),
                                  content=s.get("content") or "")
                     for s in response.json()["skills"])

    async def sync_models(self, models: tuple[HostModel, ...]) -> None:
        _raise_for(await self._client.put("/v1/models", json=models_body(models)))

    async def plugin_inventory(self, service: str = "") -> "PluginInventory":
        """宿主里的插件条目（官方插件清单的读法）和此刻登记了的工具名。试装上传的插件时用（hosts/trial.py）。
        service 是插件后端的服务名，给了就一并取它给页面用的方法。"""
        response = await self._client.get("/v1/plugins", params={"service": service} if service else None)
        _raise_for(response)
        body = response.json()
        return PluginInventory(
            entries=tuple(PluginEntry(entry_id=str(item.get("entryId") or ""), module=str(item.get("moduleName") or ""),
                                      enabled=item.get("enabled") is True, phase=item.get("fiberPhase"),
                                      diagnostic=str(item.get("diagnostic") or ""))
                          for item in body.get("entries") or [] if isinstance(item, dict)),
            tools=tuple(str(name) for name in body.get("tools") or []),
            methods=tuple(str(name) for name in body["methods"]) if isinstance(body.get("methods"), list) else None)

    # ---- 定时任务：宿主 multi-user/schedule-admin.mjs ----

    async def schedules(self, owner: ImOwner) -> tuple[ScheduleTask, ...]:
        response = await self._client.get("/v1/schedules", params=_owner_body(owner))
        _raise_for(response)
        return tuple(_schedule_task(item) for item in response.json().get("items") or [] if isinstance(item, dict))

    async def schedule_run(self, owner: ImOwner, task_id: str) -> ScheduleTask:
        response = await self._client.post(f"/v1/schedules/{_segment(task_id)}/run", json={"owner": _owner_body(owner)},
                                           extensions={"starts_work": True})
        _raise_for(response)
        return _schedule_task(response.json())

    async def schedule_set_active(self, owner: ImOwner, task_id: str, active: bool) -> ScheduleTask:
        action = "resume" if active else "pause"
        response = await self._client.post(f"/v1/schedules/{_segment(task_id)}/{action}",
                                           json={"owner": _owner_body(owner)}, extensions={"starts_work": active})
        _raise_for(response)
        return _schedule_task(response.json())

    async def schedule_delete(self, owner: ImOwner, task_id: str) -> None:
        _raise_for(await self._client.delete(f"/v1/schedules/{_segment(task_id)}", params=_owner_body(owner)))

    # ---- 个人助理（官方 IM）的机器人：宿主 multi-user/im-admin.mjs ----

    async def im_start_provision(self, owner: ImOwner, label: str) -> ImProvision:
        response = await self._client.post("/v1/im/provisions", extensions={"starts_work": True}, json={
            "owner": {"workspaceId": owner.workspace_id, "userId": owner.user_id}, "label": label})
        _raise_for(response)
        return _provision(response.json())

    async def im_create_bot(self, owner: ImOwner, label: str, app_id: str, secret: str) -> tuple[ImBot, ImBinding]:
        response = await self._client.post("/v1/im/bots", extensions={"starts_work": True}, json={
            "owner": {"workspaceId": owner.workspace_id, "userId": owner.user_id}, "label": label, "appId": app_id,
            "secret": secret})
        _raise_for(response)
        body = response.json()
        return _im_bot(body["bot"]), _binding(body["binding"])

    async def im_issue_binding(self, bot_id: str) -> ImBinding:
        response = await self._client.post(f"/v1/im/bots/{_segment(bot_id)}/binding", extensions={"starts_work": True})
        _raise_for(response)
        return _binding(response.json())

    async def im_provision(self, provision_id: str) -> ImProvision:
        response = await self._client.get(f"/v1/im/provisions/{_segment(provision_id)}")
        _raise_for(response)
        return _provision(response.json())

    async def im_cancel_provision(self, provision_id: str) -> None:
        _raise_for(await self._client.delete(f"/v1/im/provisions/{_segment(provision_id)}"))

    async def im_bots(self, workspace_id: str, user_id: str | None = None) -> tuple[ImBot, ...]:
        params = {"workspaceId": workspace_id, **({} if user_id is None else {"userId": user_id})}
        response = await self._client.get("/v1/im/bots", params=params)
        _raise_for(response)
        return tuple(_im_bot(item) for item in response.json())

    async def im_bot(self, bot_id: str) -> ImBot:
        response = await self._client.get(f"/v1/im/bots/{_segment(bot_id)}")
        _raise_for(response)
        return _im_bot(response.json())

    async def im_check(self, bot_id: str) -> ImReadiness:
        # 官方检查要连飞书读应用版本，给足时间
        response = await self._client.get(f"/v1/im/bots/{_segment(bot_id)}/check", timeout=CONTROL_TIMEOUT)
        _raise_for(response)
        body = response.json()
        return ImReadiness(kind=body["kind"], error=body.get("error"), issues=tuple(
            ImIssue(code=str(item.get("code") or ""), message=str(item.get("message") or ""),
                    items=tuple(str(i) for i in item.get("items") or ()), url=item.get("url"))
            for item in body.get("issues") or () if isinstance(item, dict)))

    async def im_set_enabled(self, bot_id: str, enabled: bool) -> ImBot:
        response = await self._client.patch(f"/v1/im/bots/{_segment(bot_id)}", json={"enabled": enabled},
                                            extensions={"starts_work": enabled})
        _raise_for(response)
        return _im_bot(response.json())

    async def im_remove(self, bot_id: str) -> None:
        _raise_for(await self._client.delete(f"/v1/im/bots/{_segment(bot_id)}"))

    async def commands(self, session_id: str) -> tuple[HostCommand, ...]:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/commands")
        _raise_for(response)
        return parse_commands(response.json())

    async def run_command(self, session_id: str, line: str) -> CommandOutcome:
        response = await self._client.post(f"/v1/sessions/{_segment(session_id)}/commands", json={"line": line},
                                           timeout=COMMAND_TIMEOUT, extensions={"starts_work": True})
        _raise_for(response)
        return parse_command_outcome(response.json())

    async def call_plugin_page(self, call: PluginPageCall) -> PluginPageResult:
        response = await self._client.post("/v1/plugin-remote", extensions={"starts_work": True}, timeout=PLUGIN_TOOL_TIMEOUT, json={
            "plugin": {"name": call.plugin.name, "digest": call.plugin.digest}, "method": call.method,
            "args": list(call.args), "owner": _owner_body(call.owner), "token": call.token})
        _raise_for(response)
        body = response.json()
        return PluginPageResult(value=body.get("value"), error=body.get("error"))

    async def goal_armed(self, session_id: str) -> bool:
        response = await self._client.get(f"/v1/sessions/{_segment(session_id)}/goal")
        _raise_for(response)
        goal = response.json().get("goal")
        return isinstance(goal, dict) and goal.get("armed") is True

    async def subscribe(self, session_id: str, *, positions: Mapping[str, int] | None = None) -> AsyncIterator[KernelEvent]:
        params = [("after", f"{source}:{seq}") for source, seq in (positions or {}).items()]
        path = f"/v1/sessions/{_segment(session_id)}/events"
        async with self._stream_client.stream("GET", path, params=params) as response:
            if not response.is_success:
                await response.aread()
                _raise_for(response)
            async for line in response.aiter_lines():
                frame = parse_frame(line)
                if frame is not None:
                    yield frame

