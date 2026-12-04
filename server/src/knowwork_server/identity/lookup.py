"""按用户取「能拿去和业务数据对上的身份」：登录邮箱，和他在各外部来源（realm）里的账号名、工号、手机号。

给扩展按「本人」写规则用：例如问数表上的行规则「订单的销售工号 = 本人在企业微信里的工号」，或拿本人账号去客户库的
对照表里查他对应的员工编号。KnowWork 的账号和客户业务库里的人天然对不上，客户的员工表里常常只有工号或手机号，所以把
组织同步拿得到的这几项都给出来（工号、手机号由同步写在 external_identity.attributes 里，键见下面）。

这里只读。来源判他离职（active 为假）的那条不算，免得离职后按旧工号还能对上数据。手机号是个人信息：只给按本人写的规则
与管理员核对规则用，扩展不要拿去别处显示。
"""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from .models import ExternalIdentity, User

# 组织同步写进 external_identity.attributes 的键（同步方见各目录来源的连接器）
ATTR_EMPLOYEE_NO = "employee_no"
ATTR_MOBILE = "mobile"

# 拿哪一项去对：登录邮箱不分来源，其余三项要写明来源（realm）
EMAIL, ACCOUNT, EMPLOYEE_NO, MOBILE = "email", "account", "employee_no", "mobile"
KINDS = (EMAIL, ACCOUNT, EMPLOYEE_NO, MOBILE)


@dataclass(frozen=True)
class SourceIdentity:
    """他在一个来源里的身份"""

    realm: str
    account: str | None = None      # 账号名：域账号的 sAMAccountName、企业微信的 userid
    employee_no: str | None = None  # 工号
    mobile: str | None = None       # 手机号，来源给什么存什么，不做格式处理


@dataclass(frozen=True)
class SignInIdentity:
    email: str | None  # 目录来的人可能没有邮箱
    sources: tuple[SourceIdentity, ...] = ()  # 按 realm 排好

    def values(self, kind: str, realm: str | None = None) -> tuple[str, ...]:
        """他在这一项上的值；没有就是空（极少数人在同一个来源里有两条身份，都给）。"""
        if kind == EMAIL:
            return (self.email,) if self.email else ()
        if kind not in KINDS or not realm:
            return ()
        found = (getattr(source, kind) for source in self.sources if source.realm == realm)
        return tuple(dict.fromkeys(value for value in found if value))


# 按用户 id 取；查不到这个人是 None
IdentityLookup = Callable[[str], Awaitable[SignInIdentity | None]]


def _text(value: object) -> str | None:
    return value.strip() or None if isinstance(value, str) else None


def identity_lookup(sessionmaker: async_sessionmaker) -> IdentityLookup:
    """sessionmaker 不声明工作空间：账号表与外部身份表不分空间。"""

    async def lookup(user_id: str) -> SignInIdentity | None:
        async with sessionmaker() as session:
            email = (await session.execute(select(User.email).where(User.id == user_id))).first()
            if email is None:
                return None
            rows = (await session.execute(
                select(ExternalIdentity.realm, ExternalIdentity.account, ExternalIdentity.attributes)
                .where(ExternalIdentity.user_id == user_id, ExternalIdentity.active.is_(True))
                .order_by(ExternalIdentity.realm, ExternalIdentity.subject))).all()
        sources = tuple(SourceIdentity(realm=realm, account=_text(account),
                                       employee_no=_text((attributes or {}).get(ATTR_EMPLOYEE_NO)),
                                       mobile=_text((attributes or {}).get(ATTR_MOBILE)))
                        for realm, account, attributes in rows)
        return SignInIdentity(email=email[0], sources=sources)

    return lookup
