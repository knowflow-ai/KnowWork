/**
 * 提问卡片：Agent 执行中途向用户要信息、要决定。形态照审批卡片：中性边框、图标、问题、底部左侧说明右侧动作。
 * - 一次提问可以有几题，一起提交；单选用单选框，多选用复选框，「其他」填文字；
 * - 单选题填了文字就以文字为准（官方约定：单选的 custom 替代选项），选了选项就清掉文字；
 * - 模型按官方约定在推荐选项的标签末尾加「(Recommended)」，显示时换成「推荐」标记，提交时照官方去掉标记（questionText）；
 *   官方页面还会默认勾上推荐项，那是界面交互，我们照 ChatGPT 规范不默认勾选。
 * - 每题都能跳过（照官方网页客户端 dsh-client-ui-user-questions：答了或跳过了才能提交，跳过的发 selected 为空、
 *   不带文字）。题目自己说「可以不填」的，不用硬填一句才能提交；跳过以后再选、再填就算答了。
 * - 题目里的 [文字](路径) 指到文件的，和回答里的文件链接一样点开在右侧预览（要人看着文件做决定的提问，例如确认结果）；
 *   别的照原文显示，不当 Markdown 排版（题目在 legend 里，只放得下行内的东西）。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Checkbox } from '@openai/apps-sdk-ui/components/Checkbox';
import { QuestionMarkCircle } from '@openai/apps-sdk-ui/components/Icon';
import { RadioGroup } from '@openai/apps-sdk-ui/components/RadioGroup';
import { Textarea } from '@openai/apps-sdk-ui/components/Textarea';
import { MAX_ANSWER_LENGTH, type QuestionAnswer } from '../../../api/conversations';
import type { QuestionAnswerView, QuestionItemView, QuestionOptionView, QuestionView } from '../events/types';
import { fileTarget } from './fileLinks';
import { FileLink } from './Markdown';
import { answerText, displayLabel, SKIPPED, submittedLabel } from './questionText';

const LINK = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;

/** 题目文字：[文字](路径) 指到文件的变成文件链接，别的照原文 */
function QuestionText({ text }: { readonly text: string }) {
  const parts: (string | { label: string; path: string; line?: number })[] = [];
  let at = 0;
  for (const match of text.matchAll(LINK)) {
    const target = fileTarget(match[2] ?? '');
    if (!target) continue;
    parts.push(text.slice(at, match.index), { label: match[1] ?? '', ...target });
    at = (match.index ?? 0) + match[0].length;
  }
  parts.push(text.slice(at));
  return (
    <>
      {parts.map((part, i) =>
        typeof part === 'string' ? (
          part
        ) : (
          <FileLink key={i} target={{ path: part.path, line: part.line }}>
            {part.label}
          </FileLink>
        ),
      )}
    </>
  );
}

interface Props {
  readonly question: QuestionView;
  /** 返回是否提交成功；失败由调用方提示，卡片恢复可提交。 */
  readonly onAnswer: (answers: readonly QuestionAnswer[]) => Promise<boolean>;
}

interface Draft {
  readonly selected: readonly string[];
  readonly custom: string;
  readonly skipped?: boolean;
}

const EMPTY: Draft = { selected: [], custom: '' };

const CLOSED_TEXT: Record<NonNullable<QuestionView['closedReason']>, string> = {
  timeout: '等待超时，这个问题已失效',
  cancelled: '已失效',
  interrupted: '运行时重启过，这个问题没等到回答，请在输入框里直接回复',
  expired: '这个问题已经结束，请在输入框里直接回复',
};

function OptionLabel({ option }: { readonly option: QuestionOptionView }) {
  const { text, recommended } = displayLabel(option.label);
  return (
    <span className="kw-question-option">
      <span>
        {text}
        {recommended ? <span className="kw-question-tag">推荐</span> : null}
      </span>
      {option.description ? <span className="kw-question-desc">{option.description}</span> : null}
    </span>
  );
}

function filled(draft: Draft): boolean {
  return draft.selected.length > 0 || draft.custom.trim().length > 0;
}

/** 答了或跳过了（官方的 completed） */
function settled(draft: Draft): boolean {
  return filled(draft) || draft.skipped === true;
}

function toAnswer(item: QuestionItemView, draft: Draft): QuestionAnswer {
  if (draft.skipped && !filled(draft)) return { id: item.id, selected: [] };
  const custom = draft.custom.trim();
  // 单选题填了文字时 selected 必须为空（官方约定），选项与文字在界面上本就互斥，这里再兜一次
  const selected =
    !item.multiSelect && custom ? [] : draft.selected.map((label) => submittedLabel(item.options, label));
  return custom ? { id: item.id, selected, custom } : { id: item.id, selected };
}

interface FieldProps {
  readonly item: QuestionItemView;
  readonly draft: Draft;
  readonly disabled: boolean;
  readonly onChange: (draft: Draft) => void;
}

function QuestionField({ item, draft, disabled, onChange }: FieldProps) {
  const onCustom = (custom: string) =>
    onChange(
      item.multiSelect || !custom.trim() ? { ...draft, custom, skipped: false } : { selected: [], custom },
    );
  const toggle = (label: string, checked: boolean) =>
    onChange({
      ...draft,
      skipped: false,
      selected: checked ? [...draft.selected, label] : draft.selected.filter((value) => value !== label),
    });
  const hasOptions = item.options.length > 0;
  return (
    <fieldset className="kw-question-item" disabled={disabled}>
      <legend className="kw-question-title">
        {item.header ? <span className="kw-question-header">{item.header}</span> : null}
        <QuestionText text={item.question} />
      </legend>
      {/* 跳过放在题目下面一行的右边；跳过了写一句，再选、再填就取消跳过（onChange 里的 skipped 都不带） */}
      {!filled(draft) ? (
        <div className="kw-question-skip">
          {draft.skipped ? <span className="kw-question-desc">这题跳过了，提交时不回答它</span> : null}
          <Button
            color="secondary"
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => onChange({ ...EMPTY, skipped: !draft.skipped })}
          >
            {draft.skipped ? '不跳过' : '跳过'}
          </Button>
        </div>
      ) : null}
      {item.detail ? <div className="kw-question-desc">{item.detail}</div> : null}
      {hasOptions && item.multiSelect ? (
        <div className="kw-question-options">
          {item.options.map((option) => (
            <Checkbox
              key={option.label}
              checked={draft.selected.includes(option.label)}
              disabled={disabled}
              onCheckedChange={(checked) => toggle(option.label, checked)}
              label={<OptionLabel option={option} />}
            />
          ))}
        </div>
      ) : null}
      {hasOptions && !item.multiSelect ? (
        <RadioGroup
          className="kw-question-options"
          aria-label={item.question}
          direction="col"
          // 填了文字时一个都不选：值给空串，不能给 undefined（会变成不受控）
          value={draft.selected[0] ?? ''}
          disabled={disabled}
          onChange={(value) => onChange({ selected: [value], custom: '' })}
        >
          {item.options.map((option) => (
            <RadioGroup.Item key={option.label} value={option.label}>
              <OptionLabel option={option} />
            </RadioGroup.Item>
          ))}
        </RadioGroup>
      ) : null}
      <Textarea
        className="kw-question-input"
        aria-label={`回答：${item.question}`}
        placeholder={
          !hasOptions ? '输入你的回答' : item.multiSelect ? '其他（可选）' : '其他（填写后以此为准）'
        }
        rows={1}
        autoResize
        maxRows={6}
        maxLength={MAX_ANSWER_LENGTH}
        value={draft.custom}
        disabled={disabled}
        onChange={(event) => onCustom(event.target.value)}
      />
    </fieldset>
  );
}

function ReadOnlyItem({
  item,
  answer,
}: {
  readonly item: QuestionItemView;
  readonly answer?: QuestionAnswerView;
}) {
  const reply = answerText(answer);
  return (
    <div className="kw-question-item">
      <div className="kw-question-title">
        {item.header ? <span className="kw-question-header">{item.header}</span> : null}
        <QuestionText text={item.question} />
      </div>
      {reply ? <div className="kw-question-reply">你的回答：{reply}</div> : null}
    </div>
  );
}

function footText(question: QuestionView, sent: boolean): string {
  if (question.status === 'answered') return '已回答';
  if (question.status === 'pending' && sent) return '已提交，等智能体接收';
  if (question.status === 'closed') return CLOSED_TEXT[question.closedReason ?? 'cancelled'];
  return question.continued ? '智能体先继续做别的了，你回答后会接着处理' : '回答后智能体接着执行';
}

export function QuestionCard({ question, onAnswer }: Props) {
  const [drafts, setDrafts] = useState<Readonly<Record<string, Draft>>>({});
  const [busy, setBusy] = useState(false);
  // 提交成功到「已回答」事件到达之间锁住卡片：这时再提交，后端会说问题已结束
  const [sent, setSent] = useState(false);
  const pending = question.status === 'pending';
  const draftOf = (id: string) => drafts[id] ?? EMPTY;
  const complete = question.questions.every((item) => settled(draftOf(item.id)));
  const submit = async () => {
    setBusy(true);
    try {
      setSent(await onAnswer(question.questions.map((item) => toAnswer(item, draftOf(item.id)))));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="kw-question" aria-label="需要你回答的问题">
      <div className="kw-question-head">
        <QuestionMarkCircle className="kw-approval-icon" aria-hidden />
        <div className="kw-question-body">
          {question.questions.map((item) =>
            pending ? (
              <QuestionField
                key={item.id}
                item={item}
                draft={draftOf(item.id)}
                disabled={busy || sent}
                onChange={(draft) => setDrafts((current) => ({ ...current, [item.id]: draft }))}
              />
            ) : (
              <ReadOnlyItem
                key={item.id}
                item={item}
                answer={question.answers?.find((a) => a.id === item.id)}
              />
            ),
          )}
        </div>
      </div>
      <div className="kw-question-foot">
        <span className="kw-question-desc">{footText(question, sent)}</span>
        {pending && !sent ? (
          <Button color="primary" onClick={() => void submit()} loading={busy} disabled={!complete || busy}>
            提交回答
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/** 答完的问题照 ChatGPT 画成你的一条回复：右对齐的用户气泡，一题一行「题目标签：回答」（只有一题时只写回答） */
export function QuestionReplyBubble({ question }: { readonly question: QuestionView }) {
  const single = question.questions.length === 1;
  return (
    <div className="kw-user-row">
      <div className="kw-user-bubble kw-question-reply" aria-label="你的回答">
        {question.questions.map((item) => {
          const reply = answerText(question.answers?.find((a) => a.id === item.id));
          const text = reply && reply !== SKIPPED ? reply : '跳过';
          const label = item.header ?? (single ? undefined : item.question);
          return <div key={item.id}>{label ? `${label}：${text}` : text}</div>;
        })}
      </div>
    </div>
  );
}
