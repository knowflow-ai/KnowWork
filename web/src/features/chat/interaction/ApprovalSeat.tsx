/**
 * 输入框位置上的审批卡片：直接用官方共享审批卡片 ApprovalCard（@deepseek-ai/dsh-client-ui-approval 0.4.0-rc.1）。
 * 官方说明这张卡片「调用方各自给作答方式」：官方工具审批只给允许一次、拒绝（ApprovalPanel），我们照它的写法接上业务服务的
 * 审批接口，另给官方的勾选框 = 「本对话内不再询问同类操作」（执行的一方记得住授权时才给；范围仍是这段对话，所以写明）。
 * 记得住的只有允许：勾了再点拒绝，照样只拒绝这一次（文案写「允许后」）。
 * 键盘（详情区 Enter 允许一次、Esc 拒绝）、提交中锁住、提交失败回到可点，都是官方卡片自己的。
 * 扩展工具在插槽 chat.tools 登记了审批明细的（例如改语义模型），画在官方卡片的详情区（conversation.approval.detail）。
 */
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ApprovalCard } from '@deepseek-ai/dsh-client-ui-approval/src/client/ApprovalCard.tsx';
import { slotItems } from '../../../slots/registry';
import { describeArguments } from '../../../utils/format';
import { argumentsOf } from '../events/notices';
import { toolLabel } from '../events/stepLabels';
import type { ApprovalView, StepView } from '../events/types';
import { approvalT } from './wording';

/** 风险说明的悬浮层挂到页面根上（官方由外壳给 useDocumentPortal） */
function DocumentPortal({ children }: { readonly children?: ReactNode }) {
  return createPortal(children, document.body);
}
const useDocumentPortal = () => DocumentPortal;

type CardProps = Parameters<typeof ApprovalCard>[0];

export function ApprovalSeat({
  approval,
  step,
  rememberable,
  decide,
}: {
  readonly approval: ApprovalView;
  readonly step?: StepView;
  readonly rememberable: boolean;
  /** 交给业务服务；失败时抛出（卡片回到可点） */
  readonly decide: (approvalId: string, allow: boolean, remember: boolean) => Promise<void>;
}) {
  // 宿主的审批原因里写的是工具原名（如 mcp__deepwiki__read_wiki_contents），换成和执行步骤一致的显示名
  const label = toolLabel(approval.toolName);
  const target = step ? describeArguments(step.arguments, 120) : '';
  const Details = step
    ? slotItems('chat.tools').find((tool) => tool.name === approval.toolName)?.approval
    : undefined;
  const props = {
    requestKey: approval.id,
    title: approval.reason ? approval.reason.split(approval.toolName).join(label) : `要使用工具「${label}」`,
    description: `工具：${label}${target && !Details ? ` · 目标：${target}` : ''}`,
    ...(Details && step ? { callId: approval.callId ?? approval.id } : {}),
    canAnswer: () => approval.status === 'pending',
    onAllow: () => decide(approval.id, true, false),
    onReject: () => decide(approval.id, false, false),
    ...(rememberable
      ? {
          remember: {
            onAllow: () => decide(approval.id, true, true),
            onReject: () => decide(approval.id, false, false),
          },
        }
      : {}),
    t: approvalT,
    renderSlot: (name: string) =>
      name === 'conversation.approval.detail' && Details && step ? (
        <Details arguments={argumentsOf(step.arguments)} />
      ) : null,
    useDocumentPortal,
  };
  return <ApprovalCard {...(props as unknown as CardProps)} />;
}
