/** 从厂商的模型列表里选了一个之后，表单里哪些项跟着填。 */
import type { ListedModel, ModelInput } from '../../../api/models';

type Filled = Pick<ModelInput, 'name' | 'alias' | 'contextLength' | 'maxOutputTokens'>;

/** 由模型名得出别名：去掉「组织/」前缀，别名里不能有的字符换成连字符。 */
export function aliasFrom(name: string): string {
  return (name.split('/').pop() ?? name).replace(/[^A-Za-z0-9_.:-]+/g, '-').slice(0, 64);
}

/** 对方给了长度就用；没给时，框里还是上一个选中的模型带来的就清掉，管理员自己填的留着。 */
const length = (current: number | null, picked: number | null, before: number | null | undefined) =>
  picked ?? (before != null && current === before ? null : current);

/** 新建时换了厂商：上一家的模型名不再适用，清掉；别名是跟着它自动填的，连同带来的长度一起清，自己起的别名留着。 */
export function afterProviderChange(values: Filled): Filled {
  const auto = values.name !== '' && values.alias === aliasFrom(values.name);
  return auto ? { name: '', alias: '', contextLength: null, maxOutputTokens: null } : { ...values, name: '' };
}

/**
 * before 是换之前选中的那个（列表里有的话）。别名只在新建时填：空着、或者还是上一次自动填的才换；
 * 已有模型的别名别处在引用，不动。
 */
export function afterPick(
  values: Filled,
  picked: ListedModel,
  before: ListedModel | undefined,
  editing: boolean,
): Filled {
  const untouched = !values.alias.trim() || (before !== undefined && values.alias === aliasFrom(before.name));
  return {
    name: picked.name,
    alias: !editing && untouched ? aliasFrom(picked.name) : values.alias,
    contextLength: length(values.contextLength, picked.contextLength, before?.contextLength),
    maxOutputTokens: length(values.maxOutputTokens, picked.maxOutputTokens, before?.maxOutputTokens),
  };
}
