"""技能的环境变量：谁管这一层谁填值，技能在会话里加载以后，它跑的命令才带上这些值。

- 谁填：企业技能系统管理员、空间技能对它有 owner 的人（空间管理员）、个人技能本人，只在本人的会话里用；
- 存法：{名字: 值} 加密成一段存在技能上（AES-256-GCM，附加数据绑定空间与技能 id，挪到别的行解不开），只写不读，
  接口只给已经填了哪些名字。只能填技能声明过的名字；值跟着技能走，换版本不丢；复制到上一层时不带；
- 注入：宿主连会话沙箱的守护进程时报上这个会话加载过哪些技能，业务服务按此刻的会话清单核对（不在清单里的不认），取这些技能
  声明的变量的值放进守护进程的环境变量，它跑的命令自然继承；同名时上层技能的优先。宿主里不经手这些值（DSH 里不放密钥）；
- 命令输出不经过业务服务，不打码（12-16 定，只留一条路）：模型 echo、printenv 看得到原文。要凭据不进容器就开出网代理。
- 出网代理代填（v0.1.6，sandbox/egress/）：知道发往哪些域名的凭据（技能作者写的 hosts=，
  或管理员填的）不再进容器，容器里只有按会话派生的占位符，出网代理往绑定的域名代填真值；上面「注入真值」只留给
  只能进环境变量的（inject=env）和谁都没写域名的（后备）。
"""

import json
from collections.abc import Mapping, Sequence
from typing import Any

from ..knowledge.crypto import SecretBox, SecretError
from .errors import PackageInvalid
from .manifest import INJECT_ENV, INJECT_PROXY, parse_hosts
from .models import Skill

PURPOSE = "skill-env-secret"
MAX_VALUE = 4096


def declared(row: Skill) -> set[str]:
    """草稿与发布版本里声明过的变量名（草稿里新加的也能先填好）。"""
    return {str(spec.get("name")) for manifest in (row.draft_manifest, row.published_manifest or {})
            for spec in manifest.get("env", ()) if spec.get("name")}


class EnvBox:
    def __init__(self, box: SecretBox) -> None:
        self._box = box

    @classmethod
    def from_master_key(cls, master_key: str) -> "EnvBox":
        return cls(SecretBox.from_master_key(master_key, PURPOSE))

    @staticmethod
    def _context(row: Skill) -> str:
        return f"skill_env:{row.workspace_id}:{row.id}"

    def read(self, row: Skill) -> dict[str, str]:
        if not row.env_ciphertext:
            return {}
        try:
            values = json.loads(self._box.open(row.env_ciphertext, context=self._context(row)))
        except (SecretError, ValueError):
            return {}  # 换了主密钥或被改过：当作没填，重新填一次就好
        return {str(k): str(v) for k, v in values.items()} if isinstance(values, dict) else {}

    def write(self, row: Skill, values: dict[str, str]) -> None:
        row.env_ciphertext = self._box.seal(json.dumps(values, ensure_ascii=False), context=self._context(row)) \
            if values else None
        row.env_filled = sorted(values)

    def change(self, row: Skill, changes: dict[str, Any]) -> None:
        """changes：名字 → 新值（空串或 None 是清掉）。只能是技能声明过的名字。"""
        names = declared(row)
        unknown = [name for name in changes if name not in names]
        if unknown:
            raise PackageInvalid("env_undeclared", f"技能没有声明环境变量 {min(unknown)}", field="env")
        values = self.read(row)
        for name, value in changes.items():
            if value is None or value == "":
                values.pop(name, None)
                continue
            if not isinstance(value, str) or len(value) > MAX_VALUE or "\x00" in value:
                raise PackageInvalid("invalid_env_value", f"环境变量 {name} 的值不合法（最长 {MAX_VALUE} 个字符）",
                                     field="env")
            values[name] = value
        self.write(row, values)


def change_hosts(row: Skill, changes: Mapping[str, Sequence[str] | None]) -> None:
    """管理员填的「允许发往」域名：名字 → 域名列表，空列表或 None 是清掉（回到技能作者写的）。
    域名不是机密，明文存 env_hosts；只能填技能声明过、而且不是「只能进环境变量」的名字。"""
    specs = {str(spec.get("name")): spec for manifest in (row.draft_manifest, row.published_manifest or {})
             for spec in manifest.get("env", ()) if spec.get("name")}
    unknown = [name for name in changes if name not in specs]
    if unknown:
        raise PackageInvalid("env_undeclared", f"技能没有声明环境变量 {min(unknown)}", field="env")
    hosts = dict(row.env_hosts or {})
    for name, value in changes.items():
        if not value:
            hosts.pop(name, None)
            continue
        if specs[name].get("inject") == INJECT_ENV:
            raise PackageInvalid("invalid_env_hosts", f"{name} 只能进环境变量，不经出网代理，不用填域名", field="env")
        try:
            hosts[name] = list(parse_hosts(",".join(value)))
        except ValueError as error:
            raise PackageInvalid("invalid_env_hosts", f"{name} 的域名不合法：{error}", field="env") from None
    row.env_hosts = hosts or None


def injection(spec: dict[str, Any], row_hosts: dict[str, list[str]] | None) -> tuple[str, tuple[str, ...]]:
    """一个凭据怎么交给命令：(代理代填, 域名) 或 (进环境变量, ())。
    管理员填的域名优先，其次技能作者写的；声明了只能进环境变量的、或者谁都没写域名的（升级上来的老技能），走后备。"""
    if spec.get("inject") == INJECT_ENV:
        return INJECT_ENV, ()
    hosts = tuple((row_hosts or {}).get(str(spec.get("name")), ()) or spec.get("hosts", ()))
    return (INJECT_PROXY, hosts) if hosts else (INJECT_ENV, ())
