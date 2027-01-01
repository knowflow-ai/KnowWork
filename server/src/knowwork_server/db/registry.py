"""全部持久化模型的登记处。

迁移与自动建表都要先导入所有模型模块，表才会挂到 Base.metadata 上；新增模型包时在这里登记一行。
RLS_TABLES 汇总各包声明的、需要按工作空间做行级安全的表。
"""

from importlib import import_module

from .base import Base

MODEL_MODULES = (
    "knowwork_server.identity.models",
    "knowwork_server.access.models",
    "knowwork_server.tools.models",
    "knowwork_server.tools.mcp.models",
    "knowwork_server.conversations.models",
    "knowwork_server.models.tables",
    "knowwork_server.knowledge.tables",
    "knowwork_server.setup.models",
    "knowwork_server.system.models",
    "knowwork_server.skills.models",
    "knowwork_server.audit.models",
    "knowwork_server.attachments.models",
    "knowwork_server.artifacts.models",
    "knowwork_server.profile.models",
    "knowwork_server.workflows.models",
    "knowwork_server.approvals.models",
    "knowwork_server.jobs.models",
    "knowwork_server.docparse.models",
    "knowwork_server.channels.models",
    "knowwork_server.content_safety.models",
    "knowwork_server.plugins.models",
    "knowwork_server.host_storage.models",
    "knowwork_server.host_credentials.models",
    "knowwork_server.assistant.models",
    "knowwork_server.notifications.models",
    "knowwork_server.websearch.models",
    "knowwork_server.sidebar_menu.models",
)

# 带 workspace_id 的业务表。identity 的表是全局的（账号跨空间），不在此列。
RLS_TABLES = (
    "workspace_member",
    "department",
    "department_member",
    "user_group",
    "user_group_member",
    "casbin_rule",
    "workspace_member_rule",
    "action_receipt",
    "action_result_blob",
    "mcp_server",
    "mcp_connection",
    "mcp_oauth_pending",
    "mcp_workspace_setting",
    "assistant_setting",
    "notification",
    "conversation",
    "conversation_request",
    "run_event",
    "answer_feedback",
    "run_summary",
    "conversation_read",
    "model_provider",
    "model",
    "usage_record",
    "usage_daily",
    "model_default",
    "web_search_setting",
    "web_search_usage_daily",
    "knowledge_source",
    "citation_catalog",
    "citation",
    "knowledge_search_log",
    "knowledge_search_hit",
    "knowledge_answer_check",
    "skill",
    "skill_release",
    "skill_run",
    "skill_step_run",
    "skill_submission",
    "skill_workspace_setting",
    "skill_switch",
    "audit_log",
    "attachment",
    "artifact",
    "runtime_profile",
    "kernel_binding",
    "workflow_run",
    "workflow_step",
    "workflow_step_cache",
    "approval_grant",
    "job",
    "job_stage",
    "document_parser",
    "channel",
    "channel_session",
    "channel_stranger",
    "content_safety_policy",
    "plugin_installation",
    "plugin_switch",
    "plugin_pin",
    "plugin_workspace_setting",
    "plugin_data",
    "plugin_record",
    "plugin_record_change",
    "sidebar_menu",
)


def load_all_models(extra_modules: tuple[str, ...] = ()):
    """extra_modules 是扩展的模型模块（扩展的表走它自己的迁移分支）。"""
    for name in (*MODEL_MODULES, *extra_modules):
        import_module(name)
    return Base.metadata
