"""跟着一轮的事件，得出 IM 里那一条消息的内容：收消息时跟着自己发的那一轮（service.py），主动推回时跟着宿主发起的
那一轮（push.py），两边同一份。"""

from dataclasses import dataclass, field

from ..conversations.replay import LIVE_TYPE, Outgoing
from . import progress
from .cards import has_details, render
from .render import clean


@dataclass
class Follower:
    """把一轮的事件变成 IM 里那一条消息的内容。

    一步说完的话要看它后面有没有调工具，才知道是过渡说明还是最终回答：调了工具就收进上方的进度块（只追加不替换），
    没调工具、这一轮就结束的就是回答。所以过程中显示「进度块 + 当前这一步的文字」，答完整条换成只有回答。"""

    run_id: str | None = None
    live: str = ""  # 当前这一步正在出的字
    pending: str = ""  # 当前这一步说完的话，还不知道是过渡说明还是回答
    pending_raw: str = ""  # 同上，没去掉引用与放图标记的原文
    last_message: str = ""  # 最近一条说完的话（没有回答时兜底用）
    last_raw: str = ""
    steps: list[str] = field(default_factory=list)
    cards: list[dict] = field(default_factory=list)  # 工具交给界面的卡片（tools/presentation.py），答完转成文字附上
    stuck: bool = False  # 这一轮停在等人（批准、追问）
    waiting: str = ""  # 等的是什么：approval / question
    waiting_id: str = ""  # 等的那次提问或审批的 id
    resume: bool = False  # 交回追问的回答后接着跟：同一轮接着跑没有 run.started，认第一个带轮次的事件

    def take(self, item: Outgoing) -> str | None:
        """吃进一个事件；这一轮结束时返回要回给用户的文字。"""
        payload = item.payload if isinstance(item.payload, dict) else {}
        if item.type == "run.started" and (self.run_id is None or self.resume):
            self.run_id, self.resume = payload.get("run_id"), False  # 问题到期过的，回答起的是新的一轮
            return None
        if self.run_id is None and self.resume:
            self.run_id = payload.get("run_id")
        if self.run_id is None or payload.get("run_id") != self.run_id:
            return None  # 上一轮剩下的，或别的轮次
        if item.type == LIVE_TYPE:
            self._live(payload)
        elif item.type == "item.completed" and payload.get("kind") == "message":
            data = payload.get("data") or {}
            if data.get("role") == "assistant" and data.get("text"):
                self.pending_raw = self.last_raw = str(data["text"])
                self.pending = self.last_message = clean(self.pending_raw)
                self.live = ""
        elif item.type == "item.completed" and payload.get("kind") == "tool":
            presentation = (payload.get("data") or {}).get("presentation")
            if isinstance(presentation, dict) and isinstance(presentation.get("cards"), list):
                self.cards.extend(card for card in presentation["cards"] if isinstance(card, dict))
        elif item.type == "item.started" and payload.get("kind") == "tool":
            data = payload.get("data") or {}
            # 调了工具：这一步说的话是过渡说明，收进进度；没说话的就记工具在做什么
            line = progress.one_line(self.pending) if self.pending else \
                progress.tool_line(str(data.get("name") or ""), data.get("arguments"))
            self.steps.append(line)
            self.pending, self.pending_raw, self.live = "", "", ""
        elif item.type == "run.waiting":
            self.stuck = True
            self.waiting_id = str(payload.get("item_id") or "")
            reason = (payload.get("data") or {}).get("reason")
            self.waiting = "approval" if reason == "approval" else "question"
            why = "需要人工确认才能继续，机器人这里做不了" if reason == "approval" else \
                "需要你补充信息，可以把问题说得更具体些再发一次"
            return f"{self.answer}\n\n（{why}）".strip()
        elif item.type == "run.completed":
            return self.answer or "这一轮没有生成回答。"
        elif item.type == "run.failed":
            data = payload.get("data") or {}
            reason = str(data.get("message") or "执行失败")
            if data.get("code") in ("content_blocked", "check_unavailable"):
                # 内容检查拦下：只回管理员写的提示，前面说了一半的话不发出去（同网页上收掉半截回答）
                return reason
            return f"{self.answer}\n\n（这一轮没有完成：{reason}）".strip()
        elif item.type == "run.cancelled":
            return f"{self.answer}\n\n（已停止）".strip()
        return None

    @property
    def answer(self) -> str:
        """最后要留下的回答：最后一步没调工具时说的话；最后一步也调了工具（没再说话就结束了）时用最近说的那句。"""
        return self.pending or self.last_message

    @property
    def answer_raw(self) -> str:
        return self.pending_raw or self.last_raw

    def _live(self, payload: dict) -> None:
        if payload.get("done"):
            return
        text, offset = str(payload.get("text") or ""), payload.get("offset")
        if offset == 0:
            self.live = text
        elif offset == len(self.live):
            self.live += text
        # 对不上说明中间漏了，等这一步的正式消息整段替换

    def shown(self) -> str:
        """过程中的样子：上方进度块，下方当前这一步的文字。"""
        current = clean(self.live) or self.pending
        return "\n\n".join(part for part in (progress.render(self.steps), current) if part)


def attached(text: str, cards: list[dict], link: str | None) -> str:
    """回答后面附上卡片的文字（cards.py）；卡片里有 IM 只给了一部分的（图、出处明细），认出的人再给网页链接。"""
    parts = [text, render(cards)]
    if link and has_details(cards):
        parts.append(f"（完整的结果、图表和出处在网页里看：{link}）")
    return "\n\n".join(part for part in parts if part)
