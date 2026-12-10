"""IM 消息带的图片和文件（channels/media.py）：按这次提问的附件处理，挂在回答它的人名下（渠道账号，或认出的人）；
文字和图片一起发的这一轮就带上；只发图片、文件的先收着、问想问什么，同一个对话位置的下一条提问带上，新会话命令丢掉；
下载失败、超过上限的说清楚，不影响别的；附件服务拒收的（格式不认）说原因；没有附件服务时照旧只收文字；
平台转换：企业微信的图片、文件、图文混排，飞书 SDK 归一后的资源，钉钉的图片、富文本、文件。"""

from dataclasses import dataclass, field
from types import SimpleNamespace

import pytest

from knowwork_server.attachments.service import AttachmentView, FileFailure, UploadResult
from knowwork_server.channels.dingtalk import content_of
from knowwork_server.channels.feishu import PLACEHOLDERS, media_of
from knowwork_server.channels.media import MIB, Inbox, default_name
from knowwork_server.channels.types import InboundMedia
from knowwork_server.channels.wecom import _media_of

from .conftest import FakeConnection, answer, make_channel
from .test_people import member_channel, person
from .test_people import message as member_message
from .test_service import message

pytestmark = pytest.mark.anyio
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16


@dataclass
class FakeAttachments:
    """附件服务的暂存：记下谁名下收了什么；扩展名不认的拒收。"""

    staged: list = field(default_factory=list)

    async def stage(self, workspace_id, user_id, files):
        items, failures = [], []
        for incoming in files:
            if "." not in (incoming.filename or ""):
                failures.append(FileFailure(incoming.filename or "", "unsupported", "格式不支持"))
                continue
            self.staged.append((user_id, incoming.filename, incoming.data))
            items.append(AttachmentView(id=f"att-{len(self.staged)}", filename=incoming.filename,
                                        input_name=incoming.filename, kind="png", size=len(incoming.data),
                                        status="staged", error_code=None, error_message=None, created_at=None))
        return UploadResult(items=tuple(items), failures=tuple(failures))


def with_media(msg, *media):
    return msg.__class__(**{**msg.__dict__, "media": tuple(media)})


@pytest.fixture
def attachments(env):
    found = FakeAttachments()
    env.channels.service._inbox = Inbox(found.stage, max_bytes=2 * MIB, max_files=3)
    return found


async def test_text_with_pictures_sends_them_as_attachments(env, attachments):
    channel = await make_channel(env, answer_mode="quick")
    env.conversations.scripts = [answer(1, "这是一张报销单。")]
    connection = FakeConnection(files={"img-1": (PNG, "")})
    picture = InboundMedia(kind="image", ref="img-1")
    await env.channels.service.handle(with_media(message(channel, "这张单子有问题吗"), picture), connection)
    # 不认人：挂在渠道账号名下；图片没名字，按内容起名
    assert [(user, name) for user, name, _ in attachments.staged] == [(channel.id, "图片.png")]
    assert env.conversations.attached == [("att-1",)]
    assert connection.streams[0].final == "这是一张报销单。" and connection.replies == []


async def test_files_alone_wait_for_the_next_question(env, attachments):
    channel = await make_channel(env, answer_mode="quick")
    env.conversations.scripts = [answer(1, "合同里没写违约金。"), answer(2, "第二问")]
    connection = FakeConnection(files={"f-1": (b"%PDF-1.7", "合同.pdf")})
    contract = InboundMedia(kind="file", name="合同.pdf", ref="f-1")
    await env.channels.service.handle(with_media(message(channel, "", msgid="m1"), contract), connection)
    assert connection.replies == ["收到了「合同.pdf」，想问什么？直接说就行。"]
    assert env.conversations.sent == []
    await env.channels.service.handle(message(channel, "有违约金吗"), connection)
    await env.channels.service.handle(message(channel, "那付款期限呢"), connection)
    assert env.conversations.attached == [("att-1",), ()]  # 只带一次


async def test_new_conversation_drops_what_was_held(env, attachments):
    channel = await make_channel(env, answer_mode="quick")
    env.conversations.scripts = [answer(1, "好")]
    connection = FakeConnection(files={"f-1": (b"%PDF-1.7", "合同.pdf")})
    await env.channels.service.handle(
        with_media(message(channel, "", msgid="m1"), InboundMedia(kind="file", name="合同.pdf", ref="f-1")), connection)
    await env.channels.service.handle(message(channel, "新会话"), connection)
    await env.channels.service.handle(message(channel, "你好"), connection)
    assert env.conversations.attached == [()]


async def test_problems_are_explained_and_the_rest_still_works(env, attachments):
    channel = await make_channel(env, answer_mode="quick")
    env.conversations.scripts = [answer(1, "看过了")]
    connection = FakeConnection(files={"ok": (PNG, "截图.png"), "odd": (b"xx", "说明")})
    media = (InboundMedia(kind="image", ref="ok"), InboundMedia(kind="file", name="大文件.zip", size=3 * MIB, ref="big"),
             InboundMedia(kind="file", ref="lost"), InboundMedia(kind="image", ref="ok"))
    await env.channels.service.handle(with_media(message(channel, "看看这些"), *media), connection)
    # 超过上限的不下载；下载失败的让他再发；一次最多 3 个
    assert connection.replies == ["「大文件.zip」超过 2 MiB 上限\n「文件」没有下载下来，请再发一次\n一次最多收 3 个，多出来的没有收"]
    assert env.conversations.attached == [("att-1",)]
    # 附件服务拒收的说原因
    await env.channels.service.handle(
        with_media(message(channel, "", msgid="m2"), InboundMedia(kind="file", name="说明", ref="odd")), connection)
    assert connection.replies[-1] == "「说明」格式不支持"


async def test_recognized_people_keep_the_files_in_their_own_name(env, attachments):
    channel = await member_channel(env)
    zhang = await person(env, "u-zhang", "zhangsan")
    env.conversations.scripts = [answer(1, "好")]
    connection = FakeConnection(files={"img": (PNG, "")})
    await env.channels.service.handle(
        with_media(member_message(channel, "这是什么"), InboundMedia(kind="image", ref="img")), connection)
    assert [user for user, _, _ in attachments.staged] == [zhang]


async def test_without_attachments_only_text_is_answered(env):
    channel = await make_channel(env, answer_mode="quick")
    connection = FakeConnection(files={"img": (PNG, "")})
    await env.channels.service.handle(
        with_media(message(channel, ""), InboundMedia(kind="image", ref="img")), connection)
    assert connection.replies == ["目前只能回答文字提问。"]


def test_default_names_follow_the_content():
    image = InboundMedia(kind="image")
    assert default_name(image, PNG, 0) == "图片.png"
    assert default_name(image, b"\xff\xd8\xff\xe0", 1) == "图片-2.jpg"
    assert default_name(InboundMedia(kind="file"), b"??", 0) == "文件"


def test_wecom_media():
    assert _media_of({"msgtype": "image", "image": {"url": "https://u/1", "aeskey": "k"}}) == (
        InboundMedia(kind="image"),)
    [found] = _media_of({"msgtype": "file", "file": {"url": "https://u/2", "aeskey": "k2"}})
    assert (found.kind, found.ref) == ("file", ("https://u/2", "k2"))
    mixed = {"msgtype": "mixed", "mixed": {"msg_item": [{"msgtype": "text", "text": {"content": "看下"}},
                                                         {"msgtype": "image", "image": {"url": "https://u/3"}}]}}
    assert [m.ref for m in _media_of(mixed)] == [("https://u/3", "")]
    assert _media_of({"msgtype": "text", "text": {"content": "hi"}}) == ()


def test_feishu_media():
    inbound = SimpleNamespace(resources=[
        SimpleNamespace(type="image", file_key="img_1", file_name=None),
        SimpleNamespace(type="file", file_key="file_1", file_name="周报.docx"),
        SimpleNamespace(type="audio", file_key="aud_1", file_name=None)])
    assert [(m.kind, m.name, m.ref) for m in media_of(inbound)] == [
        ("image", "", ("img_1", "image")), ("file", "周报.docx", ("file_1", "file"))]
    assert PLACEHOLDERS.sub("", "看下[image]这张") == "看下这张"


def test_dingtalk_media():
    from dingtalk_stream import ChatbotMessage

    def incoming(data):
        return ChatbotMessage.from_dict({"senderStaffId": "u1", "conversationType": "1", **data})

    picture = {"msgtype": "picture", "content": {"downloadCode": "dc-1"}}
    assert content_of(incoming(picture), picture)[1][0].ref == "dc-1"
    rich = {"msgtype": "richText", "content": {"richText": [{"text": "这张"}, {"downloadCode": "dc-2", "type": "picture"},
                                                              {"text": "对吗"}]}}
    text, media = content_of(incoming(rich), rich)
    assert (text, [m.ref for m in media]) == ("这张对吗", ["dc-2"])
    file = {"msgtype": "file", "content": {"downloadCode": "dc-3", "fileName": "合同.pdf"}}
    [found] = content_of(incoming(file), file)[1]
    assert (found.kind, found.name, found.ref) == ("file", "合同.pdf", "dc-3")
    plain = {"msgtype": "text", "text": {"content": "你好"}}
    assert content_of(incoming(plain), plain) == ("你好", ())


async def test_a_file_whose_size_was_not_reported_is_dropped_once_it_turns_out_too_large(env, attachments):
    """平台没告诉大小的（钉钉、企业微信多半不说），下载下来超限的马上丢掉、说原因，不交给附件服务。"""
    channel = await make_channel(env, answer_mode="quick")
    connection = FakeConnection(files={"big": (b"x" * (2 * MIB + 1), "大文件.zip")})
    await env.channels.service.handle(
        with_media(message(channel, "", msgid="m1"), InboundMedia(kind="file", ref="big")), connection)
    assert connection.replies == ["「大文件.zip」超过 2 MiB 上限"]
