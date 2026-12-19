/**
 * 云端对话的操作（在业务服务上执行）：发消息、停止、审批、回答都交给业务服务。和本机会话那份（扩展经 chat.sources 给）是同一个
 * 接口，会话页只认来源给的这一份，不判断在哪执行（同 serverFiles.ts 之于对话里的文件）。
 */
import {
  answerQuestion,
  cancelRun,
  editQueued,
  holdQuestion,
  removeQueued,
  steerQueued,
  questionDeadlines,
  timeOutQuestion,
  decideApproval,
  getGoalArmed,
  listCommands,
  runCommand,
  sendMessage,
} from '../../api/conversations';
import { callPluginTool } from '../../api/pluginUis';
import type { ConversationActions } from './sources';

export const SERVER_ACTIONS: ConversationActions = {
  // 业务服务上的对话在哪个端都能继续
  check: async () => null,
  send: async (conversationId, turn) => (await sendMessage(conversationId, turn)).messageId,
  cancel: async (conversationId) => {
    await cancelRun(conversationId);
  },
  decide: async (conversationId, approvalId, allow, remember) => {
    await decideApproval(conversationId, approvalId, allow, remember);
  },
  answer: async (conversationId, questionId, answers) => {
    await answerQuestion(conversationId, questionId, answers);
  },
  // 授权记在业务服务，宿主的审批应答者先查它
  remembersApprovals: true,
  // 排队栏：业务服务转给宿主，规则照官方
  queue: {
    edit: async (conversationId, itemId, text) => {
      await editQueued(conversationId, itemId, text);
    },
    remove: async (conversationId, itemId) => {
      await removeQueued(conversationId, itemId);
    },
    steer: async (conversationId, itemId) => {
      await steerQueued(conversationId, itemId);
    },
  },
  // 限时提问：宿主报截止时间，页面续约认领、倒数到零时报到时（官方客户端的做法）
  questionCountdown: {
    remaining: (conversationId) => questionDeadlines(conversationId),
    hold: async (conversationId, questionId) => {
      await holdQuestion(conversationId, questionId);
    },
    timeout: async (conversationId, questionId) => {
      await timeOutQuestion(conversationId, questionId);
    },
  },
  commands: (conversationId) => listCommands(conversationId),
  runCommand: (conversationId, line) => runCommand(conversationId, line),
  goalArmed: (conversationId) => getGoalArmed(conversationId),
  // 插件界面的操作：业务服务按插件清单核对后送到共享宿主上的这段对话
  pluginTool: (conversationId, call) => callPluginTool(conversationId, call),
  // 回答下方操作卡片上的操作：业务服务交给这段对话所在的宿主
};
