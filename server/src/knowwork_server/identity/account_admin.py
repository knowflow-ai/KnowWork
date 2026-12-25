"""账号的密码与删除：本人改密码、系统管理员重置密码、系统管理员删除账号。

- 重置密码由服务端生成新密码、只在那次返回里给一次；改完、重置完，别处的登录（浏览器会话、桌面端等设备）都作废；
- 删除是标记删除（status=deleted），不删行：对话、审计、用量、别人用着的技能里还要看得到是谁。登录要用的都清掉：
  邮箱（腾出来可以重新邀请）、密码、外部身份、API Key、会话与设备登录。删了不能恢复，同一个人回来是新账号；
- 组织目录里还在职的人不能删：下次同步会按目录重新建一个账号，等于没删，要先在目录里停用。
"""

import secrets

from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from ..auth.principal import Principal
from .credentials import Clock, utcnow
from .errors import Conflict, InvalidInput, NotFound
from .models import USER_DELETED, USER_PERSON, ApiKey, AuthSession, ExternalIdentity, OAuthCode, OAuthGrant, User
from .passwords import MAX_PASSWORD_LENGTH, hash_password, verify_password
from .users import check_password_policy

# 重置出来的密码要念给人听、手抄：去掉看着像的 0O1lI
_ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
GENERATED_LENGTH = 14


def generate_password() -> str:
    return "".join(secrets.choice(_ALPHABET) for _ in range(GENERATED_LENGTH))


class AccountAdmin:
    def __init__(self, sessionmaker: async_sessionmaker, clock: Clock = utcnow) -> None:
        self._sessionmaker = sessionmaker
        self._clock = clock

    async def change_password(self, who: Principal, *, current: str, new: str) -> bool:
        """本人改密码。原密码不对返回 False；这次操作用的登录留着，别处的都退出。"""
        check_password_policy(new)
        async with self._sessionmaker() as session, session.begin():
            user = await self._person(session, who.user_id)
            if user.password_hash is None:
                raise Conflict("这个账号没有设过密码，请联系系统管理员重置")
            if not verify_password(user.password_hash, current[:MAX_PASSWORD_LENGTH]):
                return False
            if current == new:
                raise InvalidInput("新密码不能和原密码一样")
            user.password_hash = hash_password(new)
            await self._sign_out(session, user.id, keep_session=who.session_id, keep_grant=who.grant_id)
        return True

    async def reset_password(self, user_id: str) -> str:
        """给他换一个随机密码并返回明文（库里只有哈希），他在别处的登录全部退出。"""
        password = generate_password()
        async with self._sessionmaker() as session, session.begin():
            user = await self._person(session, user_id)
            if user.email is None:
                raise Conflict("这个账号没有邮箱，不能用密码登录")
            user.password_hash = hash_password(password)
            await self._sign_out(session, user.id)
        return password

    async def check_deletable(self, user_id: str) -> None:
        """能不能删。移出各空间之前先查一遍，免得人移出去了才发现账号删不了。"""
        async with self._sessionmaker() as session, session.begin():
            await self._deletable(session, user_id)

    async def delete(self, user_id: str) -> None:
        async with self._sessionmaker() as session, session.begin():
            user = await self._deletable(session, user_id)
            user.status, user.disabled_by = USER_DELETED, None
            user.email, user.password_hash = None, None
            await session.execute(delete(ExternalIdentity).where(ExternalIdentity.user_id == user_id))
            await session.execute(delete(OAuthCode).where(OAuthCode.user_id == user_id))
            await session.execute(update(ApiKey).where(ApiKey.user_id == user_id, ApiKey.revoked_at.is_(None))
                                  .values(revoked_at=self._clock()))
            await self._sign_out(session, user_id)

    async def _person(self, session: AsyncSession, user_id: str) -> User:
        """只认人的账号：机器人、网页嵌入的外部用户随渠道走，不在这里管。"""
        user = await session.get(User, user_id, with_for_update=True)
        if user is None or user.kind != USER_PERSON or user.status == USER_DELETED:
            raise NotFound("账号不存在")
        return user

    async def _deletable(self, session: AsyncSession, user_id: str) -> User:
        user = await self._person(session, user_id)
        in_directory = await session.scalar(select(ExternalIdentity.subject).where(
            ExternalIdentity.user_id == user_id, ExternalIdentity.source_id.is_not(None),
            ExternalIdentity.active.is_(True)).limit(1))
        if in_directory is not None:
            raise Conflict("这个人由组织目录同步过来、还在职，删了下次同步又会建回来，请先在组织目录里停用")
        return user

    async def _sign_out(self, session: AsyncSession, user_id: str, *, keep_session: str | None = None,
                        keep_grant: str | None = None) -> None:
        now = self._clock()
        for table, keep in ((AuthSession, keep_session), (OAuthGrant, keep_grant)):
            statement = update(table).where(table.user_id == user_id, table.revoked_at.is_(None))
            if keep is not None:
                statement = statement.where(table.id != keep)
            await session.execute(statement.values(revoked_at=now))
