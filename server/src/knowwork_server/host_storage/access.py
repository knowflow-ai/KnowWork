"""存储路由仅依赖当前请求的访问范围，扩展可在同一事务内再次核验。"""
from fastapi import Depends

from ..kernel.host_auth import host_token_check


class HostAccess:
    prefix = ""

    def session(self, sessions):
        return sessions()

    async def commit(self, db):
        await db.commit()


def single_host(token: str):
    async def authenticated(_identity: str = Depends(host_token_check(token))) -> HostAccess:
        return HostAccess()

    return authenticated
