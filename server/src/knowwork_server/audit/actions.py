"""写接口到审计动作的映射：显式登记，不靠路径猜语义。

键是（方法, 路由模板）；值给出动作名、资源类型与取资源 id 的路径参数。没登记的写接口仍会记一条，
动作名按路由的最后一个固定段与方法推出（例如 `widgets.create`），保证新接口不会漏审计；
新增接口时在这里补一行，让动作名稳定可查。
"""

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

WRITE_METHODS: frozenset[str] = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_VERBS = {"POST": "create", "PUT": "update", "PATCH": "update", "DELETE": "delete"}


@dataclass(frozen=True)
class ActionSpec:
    action: str
    resource_type: str | None = None
    id_param: str | None = None
    query_detail: tuple[str, ...] = ()  # 记进 detail 的查询参数（只登记非敏感的定位参数）


W = "/api/workspaces/{workspace_id}"
C = W + "/conversations/{conversation_id}"
K = W + "/knowledge-sources"
M = W + "/mcp-servers"

ROUTE_ACTIONS: dict[tuple[str, str], ActionSpec] = {
    ("POST", "/api/auth/login"): ActionSpec("auth.login", "user"),
    ("POST", "/api/auth/logout"): ActionSpec("auth.logout", "user"),
    ("GET", "/api/auth/oidc/callback"): ActionSpec("auth.oidc_login", "user"),
    ("PUT", "/api/auth/me/password"): ActionSpec("user.change_password", "user"),
    ("POST", "/api/system/users/{user_id}/password-reset"): ActionSpec("user.reset_password", "user", "user_id"),
    ("DELETE", "/api/system/users/{user_id}"): ActionSpec("user.delete", "user", "user_id"),
    ("POST", W + "/invitations"): ActionSpec("invitation.create", "invitation"),
    ("DELETE", W + "/invitations/{invitation_id}"): ActionSpec("invitation.revoke", "invitation", "invitation_id"),
    ("POST", "/api/auth/invitations/accept"): ActionSpec("invitation.accept", "invitation"),
    ("POST", "/api/auth/api-keys"): ActionSpec("api_key.create", "api_key"),
    ("DELETE", "/api/auth/api-keys/{key_id}"): ActionSpec("api_key.revoke", "api_key", "key_id"),
    ("POST", W + "/members"): ActionSpec("member.add", "member"),
    ("PATCH", W + "/members/{user_id}"): ActionSpec("member.update_role", "member", "user_id"),
    ("DELETE", W + "/members/{user_id}"): ActionSpec("member.remove", "member", "user_id"),
    ("POST", W + "/departments"): ActionSpec("department.create", "department"),
    ("PATCH", W + "/departments/{dept_id}"): ActionSpec("department.update", "department", "dept_id"),
    ("DELETE", W + "/departments/{dept_id}"): ActionSpec("department.delete", "department", "dept_id"),
    ("POST", W + "/departments/{dept_id}/members"): ActionSpec("department.member_add", "department", "dept_id"),
    ("DELETE", W + "/departments/{dept_id}/members/{user_id}"):
        ActionSpec("department.member_remove", "department", "dept_id"),
    ("POST", W + "/groups"): ActionSpec("group.create", "group"),
    ("PATCH", W + "/groups/{group_id}"): ActionSpec("group.rename", "group", "group_id"),
    ("DELETE", W + "/groups/{group_id}"): ActionSpec("group.delete", "group", "group_id"),
    ("POST", W + "/groups/{group_id}/members"): ActionSpec("group.member_add", "group", "group_id"),
    ("DELETE", W + "/groups/{group_id}/members/{user_id}"): ActionSpec("group.member_remove", "group", "group_id"),
    ("POST", W + "/grants"): ActionSpec("grant.create", "grant"),
    ("DELETE", W + "/grants"): ActionSpec("grant.revoke", "grant", query_detail=("subject", "resource")),
    ("PUT", W + "/grants/users"): ActionSpec("grant.set_users", "grant"),
    ("POST", W + "/model-providers"): ActionSpec("model_provider.create", "model_provider"),
    ("PATCH", W + "/model-providers/{provider_id}"): ActionSpec("model_provider.update", "model_provider", "provider_id"),
    ("DELETE", W + "/model-providers/{provider_id}"):
        ActionSpec("model_provider.delete", "model_provider", "provider_id"),
    ("POST", W + "/models"): ActionSpec("model.create", "model"),
    ("PATCH", W + "/models/{model_id}"): ActionSpec("model.update", "model", "model_id"),
    ("DELETE", W + "/models/{model_id}"): ActionSpec("model.delete", "model", "model_id"),
    ("POST", W + "/models/{model_id}/test"): ActionSpec("model.test", "model", "model_id"),
    ("PUT", W + "/content-safety"): ActionSpec("content_safety.policy_update", "content_safety_policy"),
    ("PUT", W + "/menu"): ActionSpec("sidebar_menu.update", "sidebar_menu"),
    ("DELETE", W + "/menu"): ActionSpec("sidebar_menu.reset", "sidebar_menu"),
    ("PUT", W + "/plugins/{key}"): ActionSpec("plugin.set_mode", "plugin", "key"),
    ("POST", W + "/plugins/uploads"): ActionSpec("plugin.upload", "plugin"),
    ("PUT", W + "/plugins/uploads/{plugin_id}"): ActionSpec("plugin.update", "plugin", "plugin_id"),
    ("DELETE", W + "/plugins/uploads/{plugin_id}"): ActionSpec("plugin.delete", "plugin", "plugin_id"),
    ("POST", W + "/plugin-pages/{plugin_id}/call"): ActionSpec("plugin.page_call", "plugin", "plugin_id"),
    ("PUT", W + "/plugins/settings"): ActionSpec("plugin.settings_update", "plugin_settings"),
    ("POST", W + "/me/notifications/{notification_id}/read"): ActionSpec("notification.read", "notification",
                                                                         "notification_id"),
    ("POST", W + "/me/notifications/read"): ActionSpec("notification.read_all", "notification"),
    ("POST", W + "/me/assistant/provisions"): ActionSpec("assistant.connect", "assistant"),
    ("DELETE", W + "/me/assistant/provisions/{provision_id}"): ActionSpec("assistant.connect_cancel", "assistant",
                                                                          "provision_id"),
    ("POST", W + "/me/assistant/bots"): ActionSpec("assistant.connect_existing", "assistant"),
    ("POST", W + "/me/assistant/bots/{bot_id}/binding"): ActionSpec("assistant.binding_issue", "assistant", "bot_id"),
    ("PATCH", W + "/me/assistant/bots/{bot_id}"): ActionSpec("assistant.update", "assistant", "bot_id"),
    ("DELETE", W + "/me/assistant/bots/{bot_id}"): ActionSpec("assistant.remove", "assistant", "bot_id"),
    ("PUT", W + "/assistant/settings"): ActionSpec("assistant.settings_update", "assistant_settings"),
    ("PATCH", W + "/assistant/bots/{bot_id}"): ActionSpec("assistant.admin_update", "assistant", "bot_id"),
    ("DELETE", W + "/assistant/bots/{bot_id}"): ActionSpec("assistant.admin_remove", "assistant", "bot_id"),
    ("POST", W + "/plugins/uploads/{plugin_id}/trial"): ActionSpec("plugin.trial", "plugin", "plugin_id"),
    ("POST", W + "/plugins/uploads/{plugin_id}/adopt"): ActionSpec("plugin.adopt", "plugin", "plugin_id"),
    ("POST", W + "/me/plugins/uploads/{plugin_id}/submit"): ActionSpec("plugin.submit", "plugin", "plugin_id"),
    ("POST", W + "/me/plugins/uploads"): ActionSpec("plugin.upload_personal", "plugin"),
    ("PUT", W + "/me/plugins/uploads/{plugin_id}"): ActionSpec("plugin.switch", "plugin", "plugin_id"),
    ("DELETE", W + "/me/plugins/uploads/{plugin_id}"): ActionSpec("plugin.delete_personal", "plugin", "plugin_id"),
    # 本机对话的创造模式替用户装个人插件（本机宿主经公开入口；操作者和空间由接口按令牌标注）
    ("POST", "/api/extensions/plugin-uploads/install"): ActionSpec("plugin.upload_personal", "plugin"),
    ("PUT", W + "/me/plugins/{key}"): ActionSpec("plugin.switch", "plugin", "key"),
    ("POST", K): ActionSpec("knowledge_source.create", "knowledge_source"),
    ("PATCH", K + "/{source_id}"): ActionSpec("knowledge_source.update", "knowledge_source", "source_id"),
    ("DELETE", K + "/{source_id}"): ActionSpec("knowledge_source.delete", "knowledge_source", "source_id"),
    ("POST", K + "/{source_id}/test"): ActionSpec("knowledge_source.test", "knowledge_source", "source_id"),
    # 上传个人技能：技能页上传和创造模式经公开入口替他装（本机对话）是同一件事
    ("POST", W + "/me/skills"): ActionSpec("skill.install_personal", "skill"),
    ("POST", "/api/extensions/skill-installs/install"): ActionSpec("skill.install_personal", "skill"),
    ("POST", W + "/me/skills/{skill_id}/submission"): ActionSpec("skill_submission.create", "skill", "skill_id"),
    ("DELETE", W + "/me/skills/{skill_id}/submission"): ActionSpec("skill_submission.withdraw", "skill", "skill_id"),
    ("POST", W + "/skill-submissions/{submission_id}/approve"): ActionSpec(
        "skill_submission.approve", "skill_submission", "submission_id"),
    ("POST", W + "/skill-submissions/{submission_id}/reject"): ActionSpec(
        "skill_submission.reject", "skill_submission", "submission_id"),
    # 技能的管理：空间技能与个人技能同一个动作名（对象都是那个技能）
    ("POST", W + "/skills"): ActionSpec("skill.create", "skill"),
    ("DELETE", W + "/skills/{skill_id}"): ActionSpec("skill.delete", "skill", "skill_id"),
    ("DELETE", W + "/me/skills/{skill_id}"): ActionSpec("skill.delete", "skill", "skill_id"),
    ("PUT", W + "/skills/{skill_id}/draft"): ActionSpec("skill.upload_version", "skill", "skill_id"),
    ("PUT", W + "/me/skills/{skill_id}/draft"): ActionSpec("skill.upload_version", "skill", "skill_id"),
    ("POST", W + "/skills/{skill_id}/publish"): ActionSpec("skill.publish", "skill", "skill_id"),
    ("POST", W + "/skills/{skill_id}/enable"): ActionSpec("skill.enable", "skill", "skill_id"),
    ("POST", W + "/me/skills/{skill_id}/enable"): ActionSpec("skill.enable", "skill", "skill_id"),
    ("POST", W + "/skills/{skill_id}/disable"): ActionSpec("skill.disable", "skill", "skill_id"),
    ("POST", W + "/me/skills/{skill_id}/disable"): ActionSpec("skill.disable", "skill", "skill_id"),
    ("PUT", W + "/skills/{skill_id}/env"): ActionSpec("skill.set_env", "skill", "skill_id"),
    ("PUT", W + "/me/skills/{skill_id}/env"): ActionSpec("skill.set_env", "skill", "skill_id"),
    ("POST", W + "/platform-skills/disable"): ActionSpec("platform_skill.disable_here", "skill"),
    ("POST", W + "/platform-skills/enable"): ActionSpec("platform_skill.enable_here", "skill"),
    ("PUT", W + "/platform-skills/users"): ActionSpec("platform_skill.set_users_here", "skill"),
    ("PUT", W + "/me/mcp-connections/{server_id}"): ActionSpec("mcp_connection.connect", "mcp_server", "server_id"),
    ("DELETE", W + "/me/mcp-connections/{server_id}"): ActionSpec("mcp_connection.disconnect", "mcp_server",
                                                                  "server_id"),
    ("POST", W + "/me/mcp-connections/{server_id}/login"): ActionSpec("mcp_connection.login", "mcp_server",
                                                                      "server_id"),
    ("GET", "/api/mcp/oauth/callback"): ActionSpec("mcp_connection.connect", "mcp_server"),
    ("POST", M + "/probe"): ActionSpec("mcp_server.probe", "mcp_server"),
    ("POST", M): ActionSpec("mcp_server.create", "mcp_server"),
    ("PATCH", M + "/{server_id}"): ActionSpec("mcp_server.update", "mcp_server", "server_id"),
    ("DELETE", M + "/{server_id}"): ActionSpec("mcp_server.delete", "mcp_server", "server_id"),
    ("POST", M + "/{server_id}/sync"): ActionSpec("mcp_server.sync", "mcp_server", "server_id"),
    ("PATCH", M + "/{server_id}/tools/{tool_name}"): ActionSpec("mcp_tool.update", "mcp_server", "server_id"),
    ("POST", W + "/enterprise-mcp/disable"): ActionSpec("enterprise_mcp.disable_here", "mcp_server"),
    ("POST", W + "/enterprise-mcp/enable"): ActionSpec("enterprise_mcp.enable_here", "mcp_server"),
    ("PUT", W + "/enterprise-mcp/users"): ActionSpec("enterprise_mcp.set_users_here", "mcp_server"),
    ("POST", W + "/conversations"): ActionSpec("conversation.create", "conversation"),
    ("PATCH", C): ActionSpec("conversation.rename", "conversation", "conversation_id"),
    ("DELETE", C): ActionSpec("conversation.delete", "conversation", "conversation_id"),
    ("POST", C + "/messages"): ActionSpec("conversation.send", "conversation", "conversation_id"),
    ("POST", C + "/commands"): ActionSpec("conversation.command", "conversation", "conversation_id"),
    ("POST", C + "/read"): ActionSpec("conversation.read", "conversation", "conversation_id"),
    ("POST", C + "/unread"): ActionSpec("conversation.unread", "conversation", "conversation_id"),
    ("POST", C + "/cancel"): ActionSpec("conversation.cancel", "conversation", "conversation_id"),
    ("POST", C + "/approvals/{approval_id}"): ActionSpec("approval.decide", "approval", "approval_id"),
    ("POST", C + "/questions/{question_id}"): ActionSpec("question.answer", "question", "question_id"),
    # 限时提问的倒计时：认领是页面每 15 秒一次的续约（归内部调用），到时是页面倒数到零
    ("POST", C + "/questions/{question_id}/hold"): ActionSpec("question.hold", "question", "question_id"),
    ("POST", C + "/questions/{question_id}/timeout"): ActionSpec("question.timeout", "question", "question_id"),
    ("PUT", C + "/archive"): ActionSpec("conversation.archive", "conversation", "conversation_id"),
    # 排队栏：回答过程中排在下一轮的消息
    ("PATCH", C + "/queue/{item_id}"): ActionSpec("conversation.queue_edit", "conversation", "conversation_id"),
    ("DELETE", C + "/queue/{item_id}"): ActionSpec("conversation.queue_remove", "conversation", "conversation_id"),
    ("POST", C + "/queue/resume"): ActionSpec("conversation.queue_resume", "conversation", "conversation_id"),
    ("POST", C + "/queue/{item_id}/steer"): ActionSpec("conversation.queue_steer", "conversation", "conversation_id"),
    # 单独停一个子智能体或后台任务
    ("POST", C + "/work/{work_id}/stop"): ActionSpec("conversation.work_stop", "conversation", "conversation_id"),
    ("DELETE", C + "/archive"): ActionSpec("conversation.unarchive", "conversation", "conversation_id"),
    ("PUT", C + "/feedback/{run_id}"): ActionSpec("conversation.feedback", "conversation", "conversation_id"),
    ("DELETE", C + "/feedback/{run_id}"): ActionSpec("conversation.feedback_withdraw", "conversation", "conversation_id"),
    ("POST", C + "/files/search"): ActionSpec("conversation.files_search", "conversation", "conversation_id"),
    # 附件：发消息前先暂存（还不属于哪段对话）、直接传进对话、移除没发出去的
    ("POST", W + "/attachments"): ActionSpec("attachment.stage", "attachment"),
    ("POST", C + "/attachments"): ActionSpec("attachment.upload", "conversation", "conversation_id"),
    ("DELETE", W + "/attachments/{attachment_id}"): ActionSpec("attachment.discard", "attachment", "attachment_id"),
    ("POST", "/api/setup"): ActionSpec("setup.initialize", "workspace"),
    ("PUT", "/api/system/brand"): ActionSpec("system.brand_update", "system"),
    ("PUT", "/api/system/brand/logo"): ActionSpec("system.logo_update", "system"),
    ("DELETE", "/api/system/brand/logo"): ActionSpec("system.logo_reset", "system"),
}


# 不记审计的写接口：宿主回调的内容检查（模型输出时每几十个字查一次，记了会把审计表刷满）。命中的那一次由检查服务
# 另记 content_safety.blocked，不会漏。联网搜索的回调同样不逐次记：按天按人另记用量（websearch/service.py）
UNAUDITED_ROUTES: frozenset[tuple[str, str]] = frozenset({
    ("POST", "/api/extensions/content-safety/check"),
    ("POST", "/api/extensions/web/search"), ("POST", "/api/extensions/web/fetch")})


def _derived(method: str, route: str) -> ActionSpec:
    segments = [s for s in route.split("/") if s and s != "api"]
    fixed = [s for s in segments if not s.startswith("{")]
    params = [s[1:-1] for s in segments if s.startswith("{") and s != "{workspace_id}"]
    noun = (fixed[-1] if fixed else "unknown").replace("-", "_")
    trailing_param = bool(segments) and segments[-1].startswith("{")
    id_param = params[-1] if params and trailing_param else None
    return ActionSpec(f"{noun}.{_VERBS.get(method, method.lower())}", noun, id_param)


# 路由自己声明动作名（扩展的接口用；2026-12-11 起）：写在路由的 openapi_extra 里，用 OpenAPI 的厂商扩展字段，
# 中间件从匹配到的路由上读。没声明的扩展接口按路由推出（「checks.create」），审计页只能写「调用了接口 checks.create」；
# 声明了就有稳定的名字，前端经插槽 audit.sentences 给它配一句话。登记表（ROUTE_ACTIONS）里有的仍以登记表为准
AUDIT_EXTRA_KEY = "x-audit-action"


def audited(action: str, resource_type: str | None = None, id_param: str | None = None) -> dict:
    """给路由的 openapi_extra：@router.post(..., openapi_extra=audited("library.check_now", "knowledge_base", "kb_id"))"""
    return {AUDIT_EXTRA_KEY: {"action": action, "resource_type": resource_type, "id_param": id_param}}


def _declared(declared: Mapping[str, Any] | None) -> ActionSpec | None:
    if not isinstance(declared, Mapping) or not isinstance(declared.get("action"), str) or not declared["action"]:
        return None
    return ActionSpec(declared["action"], declared.get("resource_type"), declared.get("id_param"))


def action_for(method: str, route: str, declared: Mapping[str, Any] | None = None) -> ActionSpec:
    """登记表里的 → 路由自己声明的 → 按路由推出的"""
    return ROUTE_ACTIONS.get((method, route)) or _declared(declared) or _derived(method, route)
