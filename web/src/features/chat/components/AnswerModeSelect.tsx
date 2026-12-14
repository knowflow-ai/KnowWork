/**
 * 回答方式（智能体 / 快速问答，以及扩展登记的）：输入框底行「+」和 @ 后面一个描边的小下拉，常驻显示当前模式
 * （照 ChatGPT 输入框的工具位）。点开每项前面是它的图标、下面一句说明，选中的在最右边打勾。
 * 更早收在「+」菜单里、选了快速问答才出一个标签，用户看不到还有别的模式；后来挪到框外左上角，像一块游离的标签。
 * 回答方式是全局的选择，换对话也沿用（stores/answerMode）。可选项按空间从服务端取，取到之前是内置两种。
 * 会话预设（例如造插件的创造模式，扩展经插槽 chat.presets 登记）也是这里的一项（照官方：模式选择器里有创造模式）：
 * 新对话页能选，选了就按智能体答、建对话时带上预设；预设是会话级的，已有对话里固定显示、不能换。
 */
import { useEffect, type ComponentType, type ReactNode, type SVGProps } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Agent, Chat, Check, Flash, Sparkles } from '@openai/apps-sdk-ui/components/Icon';
import { Select } from '@openai/apps-sdk-ui/components/Select';
import { listAnswerModes } from '../../../api/conversations';
import { effectiveAnswerMode, useAnswerMode } from '../../../stores/answerMode';
import { useWorkspaceStore } from '../../../stores/workspace';
import { slotItems, type ChatPresetItem } from '../../../slots/registry';

/** 下拉里的会话预设：items 能选的（已有对话只给它自己那一个），value 选中的，onChange 换（不给就是固定的） */
export interface PresetChoice {
  readonly items: readonly ChatPresetItem[];
  readonly value?: string;
  readonly onChange?: (key: string | undefined) => void;
}

const PRESET = 'preset:';

export const ANSWER_MODE_LABEL = '回答方式';
const STALE_MS = 5 * 60_000;

// 说明包一层自己的样式：组件库把说明放在普通的块里，字号、颜色和模式名一样，选中那项加粗时说明也跟着加粗。
// 名字前面有图标，说明往右缩一个图标的宽度，和名字对齐
const described = (text: string) => <span className="kw-answer-mode-description is-indented">{text}</span>;
// 内置两种各有图标；扩展登记的回答方式由扩展经插槽 chat.answerModes 给自己的图标（问数是图表），没给的用通用的对话图标。
// 原来扩展的一律用插件图标，和插件撞
type ModeIcon = ComponentType<SVGProps<SVGSVGElement>>;

const ICONS: Record<string, ModeIcon> = { agent: Agent, quick: Flash };

function iconOf(id: string): ModeIcon {
  return ICONS[id] ?? slotItems('chat.answerModes').find((item) => item.id === id)?.Icon ?? Chat;
}

interface ModeItem {
  readonly value: string;
  readonly label: string;
  readonly description: ReactNode;
  readonly Icon: ModeIcon;
  readonly selected: boolean;
}

/**
 * 下拉里的一项：名字前面带它的图标（和收起时按钮上的同一个），选中的在最右边打勾（照 ChatGPT 的选择器）。
 * 组件库自己在左边留了一格放勾，有了图标以后两列标记挤在一起、没选中的几项左边空着，样式里把那一格藏掉（chat.css）
 */
function ModeOption({ label, Icon, selected }: ModeItem) {
  return (
    <span className="kw-answer-mode-option">
      <Icon aria-hidden="true" />
      {label}
      {selected ? <Check aria-hidden="true" className="kw-answer-mode-check" /> : null}
    </span>
  );
}

/** locked：固定为这个回答方式（例如在用户电脑上执行的对话只有智能体），照常显示、不可改。 */
export function AnswerModeSelect({
  disabled,
  locked,
  preset,
}: {
  readonly disabled?: boolean;
  readonly locked?: string;
  readonly preset?: PresetChoice;
}) {
  const mode = useAnswerMode((s) => s.mode);
  const options = useAnswerMode((s) => s.options);
  const setMode = useAnswerMode((s) => s.setMode);
  const setOptions = useAnswerMode((s) => s.setOptions);
  const workspaceId = useWorkspaceStore((s) => s.id);
  const { data } = useQuery({
    queryKey: ['answer-modes', workspaceId],
    queryFn: listAnswerModes,
    staleTime: STALE_MS,
  });
  useEffect(() => {
    if (data) setOptions(data);
  }, [data, setOptions]);
  const fixedPreset = preset?.value !== undefined && preset.onChange === undefined;
  const value =
    locked ?? (preset?.value !== undefined ? PRESET + preset.value : effectiveAnswerMode(mode, options));
  const items: ModeItem[] = [
    // 已有的预设对话只列它自己（固定）；其余照常列回答方式
    ...(fixedPreset
      ? []
      : options.map((option) => ({
          value: option.id,
          label: option.label,
          description: described(option.description),
          Icon: iconOf(option.id),
          selected: option.id === value,
        }))),
    ...(preset?.items ?? []).map((item) => ({
      value: PRESET + item.key,
      label: item.label,
      description: described(item.description ?? ''),
      Icon: Sparkles,
      selected: PRESET + item.key === value,
    })),
  ];
  const choose = (next: string) => {
    if (next.startsWith(PRESET)) {
      // 预设按智能体答（例如创造模式要读写文件、跑自查）
      setMode('agent');
      preset?.onChange?.(next.slice(PRESET.length));
      return;
    }
    preset?.onChange?.(undefined);
    setMode(next);
  };
  return (
    // 组件库的 Select 不转发 aria-label：包一层以「回答方式」命名的 group，读屏与测试都按它找
    <div role="group" aria-label={ANSWER_MODE_LABEL} className="kw-answer-mode">
      {/* 在输入框底行，「+」和 @ 后面：描边圆角和旁边的图标按钮分得开，一看就是可以换的；向上展开（同右边的模型下拉） */}
      <Select
        variant="outline"
        pill
        size="sm"
        block={false}
        side="top"
        align="start"
        listWidth={280}
        disabled={disabled || locked !== undefined || fixedPreset}
        TriggerStartIcon={value.startsWith(PRESET) ? Sparkles : iconOf(value)}
        options={items}
        OptionView={ModeOption}
        value={value}
        onChange={(option) => choose(option.value)}
      />
    </div>
  );
}
