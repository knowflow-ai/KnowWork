"""权限从哪来（2026-12-11 起，资源授权页的「查权限」「按资源」「按人」）。

原来授权页只有一张授权表，管理员要自己在脑子里拼「这个人在哪个部门、部门授了哪个目录、目录里有哪个库」，答不了
「某人能不能编辑某个库、为什么」。这里照 Casbin 官方的隐式权限（get_implicit_permissions_for_user：这个人所属主体上的
全部规则）列出原因，用和判定器同一个 key_match 挑出覆盖资源的规则（精确、类型:*、*、前缀*），再加上资源各级上级
（目录）上的规则，结论和 check() 一致。空间角色自带的默认权限标 default（授权页撤销不了，要改角色）。
"""

from dataclasses import dataclass

from casbin.util import key_match

from . import rules as R
from .core import AccessCore
from .vocab import ACTION_RANK, Action, Resource, validate_id


@dataclass(frozen=True)
class Reason:
    subject: str          # 规则授给的主体：user:、role:、dept:、org:、group:
    resource: str         # 规则里的资源：这个资源本身、通配，或上级目录
    action: str
    via: str | None       # 经哪一级上级（目录）覆盖下来的；直接覆盖为 None
    default: bool         # 空间角色自带的默认权限


@dataclass(frozen=True)
class Explanation:
    level: str | None     # 有的最高一档（use / edit / owner），没有为 None
    system_admin: bool    # 系统管理员什么都能做，不看规则
    reasons: tuple[Reason, ...]


def _covering(rows: tuple[tuple[str, str, str], ...], target: str, via: str | None,
              defaults: frozenset[tuple[str, str, str]]) -> list[Reason]:
    return [Reason(sub, obj, act, via, (sub, obj, act) in defaults) for sub, obj, act in rows if key_match(target, obj)]


def _highest(reasons: tuple[Reason, ...]) -> str | None:
    ranked = [r.action for r in reasons if r.action in ACTION_RANK]
    return max(ranked, key=lambda a: ACTION_RANK[a]) if ranked else None


class ExplainMixin(AccessCore):
    def _defaults(self, workspace_id: str) -> frozenset[tuple[str, str, str]]:
        return frozenset((r.values[0], r.values[2], r.values[3]) for r in R.default_role_policies(workspace_id))

    def _target(self, resource: str) -> str:
        return Resource.parse(resource, allow_wildcard=False, types=self.resource_types).key

    def _on(self, workspace_id: str, rows: tuple[tuple[str, str, str], ...], obj: str) -> tuple[Reason, ...]:
        """覆盖 obj 的规则：先是 obj 本身上的，再按上级从近到远。同一条规则只算一次（通配可能同时覆盖资源和目录）"""
        defaults = self._defaults(workspace_id)
        found = _covering(rows, obj, None, defaults)
        for upper in self._ancestors(workspace_id, obj):
            found += _covering(rows, upper, upper, defaults)
        unique: dict[tuple[str, str, str], Reason] = {}
        for reason in found:
            unique.setdefault((reason.subject, reason.resource, reason.action), reason)
        return tuple(unique.values())

    async def _member_of(self, workspace_id: str, user_id: str) -> None:
        validate_id(user_id, "user_id")
        async with self._read(workspace_id) as session:
            await self._member(session, workspace_id, user_id)

    async def explain(self, actor_id: str, workspace_id: str, user_id: str, resource: str) -> Explanation:
        """某人对某个资源有哪一档、为什么（查权限）"""
        self._require(actor_id, workspace_id, Action.EDIT)
        obj = self._target(resource)
        await self._member_of(workspace_id, user_id)
        rows = self._engine.permissions(workspace_id, self._engine.subjects(user_id, workspace_id))
        reasons = self._on(workspace_id, rows, obj)
        system_admin = self.is_system_admin(user_id)
        return Explanation(level=Action.OWNER.value if system_admin else _highest(reasons),
                           system_admin=system_admin, reasons=reasons)

    async def holders(self, actor_id: str, workspace_id: str, resource: str) -> tuple[Reason, ...]:
        """谁能访问某个资源、各是哪一档、从哪来（按资源）"""
        self._require(actor_id, workspace_id, Action.EDIT)
        obj = self._target(resource)
        return self._on(workspace_id, self._engine.permissions(workspace_id), obj)

    async def access_of(self, actor_id: str, workspace_id: str, user_id: str) -> tuple[Reason, ...]:
        """某人能访问的全部资源与原因（按人）：这个人所属主体上的规则，含空间角色的默认权限（workspace 是管这个空间）。
        授在目录上的不展开成里面的库，原因写的就是那个目录"""
        self._require(actor_id, workspace_id, Action.EDIT)
        await self._member_of(workspace_id, user_id)
        defaults = self._defaults(workspace_id)
        rows = self._engine.permissions(workspace_id, self._engine.subjects(user_id, workspace_id))
        return tuple(Reason(sub, obj, act, None, (sub, obj, act) in defaults) for sub, obj, act in rows)

