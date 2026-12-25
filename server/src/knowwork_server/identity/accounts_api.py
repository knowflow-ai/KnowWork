"""账号管理的接口：本人改密码，系统管理员重置别人的密码、删除账号。

账号是全平台共用的（一个人可以在好几个空间里），所以重置与删除只给系统管理员，空间管理员只能把人移出自己的空间：
不然任何一个空间的管理员都能给别的空间的人（包括系统管理员）换密码、登进他的账号。
"""

from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Response

from ..audit.context import annotate
from ..auth.principal import Principal
from .container import Identity
from .errors import Conflict, InvalidInput, NotFound
from .schemas import ChangePasswordBody
from .throttle import account_key, ensure_allowed

UserId = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.\-]{1,64}$")]
# 把这个人移出他所在的全部空间；移不了（某个空间只有他一位所有者）抛 identity 的 Conflict
LeaveWorkspaces = Callable[[str], Awaitable[None]]
_STATUS = {NotFound: 404, Conflict: 409, InvalidInput: 422}


def _change_key(user_id: str) -> str:
    """本人改密码时试原密码的计数，和登录的分开计"""
    return account_key(f"password:{user_id}")


def _translate(error: Exception) -> HTTPException:
    return HTTPException(status_code=_STATUS[type(error)], detail=str(error))


def build_accounts_router(identity: Identity, system_admin: Callable[..., Awaitable[Principal]],
                          leave_workspaces: LeaveWorkspaces) -> APIRouter:
    router = APIRouter()
    Who = Annotated[Principal, Depends(identity.get_principal)]
    Admin = Annotated[Principal, Depends(system_admin)]

    @router.put("/api/auth/me/password", status_code=204)
    async def change_password(body: ChangePasswordBody, who: Who) -> Response:
        """修改我的密码

        要填原密码。改完这次登录留着，其他浏览器和设备上的登录都会退出。
        """
        if who.is_api_key:
            raise HTTPException(status_code=403, detail="该操作不支持使用 API Key")
        annotate(resource_id=who.user_id)
        key = _change_key(who.user_id)  # 登录着的页面也不能拿来无限次试原密码
        ensure_allowed(identity.throttle, (key,))
        try:
            changed = await identity.account_admin.change_password(who, current=body.current_password,
                                                                   new=body.new_password)
        except (NotFound, Conflict, InvalidInput) as error:
            raise _translate(error) from error
        if not changed:
            identity.throttle.record_failure((key,))
            raise HTTPException(status_code=422, detail="原密码不正确")
        identity.throttle.reset((key,))
        return Response(status_code=204)

    @router.post("/api/system/users/{user_id}/password-reset")
    async def reset_password(user_id: UserId, who: Admin, response: Response) -> dict:
        """重置用户密码（系统管理员）

        生成一个新密码，只在这次返回；原密码立即失效，这个人在各处的登录都会退出，之前输错密码的次数也清零。
        """
        if user_id == who.user_id:
            raise HTTPException(status_code=409, detail="改自己的密码请到「个人设置 → 账号」")
        response.headers["Cache-Control"] = "no-store"
        try:
            password = await identity.account_admin.reset_password(user_id)
        except (NotFound, Conflict) as error:
            raise _translate(error) from error
        # 来重置的多半是输错太多次被封住的人：计数一起清掉，不然拿着对的新密码也登不进
        user = await identity.users.get(user_id)
        if user is not None and user.email:
            identity.throttle.reset((account_key(user.email), _change_key(user_id)))
        return {"password": password}

    @router.delete("/api/system/users/{user_id}", status_code=204)
    async def delete_user(user_id: UserId, who: Admin) -> Response:
        """删除用户（系统管理员）

        移出全部空间并注销账号，不能恢复；他的对话、审计记录和建过的内容保留，邮箱可以重新邀请。
        某个空间只有他一位所有者、或组织目录里他还在职时返回 409。
        """
        if user_id == who.user_id:
            raise HTTPException(status_code=409, detail="不能删除自己的账号")
        try:
            await identity.account_admin.check_deletable(user_id)
            await leave_workspaces(user_id)
            await identity.account_admin.delete(user_id)
        except (NotFound, Conflict) as error:
            raise _translate(error) from error
        return Response(status_code=204)

    return router
