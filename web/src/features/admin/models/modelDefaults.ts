/** 默认模型的用途表、模型能不能用、表格里挂的小标签（DefaultModels.tsx 与模型表格共用）。 */
import type { Model, ModelDefaults, ModelPurpose, Provider } from '../../../api/models';

interface Purpose {
  readonly key: ModelPurpose;
  /** 下拉前面的灰字 */
  readonly short: string;
  /** 下拉的名字（读屏、测试按它找） */
  readonly label: string;
  /** 表格里挂在实际在用那一行的小标签 */
  readonly tag: string;
  readonly width: number;
}

export const PURPOSES: readonly Purpose[] = [
  { key: 'chat', short: '对话默认', label: '对话默认模型', tag: '对话默认', width: 220 },
  { key: 'background', short: '后台任务', label: '后台任务模型', tag: '后台任务', width: 180 },
];

/** 这个模型此刻能不能用：模型和它的厂商都启用 */
export function usable(model: Model, providers: readonly Provider[]): boolean {
  return model.enabled && providers.find((p) => p.id === model.providerId)?.enabled !== false;
}

/**
 * 表格里这一行挂的小标签：此刻实际落到它的用途。后台任务和对话默认落到同一个时只挂「对话默认」
 * （工具栏上写着「跟对话默认」，同一行再挂一个是多余的）。
 */
export function roleLabels(model: Model, defaults: ModelDefaults | undefined): readonly string[] {
  if (defaults === undefined) return [];
  const { chat, background } = defaults.inUse;
  return PURPOSES.filter(
    (purpose) => defaults.inUse[purpose.key] === model.id && (purpose.key === 'chat' || background !== chat),
  ).map((purpose) => purpose.tag);
}
