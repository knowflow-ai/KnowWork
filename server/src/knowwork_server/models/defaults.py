"""默认模型（2026-12-18）：系统管理员在「管理 → 模型」的模型表上方按用途选，不再靠别名约定（管理员看不出要起什么名字）。
- chat（对话默认）：宿主请求 default、新对话没选模型时落到它；输入框标的「默认」、没选模型那一轮的能力都跟着它
  （catalog._lookup）。没选、选的停用了（模型或厂商）就退回原来的自动规则，不让所有对话都失败；
- background（后台任务）：没人在旁边等的批量活（问数 AI 起草）声明要用它时换成它（conversations/background.py 的
  background_model）；没选或不能用时跟对话默认一样。评测这类要量「用户实际用的模型」的活不声明，照旧用对话默认。
按模型 id 记，改了别名照样认；模型删了这一行跟着删（外键级联），退回没选。改了和改模型一样走 _write：通知别的进程作废
快照、重推宿主的可选清单（宿主按它标默认）。
"""

from sqlalchemy import delete, select

from ..access.members import PLATFORM_WORKSPACE_ID
from .cache import CatalogSnapshot, ModelEntry, ProviderEntry
from .catalog import CHAT_DEFAULT, DEFAULT_ALIAS, ModelMixin, _lookup
from .errors import Invalid
from .schemas import ModelDefaultsUpdate
from .tables import ModelDefault

BACKGROUND_DEFAULT = "background"
PURPOSES = (CHAT_DEFAULT, BACKGROUND_DEFAULT)


def _background(snapshot: CatalogSnapshot) -> tuple[ModelEntry, ProviderEntry] | None:
    """后台任务选的、能用、又换得过去的那个：别名正好叫 default 的换不过去（请求名 default 落到的是对话默认），
    跟对话默认一样，算没选。"""
    found = snapshot.picked(BACKGROUND_DEFAULT)
    return None if found is None or found[0].alias == DEFAULT_ALIAS else found


class DefaultsMixin(ModelMixin):
    async def model_defaults(self, actor_id: str) -> dict[str, object]:
        """各用途选的模型 id（没选为 None；停用了的照样给出，页面上写「已停用」），以及 in_use：此刻实际落到的模型 id
        （没选或选的不能用时按退路算；一个能用的对话模型都没有时为 None），页面写「自动 · 某某」、给表格那一行挂标签。"""
        self._require_admin(actor_id)
        async with self._tx() as session:
            rows = (await session.scalars(select(ModelDefault))).all()
        picked = {row.purpose: row.model_id for row in rows}
        snapshot = await self._snapshot.get()
        chat = _lookup(snapshot, DEFAULT_ALIAS)
        chat_id = chat[0].id if chat is not None and chat[0].enabled and chat[1].enabled else None
        background = _background(snapshot)
        return {**{purpose: picked.get(purpose) for purpose in PURPOSES},
                "in_use": {CHAT_DEFAULT: chat_id,
                           BACKGROUND_DEFAULT: background[0].id if background is not None else chat_id}}

    async def set_model_defaults(self, actor_id: str, body: ModelDefaultsUpdate) -> dict[str, object]:
        """只改带了的那几项；只能选对话模型（停用的也能选，用的时候不算）。"""
        self._require_admin(actor_id)
        changes = {purpose: getattr(body, purpose) for purpose in PURPOSES if purpose in body.model_fields_set}
        async with self._write() as session:
            for purpose, model_id in changes.items():
                await session.execute(delete(ModelDefault).where(ModelDefault.purpose == purpose))
                if model_id is None:
                    continue
                model = await self._model(session, model_id)
                if "chat" not in (model.capabilities or ()):
                    raise Invalid(f"「{model.alias}」不是对话模型，不能当默认模型")
                session.add(ModelDefault(workspace_id=PLATFORM_WORKSPACE_ID, purpose=purpose, model_id=model.id))
        return await self.model_defaults(actor_id)

    async def background_model(self) -> str | None:
        """后台任务模型的别名：选了且能用才给，否则 None（跟对话默认一样，不换）。"""
        found = _background(await self._snapshot.get())
        return None if found is None else found[0].alias
