"""执行命令时要带上的技能凭据（做法见 env.py）。

三处用：
- 云端对话的沙箱（for_sandbox）：知道发往哪些域名的凭据只给占位符（按空间、会话、技能、变量名派生，每段会话不同），
  真值由出网代理往绑定的域名代填（egress）；只能进环境变量的凭据（后备）只给这段会话加载过的技能，注入真值。这些放进会话沙箱的
  守护进程（sandbox/environment_pipe.py），命令输出不经过业务服务，不打码（12-16 定）。
  凭据生效范围是这段会话能用的全部技能（12-07 定：模型本来就能随时加载清单里的任何技能，「加载过」挡不住什么），
  后备的仍按加载过；
- 出网代理（egress）：按会话给出占位符、真值、允许发往的域名；
- 用户电脑上的本机会话（for_device）：由本机宿主来取、加进本机命令。本机只给个人技能的值：企业技能、空间技能的值是管理员
  填的（公司的凭据），下发到用户电脑上用户就能读到原文，所以不出服务器；这类技能在本机会话的技能清单里注明用不了（internal_api）。
  for_exec 是同一份「按加载过的技能取真值」，不分代填与后备，只给本机会话的老接口与测试用。
"""

import hashlib
import hmac
from dataclasses import dataclass

from sqlalchemy import select

from ..access.rls import set_workspace
from ..access.workspaces import PLATFORM_WORKSPACE_ID
from .catalog import SkillCatalog
from .env import EnvBox
from .manifest import ENV_NAME, INJECT_PROXY, RESERVED_ENV
from .models import Skill
from .views import CatalogEntry

PERSONAL = "personal"
PLACEHOLDER_PREFIX = "kwph_"


@dataclass(frozen=True)
class EgressSecret:
    """出网代理要的一条：占位符出现在发往这些域名的请求里时换成真值。"""

    name: str
    placeholder: str
    value: str
    hosts: tuple[str, ...]


class SkillEnvironment:
    """执行命令时要带上的环境变量。placeholder_key 由部署主密钥派生，同一会话在各副本、各次连接上占位符一样。"""

    def __init__(self, sessionmaker, catalog: SkillCatalog, box: EnvBox, placeholder_key: bytes = b"") -> None:
        self._sessionmaker = sessionmaker
        self._catalog = catalog
        self._box = box
        self._placeholder_key = placeholder_key

    def placeholder(self, workspace_id: str, session_id: str, skill_id: str, name: str) -> str:
        message = f"{workspace_id}\x00{session_id}\x00{skill_id}\x00{name}".encode()
        return PLACEHOLDER_PREFIX + hmac.new(self._placeholder_key, message, hashlib.sha256).hexdigest()[:24]

    async def for_sandbox(self, workspace_id: str, user_id: str, session_id: str, loaded: list[str]) -> dict[str, str]:
        """会话沙箱里命令的环境变量：代填的给占位符，后备的给加载过的技能的真值。"""
        env: dict[str, str] = {}
        for entry, secrets, name, inject, _ in await self._credentials(workspace_id, user_id, session_id):
            if name in env:  # 清单顺序就是上层在前，同名时上层的赢
                continue
            if inject == INJECT_PROXY:
                env[name] = self.placeholder(workspace_id, session_id, entry.skill_id, name)
            elif entry.name in loaded:
                env[name] = secrets[name]
        return env

    async def egress(self, workspace_id: str, user_id: str, session_id: str) -> tuple[EgressSecret, ...]:
        found: dict[str, EgressSecret] = {}
        for entry, secrets, name, inject, hosts in await self._credentials(workspace_id, user_id, session_id):
            if name in found or inject != INJECT_PROXY:
                continue
            found[name] = EgressSecret(name=name, placeholder=self.placeholder(workspace_id, session_id, entry.skill_id, name),
                                       value=secrets[name], hosts=hosts)
        return tuple(found.values())

    async def for_exec(self, workspace_id: str, user_id: str, session_id: str, loaded: list[str]) -> dict[str, str]:
        return await self._values(workspace_id, user_id, session_id, loaded, personal_only=False)

    async def for_device(self, workspace_id: str, user_id: str, session_id: str, loaded: list[str]) -> dict[str, str]:
        """本机会话要的：只给个人技能的值（理由见模块说明）。"""
        return await self._values(workspace_id, user_id, session_id, loaded, personal_only=True)

    async def _values(self, workspace_id: str, user_id: str, session_id: str, loaded: list[str], *,
                      personal_only: bool) -> dict[str, str]:
        wanted = set(loaded)
        values: dict[str, str] = {}
        for entry, secrets, name, _, _ in await self._credentials(workspace_id, user_id, session_id):
            if entry.name in wanted and (not personal_only or entry.scope == PERSONAL):
                values.setdefault(name, secrets[name])
        return values

    async def _credentials(self, workspace_id: str, user_id: str, session_id: str
                           ) -> list[tuple[CatalogEntry, dict[str, str], str, str, tuple[str, ...]]]:
        """这段会话能用的技能里填了值的凭据：(技能, 它的值, 名字, 注入方式, 域名)，按清单顺序（上层在前）。"""
        named = await self._catalog.named_in(workspace_id, session_id)
        entries = [e for e in await self._catalog.for_session(workspace_id, user_id, named=named) if e.env_rules]
        if not entries:
            return []
        rows = {**await self._rows(PLATFORM_WORKSPACE_ID, [e.skill_id for e in entries if e.scope == "platform"]),
                **await self._rows(workspace_id, [e.skill_id for e in entries if e.scope != "platform"])}
        found = []
        for entry in entries:
            row = rows.get(entry.skill_id)
            secrets = self._box.read(row) if row is not None else {}
            for name, inject, hosts in entry.env_rules:
                if name in secrets and name not in RESERVED_ENV and ENV_NAME.match(name):
                    found.append((entry, secrets, name, inject, hosts))
        return found

    async def _rows(self, workspace_id: str, ids: list[str]) -> dict[str, Skill]:
        if not ids:
            return {}
        async with self._sessionmaker() as session, session.begin():
            await set_workspace(session, workspace_id)
            rows = (await session.scalars(select(Skill).where(Skill.workspace_id == workspace_id,
                                                              Skill.id.in_(ids)))).all()
        return {row.id: row for row in rows}
