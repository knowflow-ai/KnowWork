"""单元测试用的内核替身：按脚本回放订阅，记录调用。"""

import asyncio

from knowwork_server.kernel.contract import (
    CancelResult,
    KernelEvent,
    OpenedSession,
    PendingApproval,
    PendingQuestion,
    Question,
    QuestionOption,
)

HOLD = object()  # 保持连接不再发帧，直到被取消


def frame(cursor: int, kind: str = "session/event", data=None, *, epoch: str = "host", time: int = 1) -> KernelEvent:
    return KernelEvent(epoch=epoch, cursor=cursor, kind=kind, time=time, data=data)


def session_event(cursor: int, type_: str, data=None, *, epoch: str = "host") -> KernelEvent:
    return frame(cursor, "session/event", {"type": type_, "seq": cursor, "time": 1, "data": data or {}}, epoch=epoch)


def host_header(session_id: str) -> dict:
    """宿主开会话时报回的官方会话头（替身里的样子）"""
    return {"version": 4, "id": session_id, "createdAt": 1, "cwd": f"/sessions/{session_id}", "isSeeded": False,
            "agentPreset": "kw-none"}


def status(cursor: int, value: str) -> KernelEvent:
    """Agent 状态：宿主给的是进程内的帧（来源 live、不带序号、不落库）。cursor 只为调用处写得顺，不用"""
    return frame(0, "agent/status", {"status": value}, epoch="live")


def instance(value: str) -> KernelEvent:
    """事件流开头宿主给的实例号（进程内的帧）"""
    return frame(0, "host/instance", {"instance": value}, epoch="live")


class FakeKernel:
    def __init__(self, subscriptions=None) -> None:
        # 每次 subscribe 取出一个脚本；脚本是帧 / 异常 / HOLD 组成的列表，用完即正常结束本次订阅
        self.subscriptions: list[list] = list(subscriptions or [])
        self.subscribe_calls: list[tuple[int, str | None]] = []
        self.opened: list = []
        self.retitled: list = []
        self.sent: list = []
        self.open_effects: list = []  # 依次作用于 open_session：异常则抛出
        self.restored: list[tuple[str, dict, list]] = []  # restore_log 收到的（会话、会话头、事件）
        self.restore_effects: list = []  # 依次作用于 restore_log：异常则抛出
        self.send_effects: list = []  # 依次作用于 send：异常则抛出
        self.rotated: list[str] = []
        self.tool_rotations: list[tuple[str, str]] = []
        self.skill_rotations: list[tuple[str, str]] = []
        self.disposed: list[str] = []
        self.dispose_effects: list = []
        self.tool_rotation_effects: list = []  # 依次作用于 rotate_tool_credential：异常则抛出
        self.cancelled: list[str] = []
        self.answered: list[tuple[str, str, object]] = []
        self.answer_effects: list = []  # 依次作用于 answer_question：异常则抛出
        self.plugin_tool_effects: list = []  # 依次作用于 call_plugin_tool：异常则抛出
        self.plugin_calls: list[tuple] = []
        self.goals_armed: dict[str, bool | BaseException] = {}  # 各会话目标的自动续跑开着没有；异常则抛出

    async def subscribe(self, session_id, *, positions=None):
        self.subscribe_calls.append(dict(positions or {}))
        script = self.subscriptions.pop(0) if self.subscriptions else [HOLD]
        for item in script:
            if item is HOLD:
                await asyncio.Event().wait()
            elif isinstance(item, BaseException):
                raise item
            else:
                yield item

    async def open_session(self, spec):
        effect = self.open_effects.pop(0) if self.open_effects else None
        await asyncio.sleep(0)
        if isinstance(effect, BaseException):
            raise effect
        self.opened.append(spec)
        return OpenedSession(epoch="e1", header=host_header(spec.session_id))

    async def restore_log(self, session_id, header, events):
        effect = self.restore_effects.pop(0) if self.restore_effects else None
        received = [event async for event in events]
        if isinstance(effect, BaseException):
            raise effect
        self.restored.append((session_id, dict(header), received))
        return len(received)

    async def send(self, session_id, turn):
        effect = self.send_effects.pop(0) if self.send_effects else None
        await asyncio.sleep(0)
        if isinstance(effect, BaseException):
            raise effect
        self.sent.append(turn)
        return f"m{len(self.sent)}"

    async def cancel(self, session_id):
        self.cancelled.append(session_id)
        return CancelResult(settled=True, status="idle")

    async def retitle(self, session_id, title):
        self.retitled.append((session_id, title))

    async def dispose(self, session_id):
        effect = self.dispose_effects.pop(0) if self.dispose_effects else None
        self.disposed.append(session_id)
        if isinstance(effect, BaseException):
            raise effect

    async def pending_approvals(self, session_id):
        return [PendingApproval(id="a1", tool_name="t")]

    async def decide_approval(self, session_id, approval_id, allow):
        return None

    async def pending_questions(self, session_id):
        question = Question(id="fmt", question="格式？", options=(QuestionOption(label="PDF"),))
        return [PendingQuestion(id="call_1", state="open", questions=(question,))]

    async def call_plugin_tool(self, session_id, plugin, tool, arguments):
        effect = self.plugin_tool_effects.pop(0) if self.plugin_tool_effects else None
        await asyncio.sleep(0)
        if isinstance(effect, BaseException):
            raise effect
        self.plugin_calls.append((session_id, plugin, tool, arguments))
        from knowwork_server.kernel.contract import PluginToolResult
        return PluginToolResult(content=({"type": "text", "text": "ok"},))

    async def answer_question(self, session_id, question_id, answer):
        effect = self.answer_effects.pop(0) if self.answer_effects else None
        await asyncio.sleep(0)
        if isinstance(effect, BaseException):
            raise effect
        self.answered.append((session_id, question_id, answer))

    async def rotate_model_credential(self, token):
        self.rotated.append(token)

    async def rotate_tool_credential(self, session_id, token):
        effect = self.tool_rotation_effects.pop(0) if self.tool_rotation_effects else None
        if isinstance(effect, BaseException):
            raise effect
        self.tool_rotations.append((session_id, token))

    async def rotate_skill_credential(self, session_id, token):
        self.skill_rotations.append((session_id, token))

    async def bundled_skills(self):
        return ()

    async def commands(self, session_id):
        from knowwork_server.kernel.contract import HostCommand

        return (HostCommand(name="goal", description="Set or view the goal", hint="[<objective>]",
                            definition_id="@deepseek-ai/dsh-command-goal"),)

    async def goal_armed(self, session_id):
        value = self.goals_armed.get(session_id, False)
        if isinstance(value, BaseException):
            raise value
        return value

    async def run_command(self, session_id, line):
        from knowwork_server.kernel.contract import CommandOutcome, CommandUnknown

        if not line.startswith("/goal"):
            raise CommandUnknown("command_unknown", "没有这个命令", 404)
        self.commands_run = [*getattr(self, "commands_run", []), (session_id, line)]
        return CommandOutcome(command_id="cmd-1", kind="success", text="Goal set")


def token_actor(token: str, user_id: str = "dev-user", workspace_id: str = "default"):
    """测试用调用者依赖：固定令牌对应固定用户。生产装配用账号体系，见 app.py。"""
    from typing import Annotated

    from fastapi import Header, HTTPException

    from knowwork_server.conversations.api import Actor, bearer_matches

    async def dependency(authorization: Annotated[str | None, Header()] = None) -> Actor:
        if not bearer_matches(authorization, token):
            raise HTTPException(status_code=401, detail="未登录")
        return Actor(user_id=user_id, workspace_id=workspace_id)

    return dependency
