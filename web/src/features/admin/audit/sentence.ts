/**
 * 一条审计写成一句话（2026-12-11 起）：「在对话『差旅标准』里调用了『检索知识库』」，
 * 原来只有动作代码和对象编号，管理员看不懂。操作者单独一列，句子里不重复写。
 *
 * 对象和对话的名字由服务端一并给（audit/names.py），取不到（删了、没有名字）时：对话写「一段对话」，
 * 别的退回编号；原始的动作代码、编号都在详情里。没登记句子的动作（服务端按路由推出的名字）写那个接口在接口文档里的
 * 中文标题（服务端随条目给，2026-12-17 起），接口已经没有了才写「调用了接口 xxx」。
 * 模板里 {o} 是对象，{c} 是所在的对话；模板里没写 {o} 的，对象接在句末。扩展的动作由扩展经插槽 audit.sentences 给句子。
 */
import type { AuditEntry } from '../../../api/audit';
import { slotItems } from '../../../slots/registry';
import { toolLabel } from '../../chat/events/stepLabels';

const SENTENCES: Readonly<Record<string, string>> = {
  'auth.login': '登录',
  'auth.logout': '退出登录',
  'auth.oidc_login': '经单点登录进入',
  'user.change_password': '修改了自己的密码',
  'user.reset_password': '重置了用户的密码',
  'user.delete': '删除了用户',
  'invitation.create': '发出了邀请',
  'invitation.revoke': '撤回了邀请',
  'invitation.accept': '接受邀请加入了空间',
  'api_key.create': '创建了 API Key',
  'api_key.revoke': '吊销了 API Key',
  'member.add': '把{o}加进了空间',
  'member.update_role': '改了{o}的角色',
  'member.remove': '把{o}移出了空间',
  'department.create': '新建了部门',
  'department.update': '修改了部门',
  'department.delete': '删除了部门',
  'department.member_add': '往部门{o}里加了人',
  'department.member_remove': '从部门{o}里移出了人',
  'group.create': '新建了用户组',
  'group.rename': '给用户组{o}改了名',
  'group.delete': '删除了用户组',
  'group.member_add': '往用户组{o}里加了人',
  'group.member_remove': '从用户组{o}里移出了人',
  'grant.create': '新增了一条授权',
  'grant.revoke': '收回了一条授权',
  'grant.set_users': '改了授权给哪些人',
  'model_provider.create': '添加了模型服务',
  'model_provider.update': '修改了模型服务',
  'model_provider.delete': '删除了模型服务',
  'model.create': '添加了模型',
  'model.update': '修改了模型',
  'model.delete': '删除了模型',
  'model.test': '测试了模型连接',
  'content_safety.policy_update': '修改了内容安全策略',
  'plugin.set_mode': '设置了预置插件',
  'plugin.switch': '开关了插件',
  'plugin.upload': '上传了空间插件',
  'plugin.update': '修改了空间插件',
  'plugin.delete': '删除了空间插件',
  'plugin.trial': '重新试装了空间插件',
  'plugin.adopt': '把个人插件转成了空间插件',
  'plugin.settings_update': '修改了插件管控',
  'plugin.page_call': '在插件页面上做了一次操作',
  'sidebar_menu.update': '调整了左栏菜单',
  'sidebar_menu.reset': '把左栏菜单恢复成默认',
  'plugin.upload_personal': '上传了个人插件',
  'plugin.delete_personal': '删除了个人插件',
  'plugin.submit': '把个人插件提交给了管理员',
  'notification.read': '把一条通知标为已读',
  'notification.read_all': '把全部通知标为已读',
  'assistant.connect': '连接了个人助理',
  'assistant.connect_cancel': '取消了个人助理的连接',
  'assistant.connect_existing': '用已有应用连接了个人助理',
  'assistant.binding_issue': '生成了个人助理的绑定码',
  'assistant.update': '修改了个人助理',
  'assistant.remove': '移除了个人助理',
  'assistant.settings_update': '修改了个人助理的设置',
  'assistant.admin_update': '修改了成员的个人助理',
  'assistant.admin_remove': '移除了成员的个人助理',
  'knowledge_source.create': '添加了知识源',
  'knowledge_source.update': '修改了知识源',
  'knowledge_source.delete': '删除了知识源',
  'knowledge_source.test': '测试了知识源连接',
  'skill.create': '新建了技能',
  'skill.delete': '删除了技能{o}',
  'skill.upload_version': '上传了技能{o}的新版本',
  'skill.publish': '发布了技能{o}',
  'skill.enable': '启用了技能{o}',
  'skill.disable': '停用了技能{o}',
  'skill.install_personal': '上传了个人技能',
  'skill_submission.create': '把技能提交给了管理员',
  'skill_submission.withdraw': '撤回了技能提交',
  'skill_submission.approve': '通过了一个技能提交',
  'skill_submission.reject': '退回了一个技能提交',
  'skill.set_env': '设置了技能的凭据',
  'platform_skill.disable_here': '在本空间停用了公共技能',
  'platform_skill.enable_here': '在本空间启用了公共技能',
  'platform_skill.set_users_here': '设置了公共技能给哪些人用',
  'mcp_connection.connect': '连接了 MCP 服务',
  'mcp_connection.disconnect': '断开了 MCP 服务',
  'mcp_connection.login': '登录了 MCP 服务',
  'mcp_server.probe': '探测了 MCP 服务',
  'mcp_server.create': '添加了 MCP 服务',
  'mcp_server.update': '修改了 MCP 服务',
  'mcp_server.delete': '删除了 MCP 服务',
  'mcp_server.sync': '同步了 MCP 服务的工具列表',
  'mcp_tool.update': '修改了 MCP 工具的设置',
  'enterprise_mcp.disable_here': '在本空间停用了企业 MCP',
  'enterprise_mcp.enable_here': '在本空间启用了企业 MCP',
  'enterprise_mcp.set_users_here': '设置了企业 MCP 给哪些人用',
  'conversation.create': '新建了对话',
  'conversation.send': '在{c}里发了一条消息',
  'conversation.rename': '给{c}改了名',
  'conversation.delete': '删除了{c}',
  'conversation.cancel': '停下了{c}里正在进行的回答',
  'conversation.command': '在{c}里执行了命令',
  'conversation.archive': '归档了{c}',
  'conversation.queue_edit': '改了{c}里一条排队的消息',
  'conversation.queue_remove': '删掉了{c}里一条排队的消息',
  'conversation.queue_resume': '让{c}接着发送排队的消息',
  'conversation.queue_steer': '把{c}里一条排队的消息插话发送',
  'conversation.work_stop': '停掉了{c}里一个子智能体或后台任务',
  'conversation.unarchive': '把{c}移出了归档',
  'conversation.feedback': '评价了{c}里的一次回答',
  'conversation.feedback_withdraw': '撤回了对{c}里一次回答的评价',
  'conversation.read': '把{c}标为已读',
  'conversation.unread': '把{c}标为未读',
  'conversation.files_search': '在{c}的工作目录里搜了文件',
  'attachment.stage': '上传了一个附件（还没发出）',
  'attachment.upload': '往{c}里上传了附件',
  'attachment.discard': '移除了一个没发出去的附件',
  'run.view': '查看了{c}的运行记录',
  'approval.decide': '在{c}里处理了一次审批',
  'question.answer': '在{c}里回答了智能体的提问',
  'question.hold': '开着{c}里一道限时提问（续约）',
  'question.timeout': '{c}里一道提问的倒计时到了，智能体先继续',
  'setup.initialize': '完成了系统初始化',
  'system.brand_update': '修改了品牌设置',
  'system.logo_update': '换了 Logo',
  'system.logo_reset': '恢复了默认 Logo',
};

const BLOCKED_WHAT: Readonly<Record<string, string>> = {
  input: '提问',
  output: '回答',
  tool_args: '工具参数',
};

function objectText(entry: AuditEntry): string {
  if (entry.resourceName) return `「${entry.resourceName}」`;
  return entry.resourceId ? ` ${entry.resourceId} ` : '';
}

/** 所在的对话：对象就是对话的取对象名，否则取这条记下的会话 */
function conversationText(entry: AuditEntry): string {
  const title = entry.resourceType === 'conversation' ? entry.resourceName : entry.sessionTitle;
  return title ? `对话「${title}」` : '一段对话';
}

function fill(template: string, entry: AuditEntry): string {
  const withObject = template.includes('{o}') || template.includes('{c}') ? template : `${template}{o}`;
  return withObject.replace('{o}', objectText(entry)).replace('{c}', conversationText(entry)).trim();
}

function toolSentence(entry: AuditEntry): string {
  const tool = `调用了「${toolLabel(entry.resourceId ?? '')}」`;
  return entry.sessionId ? `在${conversationText(entry)}里${tool}` : tool;
}

function blockedSentence(entry: AuditEntry): string {
  const what = BLOCKED_WHAT[String(entry.detail.direction)] ?? '内容';
  return `${conversationText(entry)}里的${what}被敏感词拦下`;
}

/** 扩展的动作（服务端路由用 audited() 声明的名字）由扩展经插槽 audit.sentences 给句子 */
function extensionSentence(action: string): string | undefined {
  return slotItems('audit.sentences').find((item) => action in item.sentences)?.sentences[action];
}

export function auditSentence(entry: AuditEntry): string {
  if (entry.action === 'tool.execute') return toolSentence(entry);
  if (entry.action === 'content_safety.blocked') return blockedSentence(entry);
  const template = SENTENCES[entry.action] ?? extensionSentence(entry.action) ?? entry.operation;
  return template ? fill(template, entry) : `调用了接口 ${entry.action}`;
}
