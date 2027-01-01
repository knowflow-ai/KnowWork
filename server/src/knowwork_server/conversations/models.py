"""会话与事件的持久化模型。第一阶段先只有默认工作空间，表结构从一开始就带 workspace_id。"""

from datetime import datetime

from sqlalchemy import BigInteger, Boolean, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ..db.base import Base


class Conversation(Base):
    __tablename__ = "conversation"
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(64), index=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    title: Mapped[str] = mapped_column(String(200), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    # 最近一次发消息或改名的时间，会话列表按它倒序
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)
    # 不进本人的「最近」和搜索（链接照样能打开）：后台会话（background.py，扩展在 worker 里替这个人发起的，例如评测
    # 逐题发问），和只在扩展页面里用的回答方式开的会话（例如扩展页面右栏里的对话，见 service.create）
    background: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # 现在这一轮是不是系统替本人发起的（quota.py 的 learning）：是的话用量只算空间、不算本人额度。每轮开始时按发起方核对，
    # 本人接着在同一段对话里发，就变回算他的
    space_usage: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # 从哪个渠道来的：IM 机器人认人时私聊的会话记在本人名下，「最近」里按 source（平台）打来源标记；网页上开的为空
    channel_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    source: Mapped[str] = mapped_column(String(16), default="", server_default="")
    # 会话预设（照官方 Agent 预设，例如造插件的创造模式）：新开时定、之后不改；由宿主的环境层登记，这里只记名字。
    # 会话预设（例如造插件的创造模式），开会话时带进合同。空的是普通对话
    preset: Mapped[str] = mapped_column(String(48), default="", server_default="")
    # 宿主的官方会话头（宿主开会话时报回来，conversations/host_log.py）：宿主的会话日志没了时随库里的事件写回。
    # 还没在宿主上开过的、设备上执行的对话为空
    host_header: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # 本人整理列表用的置顶、归档时间（左栏照官方 dsh-workspace），没有为空。归档时取消置顶、已归档的不能置顶（两者互斥，同官方）；
    # 都不算「最近有动静」，不碰 updated_at
    pinned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class RunEvent(Base):
    """宿主事件的持久副本，是界面回放的唯一来源。

    - seq 是会话内单调递增的序号，由事件泵在推送前分配（落库是批量异步的），
      主键 (conversation_id, seq) 同时就是回放用的复合索引；
    - data 是宿主原始帧的 data，完整保存；ui 是这一帧投影出的 events.v1 事件（可能为空列表）；
    - kind 为 kernel.invalid 表示这帧存不下或格式不对，只留占位；kernel.gap 表示宿主缓冲已丢帧。
    """

    __tablename__ = "run_event"
    __table_args__ = (UniqueConstraint("conversation_id", "host_epoch", "host_cursor"),)

    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversation.id", ondelete="CASCADE"), primary_key=True)
    seq: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    workspace_id: Mapped[str] = mapped_column(String(64))
    host_epoch: Mapped[str] = mapped_column(String(64))
    host_cursor: Mapped[int] = mapped_column(BigInteger)
    kind: Mapped[str] = mapped_column(String(64))
    data: Mapped[dict | list | None] = mapped_column(JSONB)
    ui: Mapped[list] = mapped_column(JSONB, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class RunSummary(Base):
    """每一轮的汇总：一轮一行，回合开始时插（进行中），结束时补齐（summaries.RunSummaries 写）。

    管理端「运行记录」的列表与按状态、提问人、有没有引用筛选都读它，不再每次从原始事件帧里现凑；点开一轮的详情
    照旧读原始帧。以后的问答大盘、知识库运营也从这里算。facts 是各模块补的事实（如 {"knowledge": {"searches": 2,
    "cited": 1}}），按模块名分开，回合结束时由各模块给出。"""

    __tablename__ = "run_summary"
    __table_args__ = (Index("ix_run_summary_workspace_started", "workspace_id", "started_at"),)

    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversation.id", ondelete="CASCADE"), primary_key=True)
    turn: Mapped[int] = mapped_column(Integer, primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(64))
    user_id: Mapped[str] = mapped_column(String(64))
    question: Mapped[str] = mapped_column(String(2000), default="")  # 用户这一轮亲自发的第一条消息
    status: Mapped[str] = mapped_column(String(16))  # running | completed | cancelled | failed
    end_reason: Mapped[str | None] = mapped_column(String(32))  # 宿主给的结束原因原文（completed、aborted、error……）
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    tools: Mapped[list] = mapped_column(JSONB, default=list)  # 这一轮调过的工具名，按第一次调用的先后
    facts: Mapped[dict] = mapped_column(JSONB, default=dict)
    # 这一轮停下来在等人：approval（审批）| input（提问）；不在等为空。侧栏「等你」读它（summaries.RunSummaries.projected 写）
    waiting: Mapped[str | None] = mapped_column(String(16), nullable=True)
    # 最后一条回答的文字，去掉了 Markdown 记号（search.searchable）：侧栏搜索用。可能很长，列表读汇总时不带出来
    answer: Mapped[str] = mapped_column(Text, default="", server_default="", deferred=True)


class ConversationRead(Base):
    """一段对话看到了哪一轮（侧栏的「没看过」，2026-12-11 起）：最近结束的一轮比 read_turn 新，或手动标了未读，就是没看过。
    照官方会话状态（dsh-client-ui-session-status）的已读记录：一轮结束（答完、失败、取消）就算有新的，打开对话看到了算已读，
    行菜单里能手动标未读。官方存在宿主内存里、重启就丢；这里存库，网页、桌面端、手机看到的是同一份。
    对话只归一个人，按对话一行；没有这一行按什么都没看过算（迁移给已有的对话补了一行，当时的都算看过）。"""

    __tablename__ = "conversation_read"

    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversation.id", ondelete="CASCADE"), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(64), index=True)
    read_turn: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    marked_unread: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())


class AnswerFeedback(Base):
    """对一轮回答的赞或踩（照 DSH 官方的消息反馈 dsh-message-feedback：评分、可选的分类与说明，只记录，不进模型上下文）。
    一轮一条，按会话与 run_id（events.v1 的 run-<轮次>）定位；再点一次已选的评分就撤回（删掉这一条）。
    运行记录按它筛被点踩的轮次。"""

    __tablename__ = "answer_feedback"

    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversation.id", ondelete="CASCADE"), primary_key=True)
    run_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    workspace_id: Mapped[str] = mapped_column(String(64), index=True)
    user_id: Mapped[str] = mapped_column(String(64))
    rating: Mapped[str] = mapped_column(String(8))           # like | dislike
    category: Mapped[str | None] = mapped_column(String(40))  # DSH 官方的固定分类之一，可以不选
    note: Mapped[str | None] = mapped_column(String(2000))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(),
                                                 onupdate=func.now())


class ConversationRequest(Base):
    """先提交请求占位，宿主明确返回后才保存回执。正文和用户回答只算摘要。"""

    __tablename__ = "conversation_request"
    workspace_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversation.id", ondelete="CASCADE"), primary_key=True)
    request_key: Mapped[str] = mapped_column(String(128), primary_key=True)
    digest: Mapped[str] = mapped_column(String(64))
    operation: Mapped[str] = mapped_column(String(32))
    response: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
