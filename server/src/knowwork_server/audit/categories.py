"""审计动作的类别（2026-12-11 起）：审计页按「登录与凭据、权限变更、配置变更、对话与数据、工具与审批、
内部调用」筛，每条写明类别。原来只能按动作代码（api_key.*）筛，管理员不知道该填什么。

按动作名前缀归类，查询时在 SQL 里照同样的规则筛（不加列、不用迁移，老记录也能分）。前面的类别优先：
invitation.accept 是接受邀请登进来，算登录，不算权限变更。

内部调用是没登记的接口按路由最后一段推出的动作名里（actions.py 的 _derived），读取、同步、预热、界面个人状态这一类：
桌面端每几秒同步一次本机会话（live、events、turns）、插件数据的读取（get、query）、取令牌、编辑器打开与预热……
2026-12-11 开发库里这类占了九成以上（live.create 两万多条），把人做的改动淹没了。照样记，页面默认不列。
新接口在 actions.py 登记了动作名的不会落到这里；又出现新的同类推出名，加进 INTERNAL_ACTIONS。
"""

from sqlalchemy import and_, not_, or_

from .models import AuditLog

LOGIN, PERMISSION, CONFIG, DATA, TOOL, INTERNAL = "login", "permission", "config", "data", "tool", "internal"
CATEGORIES = (LOGIN, PERMISSION, CONFIG, DATA, TOOL, INTERNAL)

# 按先后匹配：以点结尾的是前缀，否则整名相等
_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    (LOGIN, ("auth.", "api_key.", "invitation.accept")),
    (PERMISSION, ("member.", "invitation.", "department.", "group.", "grant.")),
    (TOOL, ("tool.", "approval.", "question.")),
    (DATA, ("conversation.", "run.", "attachment.")),
)

INTERNAL_ACTIONS = frozenset({
    "live.create", "events.create", "turns.create",          # 桌面端同步本机会话
    "token.create", "authorize.create",                       # OAuth 取令牌、授权
    "rpc.create", "ui.create", "plugin_tools.create", "plugin.page_call",  # 插件页面调后端（前三个是以前的动作名，留给旧记录归类）
    "get.create", "query.create",                             # 插件数据的读取（走 POST）
    "open.create", "warm.create",                             # 编辑器、对话的打开与预热
    "completions.create",                                     # 检索服务经业务服务调模型
    "drafts.update", "me.create", "history.create",           # 草稿自动保存、个人界面状态
    "notification.read", "notification.read_all", "pin.update", "pin.create", "pin.delete",
    "conversation.read", "conversation.unread",                # 侧栏会话状态的已读标记（每打开一次对话一条）
    "conversation.files_search",                               # 文件页在对话工作目录里搜文件（读取，走 POST）
    "question.hold",                                           # 页面开着限时提问时每 15 秒续一次认领
})


def _matches(pattern: str, action: str) -> bool:
    return action.startswith(pattern) if pattern.endswith(".") else action == pattern


def category_of(action: str) -> str:
    if action in INTERNAL_ACTIONS:
        return INTERNAL
    for category, patterns in _RULES:
        if any(_matches(p, action) for p in patterns):
            return category
    return CONFIG


def _sql(pattern: str):
    if not pattern.endswith("."):
        return AuditLog.action == pattern
    escaped = pattern.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return AuditLog.action.like(f"{escaped}%", escape="\\")


def condition(category: str):
    """SQL 里按类别筛，和 category_of 同一套规则"""
    not_internal = AuditLog.action.not_in(INTERNAL_ACTIONS)
    if category == INTERNAL:
        return AuditLog.action.in_(INTERNAL_ACTIONS)
    earlier = []
    for name, patterns in _RULES:
        match = or_(*(_sql(p) for p in patterns))
        if name == category:
            return and_(match, not_internal, *(not_(e) for e in earlier))
        earlier.append(match)
    return and_(not_internal, *(not_(e) for e in earlier))  # 配置变更：别的都不是


def visible():
    """页面默认列的：不含内部调用"""
    return AuditLog.action.not_in(INTERNAL_ACTIONS)
