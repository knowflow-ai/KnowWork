/**
 * 默认模型（模型标签页工具栏的左边，和「添加模型」同一行）：对话默认、后台任务各一个小下拉，只列对话模型，
 * 选了马上保存（同系统设置里点主题色）。说明收进旁边的提示图标；表格里实际在用的那一行挂小标签（roleLabels）。
 * 原来靠别名约定（别名填 default），管理员看不出要起什么名字，2026-12-18 改成在这里选（server 的 models/defaults.py）。
 * - 对话默认：不选是「自动」（别名叫 default 的，没有就用最早添加的对话模型），下拉里写出现在落到的是哪个；
 * - 后台任务：问数 AI 起草这类没人在旁边等的批量活用它，不选跟对话默认；
 * - 选的停用了（模型或它的厂商）照样留着、写「已停用」，实际在用的按退路算（看表格里的标签）。
 */
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Info } from '@openai/apps-sdk-ui/components/Icon';
import { Tooltip } from '@openai/apps-sdk-ui/components/Tooltip';
import {
  setModelDefault,
  type Model,
  type ModelDefaults,
  type ModelPurpose,
  type Provider,
} from '../../../api/models';
import { FilterSelect } from '../../../ui/FilterSelect';
import { PURPOSES, usable } from './modelDefaults';
import { KEYS } from '../queries';
import { useAction } from '../useAction';

// 不选时的值：FilterSelect 把空串当成「没选」显示占位，这里「自动」要写出来
const AUTO = 'auto';

const HELP =
  '对话默认：新对话、没选模型时用它；自动是别名叫 default 的，没有就用最早添加的对话模型。' +
  '选了别的以后，别名叫 default 的那个在输入框里就选不到了，要用它请改个别名。' +
  '后台任务：问数 AI 起草这类没人在旁边等的批量活用它，可以选快一点、便宜一点的；不选跟对话默认。';

function unsetLabel(purpose: ModelPurpose, defaults: ModelDefaults, models: readonly Model[]): string {
  if (purpose === 'background') return '跟对话默认';
  const inUse = models.find((model) => model.id === defaults.inUse.chat);
  // 选了别的时「自动」会落到哪个不知道，只写「自动」
  return defaults.chat === null && inUse !== undefined ? `自动 · ${inUse.alias}` : '自动';
}

export function DefaultModels({
  models,
  providers,
  defaults,
}: {
  readonly models: readonly Model[];
  readonly providers: readonly Provider[];
  readonly defaults: ModelDefaults;
}) {
  const client = useQueryClient();
  // 用保存返回的整份更新页面；输入框的模型清单（标「默认」的那个）跟着刷新
  const save = useAction(
    async ({ purpose, modelId }: { purpose: ModelPurpose; modelId: string | null }) => {
      client.setQueryData(KEYS.modelDefaults, await setModelDefault(purpose, modelId));
    },
    { invalidate: [['chat-models']], success: '已保存默认模型', failure: '没能保存默认模型，请稍后重试' },
  );
  const chats = models.filter((model) => model.capabilities.includes('chat'));
  return (
    <section className="kw-default-models" aria-label="默认模型">
      {PURPOSES.map((purpose) => {
        const current = defaults[purpose.key] ?? AUTO;
        return (
          <span key={purpose.key} className="kw-default-model">
            <span className="kw-secondary">{purpose.short}</span>
            <FilterSelect
              label={purpose.label}
              width={purpose.width}
              options={[
                { value: AUTO, label: unsetLabel(purpose.key, defaults, models) },
                ...chats.map((model) => ({
                  value: model.id,
                  label: usable(model, providers) ? model.alias : `${model.alias}（已停用）`,
                })),
              ]}
              value={current}
              onChange={(value) => {
                if (value !== undefined && value !== current)
                  void save.run({ purpose: purpose.key, modelId: value === AUTO ? null : value });
              }}
            />
          </span>
        );
      })}
      <Tooltip content={HELP} compact>
        <Button color="secondary" variant="ghost" size="sm" uniform aria-label="默认模型说明">
          <Info />
        </Button>
      </Tooltip>
    </section>
  );
}
