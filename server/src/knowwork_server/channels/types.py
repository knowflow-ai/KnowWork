"""渠道与平台无关的部分：入站消息、各平台要实现的回发能力。"""

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

ChatType = Literal["direct", "group"]
MediaKind = Literal["image", "file"]


@dataclass(frozen=True)
class InboundMedia:
    """消息里带的一张图片或一个文件。ref 是平台给的引用（企业微信的下载地址与密钥、飞书的 file_key、钉钉的
    downloadCode），下载交给这条消息所在的平台连接（Connection.download）。"""

    kind: MediaKind
    name: str = ""  # 平台给的文件名；图片多半没有，下载后按内容起名（media.py）
    size: int | None = None  # 平台事先告诉的大小：超过附件上限的不下载
    ref: Any = field(default=None, compare=False, repr=False)


@dataclass(frozen=True)
class IncomingMessage:
    """一条进来的消息，已经去掉群里开头的「@机器人」。raw 是平台原始帧，回复时平台适配器要用。"""

    channel_id: str
    workspace_id: str
    platform: str
    external_id: str  # 平台用户 id（企业微信 userid）
    chat_type: ChatType
    chat_id: str  # 群 id；私聊为空
    message_id: str
    text: str
    display_name: str = ""
    # 平台给的各种用户 ID，认人时按顺序对（identity/im_identities.py）：企业微信 userid；钉钉 userid；
    # 飞书 user_id、open_id、union_id。键名和组织同步存别名用的一致
    ids: Mapping[str, str] = field(default_factory=dict, compare=False)
    # 带的图片、文件（只发图片或文件时 text 为空）：按这次提问的附件处理，和网页上传附件同一条路（media.py）
    media: tuple[InboundMedia, ...] = field(default=(), compare=False)
    raw: Any = field(default=None, compare=False, repr=False)

    @property
    def session_key(self) -> str:
        """对话位置：私聊按人，群里按（群, 人），同一群里每人一个会话。"""
        if self.chat_type == "group":
            return f"group:{self.chat_id}:{self.external_id}"
        return f"dm:{self.external_id}"


@dataclass(frozen=True)
class Picture:
    """回答里的一张图（知识库里的图，已按渠道账号的权限取回）。答完时随最后一帧发出，排在回答后面。"""

    data: bytes = field(repr=False)
    mime: str  # image/png、image/jpeg 等
    caption: str = ""


class ReplyStream(Protocol):
    """一条可以反复替换内容的回复（企业微信的流式消息、飞书卡片）。update / finish 给的是到目前为止的全文。

    finish 带上回答里的图：各平台尽力发，发不了的（格式、大小不合平台要求）跳过，不影响文字。"""

    async def update(self, text: str) -> None: ...

    async def finish(self, text: str, pictures: Sequence[Picture] = ()) -> None: ...


class Connection(Protocol):
    """一个机器人连接（一个渠道）。"""

    async def reply(self, message: IncomingMessage, text: str) -> None: ...

    async def stream(self, message: IncomingMessage, placeholder: str) -> ReplyStream: ...

    async def push(self, message: IncomingMessage, text: str) -> None:
        """主动推一条（不挂在收到的哪一帧上）：私聊发给这个人（external_id），群里发到群（chat_id）。定时任务的结果、
        IM 里没等到的回答答完了，推回去（push.py）。"""
        ...

    async def download(self, message: IncomingMessage, media: InboundMedia, *,
                       limit: int | None = None) -> tuple[bytes, str]:
        """下载消息带的一张图片或一个文件，返回（内容，平台给的文件名，没有为空）。取不到抛异常。limit：边下边数、超过就停
        （返回的内容比 limit 长，调用方据此判超限），不让一个大文件整个进内存；平台 SDK 只给整份下载的不管它。"""
        ...


# 收到一条消息时调用；平台适配器只管把平台帧转成 IncomingMessage 交上来
MessageHandler = Callable[[IncomingMessage, Connection], Awaitable[None]]
# 连接状态变化时调用：connecting / connected / error（带原因）
StatusReporter = Callable[[str, str], Awaitable[None]]
