"""搜索本人的对话（侧栏的搜索，照 ChatGPT）：按标题、每一轮用户问的话和回答的正文找，最近有动静的在前，每个对话一条，
带一小段命中的原话（前后各留一点上下文），界面里把命中的词标出来。

问的话和回答都在每轮汇总里（run_summary 的 question、answer），回答只留最后一条的文字，中间的过程说明、思考、工具结果不搜。
一个对话里命中几轮的取最近一轮，同一轮里问的话优先。只有标题命中的，片段为空。
"""

import re
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import and_, or_, select, true
from sqlalchemy.ext.asyncio import async_sessionmaker

from .models import Conversation, RunSummary

MAX_RESULTS = 20
MAX_QUERY = 100
CONTEXT = 24  # 片段里命中处前后各留几个字
MAX_ANSWER = 20_000  # 一条回答最多留多少字可搜
# 回答里只给渲染用的记号：图片占位、链接与图片（留文字）、出处编号、加粗与代码、标题与引用
MARKS = ((re.compile(r"\[IMG:[^\]]*\]"), ""), (re.compile(r"!?\[([^\]]*)\]\([^)]*\)"), r"\1"), (re.compile(r"\[\d{1,4}\]"), ""),
         (re.compile(r"\*\*|`"), ""), (re.compile(r"^\s*(#{1,6}|>)\s+", re.MULTILINE), ""), (re.compile(r"\|"), " "))


@dataclass(frozen=True)
class SearchHit:
    conversation: Conversation
    snippet: str  # 命中的那句问话或回答的一段；只有标题命中时为空
    field: str  # 片段出自哪里：title（只有标题命中）| prompt（问的话）| response（回答）


def searchable(markdown: str) -> str:
    """回答存成可搜的文字：去掉记号（「差旅**报销**」搜「差旅报销」要搜得到），空白压成一个空格。迁移 0085 回填旧对话用同样的规则。"""
    text = markdown.replace("\x00", "")
    for pattern, kept in MARKS:
        text = pattern.sub(kept, text)
    return " ".join(text.split())[:MAX_ANSWER]


def _like(text: str) -> str:
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def snippet(text: str, query: str, context: int = CONTEXT) -> str:
    """命中处前后各留 context 个字，截掉的地方加省略号；空白压成一个空格。"""
    flat = " ".join(text.split())
    at = flat.lower().find(query.lower())
    if at < 0:
        return flat[:context * 2]
    start, end = max(0, at - context), min(len(flat), at + len(query) + context)
    return f"{'…' if start else ''}{flat[start:end]}{'…' if end < len(flat) else ''}"


async def search_conversations(sessionmaker: async_sessionmaker, *, workspace_id: str, user_id: str,
                               query: str) -> tuple[SearchHit, ...]:
    text = " ".join(query.split())[:MAX_QUERY]
    if not text:
        return ()
    pattern = _like(text)
    asked = RunSummary.question.ilike(pattern, escape="\\")
    # 每个对话只取最近命中的一轮：命中轮数很多的对话不会把别的对话挤出去
    turn = (select(RunSummary.question, RunSummary.answer, asked.label("asked"))
            .where(RunSummary.conversation_id == Conversation.id,
                   or_(asked, RunSummary.answer.ilike(pattern, escape="\\")))
            .order_by(RunSummary.turn.desc()).limit(1).lateral("hit"))
    async with sessionmaker() as session:
        rows = (await session.execute(
            select(Conversation, turn.c.question, turn.c.answer, turn.c.asked)
            .outerjoin(turn, true())
            .where(Conversation.workspace_id == workspace_id, Conversation.user_id == user_id,
                   Conversation.background.is_(False),
                   or_(Conversation.title.ilike(pattern, escape="\\"), turn.c.asked.is_not(None)))
            .order_by(Conversation.updated_at.desc(), Conversation.id.desc())
            .limit(MAX_RESULTS))).all()
    return tuple(_hit(conversation, question, answer, asked, text) for conversation, question, answer, asked in rows)


def _hit(conversation: Conversation, question: str | None, answer: str | None, asked: bool | None, text: str) -> SearchHit:
    if asked is None:
        return SearchHit(conversation, "", "title")
    return SearchHit(conversation, snippet((question if asked else answer) or "", text), "prompt" if asked else "response")


TURN_CONTEXT = 120  # 给模型的片段比侧栏长：要看得出是不是它要找的那次


@dataclass(frozen=True)
class PastTurn:
    """给模型看的一条：一段对话里最近命中的那一轮。answer 是回答里命中处的片段（没命中词时是开头一段）。"""

    conversation_id: str
    title: str
    turn: int
    at: datetime
    question: str
    answer: str


async def find_turns(sessionmaker: async_sessionmaker, *, workspace_id: str, user_id: str, words: tuple[str, ...],
                     since: datetime | None, until: datetime | None, without: str, limit: int) -> tuple[PastTurn, ...]:
    """本人的对话里，标题、问的话、回答合起来含有全部 words 的轮次，每段对话取最近的一轮，按时间新的在前；不给 words 只按时间列。
    without 是正在聊的这一段（不算以前的）。模型一次给几个词，所以不像侧栏那样整句匹配。"""
    text = Conversation.title + " " + RunSummary.question + " " + RunSummary.answer
    match = [text.ilike(_like(word), escape="\\") for word in words]
    latest = (select(Conversation.id, Conversation.title, RunSummary.turn, RunSummary.started_at, RunSummary.question,
                     RunSummary.answer)
              .join(RunSummary, RunSummary.conversation_id == Conversation.id)
              .where(and_(Conversation.workspace_id == workspace_id, Conversation.user_id == user_id,
                          Conversation.background.is_(False), Conversation.id != without, *match,
                          *([RunSummary.started_at >= since] if since else []),
                          *([RunSummary.started_at < until] if until else [])))
              .distinct(Conversation.id).order_by(Conversation.id, RunSummary.turn.desc()).subquery())
    async with sessionmaker() as session:
        rows = (await session.execute(select(latest).order_by(latest.c.started_at.desc()).limit(limit))).all()
    return tuple(PastTurn(row.id, row.title, row.turn, row.started_at, snippet(row.question, _hit_word(row.question, words),
                                                                              TURN_CONTEXT),
                          snippet(row.answer, _hit_word(row.answer, words), TURN_CONTEXT)) for row in rows)


def _hit_word(text: str, words: tuple[str, ...]) -> str:
    """片段围着哪个词取：这段里出现了的第一个；都没有就给空（取开头）。"""
    return next((word for word in words if word.lower() in text.lower()), "")
