/**
 * 上游模型名：选好厂商就去读它有哪些模型，读到了从列表里选；没读到（服务没有这个接口、连不上、密钥不对）说明原因、退回手填。
 * 列表里没有的（刚上线、网关没列）也能手填。等列表时先给输入框，已经动手填了就不换成下拉框。
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { Select } from '@openai/apps-sdk-ui/components/Select';
import { listProviderModels, type ListedModel } from '../../../api/models';
import { readableError } from '../../../api/http';
import { Field } from '../../../ui/Field';
import { KEYS } from '../queries';

interface Props {
  readonly providerId: string;
  readonly value: string;
  readonly error?: string;
  readonly onType: (name: string) => void;
  /** before：换之前选中的那个，列表里没有时为 undefined */
  readonly onPick: (picked: ListedModel, before: ListedModel | undefined) => void;
}

export function ModelNameField({ providerId, value, error, onType, onPick }: Props) {
  const [manual, setManual] = useState(false);
  const listing = useQuery({
    // 挂在厂商下面：改了厂商的地址或密钥会一起重取
    queryKey: [...KEYS.providers, providerId, 'models'],
    queryFn: () => listProviderModels(providerId),
    enabled: Boolean(providerId),
    staleTime: 60_000,
    retry: false,
  });
  const models = listing.data?.ok ? listing.data.models : [];

  if (models.length > 0 && !manual) {
    const listed = models.map((m) => ({ value: m.name, label: m.name }));
    // 已有模型的名字不在列表里：照样显示出来，不当成没选
    const options =
      value && !models.some((m) => m.name === value) ? [{ value, label: value }, ...listed] : listed;
    return (
      <Field label="上游模型名" help={`从厂商读到 ${models.length} 个模型`} error={error}>
        <Select
          block
          options={options}
          value={value}
          placeholder="选择模型"
          searchPlaceholder="搜索模型"
          searchEmptyMessage="没有匹配的模型，可以手动填写"
          actions={[{ id: 'manual', label: '手动填写', onSelect: () => setManual(true) }]}
          onChange={(option) => {
            const picked = models.find((m) => m.name === option.value);
            if (picked)
              onPick(
                picked,
                models.find((m) => m.name === value),
              );
          }}
        />
      </Field>
    );
  }

  const reason = listing.isError ? readableError(listing.error, '请求失败') : listing.data?.message;
  const help =
    models.length > 0 ? (
      <Button color="secondary" variant="ghost" size="sm" onClick={() => setManual(false)}>
        从列表选择
      </Button>
    ) : listing.isFetching ? (
      '正在读取厂商的模型列表…'
    ) : reason ? (
      `没读到模型列表（${reason}），请手动填写`
    ) : undefined;
  return (
    <Field label="上游模型名" help={help} error={error}>
      {(id) => (
        <Input
          id={id}
          placeholder="例如 deepseek-chat"
          value={value}
          invalid={Boolean(error)}
          onChange={(event) => {
            setManual(true);
            onType(event.target.value);
          }}
        />
      )}
    </Field>
  );
}
