/**
 * 插件详情里「联网搜索」的设置，照 模型 → 文档解析（ParserTab）的表单做：选搜索服务商、填本空间的 Key、测试、保存；
 * 网页读取默认自己抓（不要 Key、不收费），服务商能读取时可以改成交给它。下面列本月每个人的调用次数（自己抓的不计）。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { Select } from '@openai/apps-sdk-ui/components/Select';
import { Switch } from '@openai/apps-sdk-ui/components/Switch';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { readableError } from '../../../api/http';
import {
  getWebSearch,
  saveWebSearch,
  testWebSearch,
  validateWebSearchUrl,
  type WebFetchMode,
  type WebSearchProbe,
  type WebSearchProvider,
  type WebSearchSetting,
} from '../../../api/webSearch';
import { memberLabel } from '../../../api/workspace';
import { currentWorkspaceId } from '../../../stores/workspace';
import { DescriptionList } from '../../../ui/DescriptionList';
import { Field } from '../../../ui/Field';
import { NumberInput } from '../../../ui/NumberInput';
import { Skeleton } from '../../../ui/Skeleton';
import { StatusDot } from '../../../ui/StatusDot';
import { toast } from '../../../ui/toastStore';
import { useMembers } from '../queries';

const keyOf = (workspaceId: string) => ['admin', 'plugins', workspaceId, 'web-search'] as const;
/** 「不搜索」这一项的值（服务端是 null，选择框要字符串） */
const NONE = '';

function fetchOptions(provider: WebSearchProvider | undefined) {
  const local = {
    value: 'local',
    label: '自己抓',
    description: '云端对话在沙箱里抓，桌面端的本机对话在员工电脑上抓；不收费，能读内网网页',
  };
  return provider?.canFetch
    ? [
        local,
        {
          value: 'provider',
          label: `交给 ${provider.label} 读取`,
          description: '网址会发给服务商，按次收费；脚本渲染的网页读得更全，读不了内网网页',
        },
      ]
    : [local];
}

interface ProviderFieldsProps {
  readonly provider: WebSearchProvider;
  readonly apiKey: string;
  readonly onApiKey: (value: string) => void;
  readonly keyProblem?: string;
  /** 这一家存过 Key 时的末四位；换了服务商，原来的 Key 保存时会清掉，不算 */
  readonly saved: boolean;
  readonly last4: string | null;
  readonly baseUrl: string;
  readonly onBaseUrl: (value: string) => void;
  readonly urlProblem?: string;
  readonly count: number | null;
  readonly onCount: (value: number | null) => void;
  readonly sendQuestion: boolean;
  readonly onSendQuestion: (value: boolean) => void;
}

/** 选了服务商才有的几项 */
function ProviderFields(props: ProviderFieldsProps) {
  const { provider, saved, last4 } = props;
  const savedNote = saved ? `已设置${last4 ? `（末四位 ${last4}）` : ''}，不改就留空` : '';
  return (
    <>
      <Field
        label="API Key"
        help={[provider.keyHelp, savedNote].filter(Boolean).join('；')}
        error={props.keyProblem}
      >
        {(id) => (
          <Input
            id={id}
            type="password"
            autoComplete="off"
            value={props.apiKey}
            invalid={Boolean(props.keyProblem)}
            onChange={(event) => props.onApiKey(event.target.value)}
          />
        )}
      </Field>
      <Field label="服务地址" help="不填用服务商默认的地址" error={props.urlProblem}>
        {(id) => (
          <Input
            id={id}
            placeholder={provider.defaultBaseUrl}
            value={props.baseUrl}
            invalid={Boolean(props.urlProblem)}
            onChange={(event) => props.onBaseUrl(event.target.value)}
          />
        )}
      </Field>
      <Field label="每次搜索的来源数" help={`最多 ${provider.maxResults} 条`}>
        {(id) => (
          <NumberInput
            id={id}
            min={1}
            max={provider.maxResults}
            value={props.count}
            onChange={props.onCount}
          />
        )}
      </Field>
      <Switch
        label="搜索时带上用户的原话（结果更贴近问题，原话会发给服务商）"
        checked={props.sendQuestion}
        onCheckedChange={props.onSendQuestion}
      />
    </>
  );
}

function SettingForm({ setting }: { readonly setting: WebSearchSetting }) {
  const client = useQueryClient();
  const [providerId, setProviderId] = useState(setting.provider ?? NONE);
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(setting.baseUrl);
  const [count, setCount] = useState<number | null>(setting.count);
  const [sendQuestion, setSendQuestion] = useState(setting.sendQuestion);
  const [fetchMode, setFetchMode] = useState<WebFetchMode>(setting.fetchMode);
  const [keyProblem, setKeyProblem] = useState<string>();
  const [urlProblem, setUrlProblem] = useState<string>();
  const [probe, setProbe] = useState<WebSearchProbe>();
  const provider = setting.providers.find((item) => item.id === providerId);
  const saved = setting.apiKeySet && setting.provider === providerId;

  const save = useMutation({
    mutationFn: saveWebSearch,
    onSuccess: (next) => {
      client.setQueryData(keyOf(currentWorkspaceId()), next);
      toast.success('已保存，新开的对话生效');
    },
    onError: (error) => toast.error(readableError(error, '没能保存，请稍后重试')),
  });
  const test = useMutation({
    mutationFn: () => testWebSearch(providerId, baseUrl, apiKey.trim() || undefined),
    onSuccess: setProbe,
    onError: (error) => setProbe({ ok: false, message: readableError(error, '没有测成'), latencyMs: 0 }),
  });
  const check = () => {
    const key = provider && !saved && !apiKey.trim() ? '要填 API Key' : undefined;
    const url = provider ? validateWebSearchUrl(baseUrl) : undefined;
    setKeyProblem(key);
    setUrlProblem(url);
    return !key && !url;
  };
  const pickProvider = (id: string) => {
    setProviderId(id);
    setBaseUrl(id === setting.provider ? setting.baseUrl : '');
    setApiKey('');
    setProbe(undefined);
    setKeyProblem(undefined);
    setUrlProblem(undefined);
    if (!setting.providers.find((item) => item.id === id)?.canFetch) setFetchMode('local');
  };
  const submit = () => {
    if (!check()) return;
    save.mutate({
      provider: provider?.id ?? null,
      apiKey: apiKey.trim() || undefined,
      baseUrl: provider ? baseUrl : '',
      count: Math.min(count ?? 10, provider?.maxResults ?? 10),
      sendQuestion,
      fetchMode,
    });
  };
  return (
    <>
      <div className="kw-field-stack">
        <Field label="搜索服务商" help={provider?.description ?? '没选时对话里只能读网页，不能搜索'}>
          <Select
            block
            options={[
              { value: NONE, label: '不搜索，只读网页' },
              ...setting.providers.map((item) => ({ value: item.id, label: item.label })),
            ]}
            value={providerId}
            onChange={(option) => pickProvider(option.value)}
          />
        </Field>
        {provider ? (
          <ProviderFields
            provider={provider}
            apiKey={apiKey}
            onApiKey={setApiKey}
            keyProblem={keyProblem}
            saved={saved}
            last4={setting.apiKeyLast4}
            baseUrl={baseUrl}
            onBaseUrl={setBaseUrl}
            urlProblem={urlProblem}
            count={count}
            onCount={setCount}
            sendQuestion={sendQuestion}
            onSendQuestion={setSendQuestion}
          />
        ) : null}
        <Field label="网页读取">
          <Select
            block
            options={fetchOptions(provider)}
            value={fetchMode}
            onChange={(option) => setFetchMode(option.value as WebFetchMode)}
          />
        </Field>
      </div>
      {probe ? (
        <p className="kw-parser-probe">
          <StatusDot tone={probe.ok ? 'success' : 'error'}>{probe.message}</StatusDot>
          {probe.ok ? <span className="kw-secondary"> {probe.latencyMs} 毫秒</span> : null}
        </p>
      ) : null}
      <div className="kw-form-actions">
        {provider ? (
          <Button
            color="secondary"
            variant="outline"
            loading={test.isPending}
            onClick={() => {
              if (check()) test.mutate();
            }}
          >
            测试连接
          </Button>
        ) : null}
        <Button color="primary" loading={save.isPending} onClick={submit}>
          保存
        </Button>
      </div>
    </>
  );
}

function Usage({ setting }: { readonly setting: WebSearchSetting }) {
  const members = useMembers();
  const nameOf = (userId: string) => {
    const member = members.data?.find((item) => item.userId === userId);
    return member ? memberLabel(member) : userId;
  };
  if (setting.usage.length === 0) return null;
  return (
    <section className="kw-detail-section">
      <h3>本月调用服务商（{setting.usageMonth}）</h3>
      <DescriptionList
        items={setting.usage.map((row) => ({
          key: row.userId,
          label: nameOf(row.userId),
          value: `搜索 ${row.searches} 次，读取 ${row.fetches} 次`,
        }))}
      />
    </section>
  );
}

export function WebSearchSettings() {
  const setting = useQuery({ queryKey: keyOf(currentWorkspaceId()), queryFn: getWebSearch });
  if (setting.isPending) return <Skeleton rows={4} />;
  if (setting.isError)
    return (
      <p className="kw-secondary-text">{readableError(setting.error, '设置没有加载出来，请稍后重试')}</p>
    );
  return (
    <>
      <section className="kw-detail-section">
        <h3>设置</h3>
        {/* 保存后取回的值变了，换 key 让表单按新值重来 */}
        <SettingForm key={setting.data.updatedAt ?? ''} setting={setting.data} />
      </section>
      <Usage setting={setting.data} />
    </>
  );
}
