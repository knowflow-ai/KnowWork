"""身份接口的请求体与响应体。"""

from typing import Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from .api_keys import ApiKeyInfo
from .passwords import MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class LoginBody(_Strict):
    email: str = Field(min_length=3, max_length=320)
    password: str = Field(min_length=1, max_length=MAX_PASSWORD_LENGTH)


class DirectoryLoginBody(_Strict):
    # 域账号：sAMAccountName、UPN（user@domain）或 uid
    username: str = Field(min_length=1, max_length=256)
    # 空密码在 LDAP 里会被当成匿名绑定而「成功」，这里先挡掉（提供方也会再挡）
    password: str = Field(min_length=1, max_length=MAX_PASSWORD_LENGTH)


class InviteBody(_Strict):
    email: str = Field(min_length=3, max_length=320)
    # 邀请只能定成员或管理员；所有者由现任所有者在成员页任命（同空间角色的规矩）
    role: Literal["editor", "admin"] = "editor"


class AcceptInviteBody(_Strict):
    token: str = Field(min_length=16, max_length=128)
    name: str = Field(default="", max_length=200)
    password: str = Field(min_length=MIN_PASSWORD_LENGTH, max_length=MAX_PASSWORD_LENGTH)


class ChangePasswordBody(_Strict):
    current_password: str = Field(alias="currentPassword", min_length=1, max_length=MAX_PASSWORD_LENGTH)
    new_password: str = Field(alias="newPassword", min_length=MIN_PASSWORD_LENGTH, max_length=MAX_PASSWORD_LENGTH)

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class CreateApiKeyBody(_Strict):
    name: str = Field(min_length=1, max_length=100)
    scopes: list[str] = Field(min_length=1, max_length=32)
    expires_at: AwareDatetime | None = Field(default=None, alias="expiresAt")
    # Key 只在一个工作空间里有效：对外检索与 MCP 的路径里没有空间，只能从 Key 上取
    workspace_id: str = Field(alias="workspaceId", min_length=1, max_length=64)

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


def api_key_view(info: ApiKeyInfo) -> dict:
    return {
        "id": info.id,
        "name": info.name,
        "prefix": info.prefix,
        "scopes": list(info.scopes),
        "workspaceId": info.workspace_id,
        "createdAt": info.created_at.isoformat(),
        "expiresAt": info.expires_at.isoformat() if info.expires_at else None,
        "lastUsedAt": info.last_used_at.isoformat() if info.last_used_at else None,
        "revoked": info.revoked_at is not None,
    }
