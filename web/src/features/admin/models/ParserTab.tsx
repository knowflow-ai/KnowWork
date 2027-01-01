/**
 * 模型 → 文档解析：配置解析服务（会话附件与扩展解析 PDF、Word、PPT 用）。保存后几秒内生效，不用重启；
 * 没在这里配时用部署时的环境变量。部署方式内置的是本地部署的 MinerU：填地址，令牌只在前面有网关要求时才填；
 * 扩展登记了别的部署方式时多出「部署方式」，选了它地址固定、只填令牌（必填），并写明它的提醒。令牌保存后只显示末四位。
 */
import { Alert } from '@openai/apps-sdk-ui/components/Alert';
import { Warning } from '@openai/apps-sdk-ui/components/Icon';
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { Select } from '@openai/apps-sdk-ui/components/Select';
import { Switch } from '@openai/apps-sdk-ui/components/Switch';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { readableError } from '../../../api/http';
import {
  getDocumentParser,
  MINERU_TIERS,
  PARSER_BACKENDS,
  PARSER_LANGS,
  saveDocumentParser,
  SELF_HOSTED,
  testDocumentParser,
  validateParserUrl,
  validateServerUrl,
  type DocumentParser,
  type ParserBackend,
  type ParserKindOption,
  type ParserProbe,
} from '../../../api/documentParser';
import { Empty } from '../../../ui/Empty';
import { Field } from '../../../ui/Field';
import { NumberInput } from '../../../ui/NumberInput';
import { Skeleton } from '../../../ui/Skeleton';
import { StatusDot } from '../../../ui/StatusDot';
import { toast } from '../../../ui/toastStore';

const KEY = ['admin', 'document-parser'] as const;

function sourceNote(parser: DocumentParser): string {
  if (parser.source === 'settings') {
    if (!parser.available)
      return '现在保存的部署方式用不了（提供它的扩展没有启用），PDF、Word、PPT 暂时解析不了；换一种部署方式保存。';
    return parser.enabled ? '正在使用这里的配置。' : '这里停用了文档解析：PDF、Word、PPT 暂时不解析。';
  }
  if (parser.source === 'env') {
    return `现在用的是部署时的环境变量（${parser.baseUrl}）；在这里保存后以这里为准。`;
  }
  return '还没有配置：对话附件里的 PDF、Word、PPT 不会另外解析出 Markdown，知识库里这几种文档解析不了。';
}

interface SelfHostedProps {
  readonly baseUrl: string;
  readonly probe?: ParserProbe;
  readonly onBaseUrl: (value: string) => void;
  readonly problem?: string;
  readonly backend: ParserBackend;
  readonly onBackend: (value: ParserBackend) => void;
  readonly serverUrl: string;
  readonly onServerUrl: (value: string) => void;
  readonly serverProblem?: string;
}

/** 本地部署才有的三项：地址、解析模式、VLM 服务地址 */
function SelfHostedFields(props: SelfHostedProps) {
  return (
    <>
      <Field
        label="MinerU 地址"
        error={props.problem}
        help="支持 MinerU 3.x 和 4.5.8。测试连接后自动识别版本，业务服务与 worker 都要能访问到"
      >
        {(id) => (
          <Input
            id={id}
            placeholder="http://mineru:8000"
            value={props.baseUrl}
            invalid={Boolean(props.problem)}
            onChange={(event) => props.onBaseUrl(event.target.value)}
          />
        )}
      </Field>
      {props.backend.startsWith('v4-') ? (
        <Field
          label="PDF 与图片解析档位"
          help="默认使用 Advanced，支持插图说明和图表提取。图片分析由 MinerU 4.5.8 服务端统一开启。Word、PPT 和表格固定使用 Flash。"
        >
          <Select
            block
            options={[
              { value: 'v4-auto', label: '自动（由解析服务选择）' },
              ...(props.probe?.tiers ?? MINERU_TIERS).map((t) => ({
                value: 'v4-' + t,
                label: t[0]!.toUpperCase() + t.slice(1),
              })),
            ]}
            value={props.backend}
            onChange={(option) => props.onBackend(option.value as ParserBackend)}
          />
        </Field>
      ) : (
        <>
          <Field
            label="解析模式"
            help="会话附件与知识库都按这里的模式解析；自动时各按用途选。hybrid 自动判断版面效果不好时，可以改用 VLM"
          >
            <Select
              block
              options={PARSER_BACKENDS.map((b) => ({ ...b }))}
              value={props.backend}
              onChange={(option) => props.onBackend(option.value as ParserBackend)}
            />
          </Field>
          <Field
            label="VLM 服务地址"
            error={props.serverProblem}
            help="MinerU 的 VLM 推理服务（sglang 或 vllm，常见 30000 端口）。这是 MinerU 去访问的地址，和 MinerU 装在同一台机器时填 http://127.0.0.1:30000。VLM、hybrid 模式必填；自动模式下不填就用 pipeline"
          >
            {(id) => (
              <Input
                id={id}
                placeholder="http://127.0.0.1:30000"
                value={props.serverUrl}
                invalid={Boolean(props.serverProblem)}
                onChange={(event) => props.onServerUrl(event.target.value)}
              />
            )}
          </Field>
        </>
      )}
    </>
  );
}

interface TokenProps {
  readonly option: ParserKindOption;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly error?: string;
  /** 这种部署方式下存过令牌（换了部署方式，原来的令牌保存时会清掉，不算） */
  readonly saved: boolean;
  readonly last4: string | null;
  readonly cleared: boolean;
}

function TokenField({ option, value, onChange, error, saved, last4, cleared }: TokenProps) {
  const savedNote = saved ? `已设置令牌${last4 ? `（末四位 ${last4}）` : ''}，不改就留空` : '';
  const help = option.fixedUrl
    ? [option.tokenHelp, savedNote].filter(Boolean).join('；')
    : savedNote || 'MinerU 前面有网关要求令牌时才填，一般留空';
  return (
    <Field label={option.fixedUrl ? 'Token' : '访问令牌'} help={help} error={error}>
      {(id) => (
        <Input
          id={id}
          type="password"
          autoComplete="off"
          value={value}
          disabled={cleared}
          invalid={Boolean(error)}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

function ParserForm({ parser }: { readonly parser: DocumentParser }) {
  const client = useQueryClient();
  const [kind, setKind] = useState(parser.available ? parser.kind : SELF_HOSTED);
  const [enabled, setEnabled] = useState(parser.source === 'none' ? true : parser.enabled);
  // 存的是别的部署方式时，地址栏不带出它的固定地址（切到本地部署要自己填）
  const savedSelfHosted = parser.kind === SELF_HOSTED;
  const [baseUrl, setBaseUrl] = useState(savedSelfHosted ? parser.baseUrl : '');
  const [serverUrl, setServerUrl] = useState(parser.serverUrl);
  const [backend, setBackend] = useState<ParserBackend>(parser.backend);
  const [serverProblem, setServerProblem] = useState<string>();
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [lang, setLang] = useState(parser.lang);
  const [concurrency, setConcurrency] = useState<number | null>(parser.maxConcurrency);
  const [problem, setProblem] = useState<string>();
  const [tokenProblem, setTokenProblem] = useState<string>();
  const [probe, setProbe] = useState<ParserProbe>();
  const option = parser.kinds.find((k) => k.kind === kind) ?? parser.kinds[0];
  const fixed = option?.fixedUrl ?? false;
  const savedHere = parser.apiKeySet && parser.kind === kind;
  const save = useMutation({
    mutationFn: saveDocumentParser,
    onSuccess: (saved) => {
      client.setQueryData(KEY, saved);
      toast.success('文档解析配置已保存，几秒内生效');
    },
    onError: (error) => toast.error(readableError(error, '配置没能保存')),
  });
  const test = useMutation({
    mutationFn: (input: { kind: string; address: string; token?: string }) =>
      testDocumentParser(input.kind, input.address, input.token),
    onSuccess: (result, input) => {
      if (
        input.kind !== kind ||
        input.address !== (fixed ? '' : baseUrl) ||
        input.token !== (clearKey && !fixed ? '' : apiKey.trim() || undefined)
      )
        return;
      setProbe(result);
      if (!result.ok || fixed) return;
      if (result.version === '4.5.8') {
        setBackend((current) =>
          current === 'v4-auto' || result.tiers?.some((t) => 'v4-' + t === current) ? current : 'v4-advanced',
        );
        setServerProblem(undefined);
      } else if (backend.startsWith('v4-')) setBackend('auto');
    },
    onError: (error) => setProbe({ ok: false, message: readableError(error, '没有测成'), latencyMs: 0 }),
  });
  const check = () => {
    const found = enabled && !fixed ? validateParserUrl(baseUrl) : undefined;
    const vlm =
      fixed || backend.startsWith('v4-')
        ? undefined
        : validateServerUrl(serverUrl, enabled ? backend : 'auto');
    const token = fixed && enabled && !savedHere && !apiKey.trim() ? '要填 Token' : undefined;
    setProblem(found);
    setServerProblem(vlm);
    setTokenProblem(token);
    return !found && !vlm && !token;
  };
  const submit = () => {
    if (!check()) return;
    save.mutate({
      kind,
      enabled,
      baseUrl: fixed ? '' : baseUrl.trim() || (savedSelfHosted ? parser.baseUrl : ''),
      serverUrl: fixed || backend.startsWith('v4-') ? '' : serverUrl.trim(),
      backend: fixed ? 'auto' : backend,
      apiKey: !fixed && clearKey ? '' : apiKey.trim() || undefined,
      lang,
      maxConcurrency: concurrency ?? 3,
    });
  };
  return (
    <div className="kw-system-section">
      <p className="kw-secondary">{sourceNote(parser)}</p>
      <div className="kw-field-stack">
        <Switch label="启用文档解析" checked={enabled} onCheckedChange={setEnabled} />
        {parser.kinds.length > 1 ? (
          <Field label="部署方式">
            <Select
              block
              options={parser.kinds.map((k) => ({ value: k.kind, label: k.label }))}
              value={kind}
              onChange={(picked) => {
                setKind(picked.value);
                setProbe(undefined);
                setTokenProblem(undefined);
              }}
            />
          </Field>
        ) : null}
        {fixed && option?.notice ? (
          <Alert color="caution" variant="soft" description={option.notice} />
        ) : null}
        {fixed ? null : (
          <SelfHostedFields
            baseUrl={baseUrl}
            probe={probe}
            onBaseUrl={(value) => {
              setBaseUrl(value);
              setProbe(undefined);
              if (backend.startsWith('v4-')) setBackend('auto');
            }}
            problem={problem}
            backend={backend}
            onBackend={(value) => {
              setBackend(value);
              setServerProblem(undefined);
            }}
            serverUrl={serverUrl}
            onServerUrl={setServerUrl}
            serverProblem={serverProblem}
          />
        )}
        {option ? (
          <TokenField
            option={option}
            value={apiKey}
            onChange={(value) => {
              setApiKey(value);
              setProbe(undefined);
            }}
            error={tokenProblem}
            saved={savedHere}
            last4={parser.apiKeyLast4}
            cleared={!fixed && clearKey}
          />
        ) : null}
        {savedHere && !fixed ? (
          <Switch
            label="清除已保存的令牌"
            checked={clearKey}
            onCheckedChange={(value) => {
              setClearKey(value);
              setProbe(undefined);
            }}
          />
        ) : null}
        {(fixed || !backend.startsWith('v4-')) && (
          <Field label="识别语言" help="扫描件、图片里文字的语言">
            <Select
              block
              options={[...PARSER_LANGS]}
              value={lang}
              onChange={(picked) => setLang(picked.value)}
            />
          </Field>
        )}
        <Field
          label="同时解析上限"
          help={
            fixed || !backend.startsWith('v4-')
              ? '限制同时提交的文件数，附件与知识库共用'
              : '限制平台同时提交的文件数，附件与知识库共用。服务端并发请在 MinerU 部署时配置。'
          }
        >
          {(id) => <NumberInput id={id} min={1} max={64} value={concurrency} onChange={setConcurrency} />}
        </Field>
      </div>
      {probe ? (
        <p className="kw-parser-probe">
          <StatusDot tone={probe.ok ? 'success' : 'error'}>{probe.message}</StatusDot>
          {probe.ok ? <span className="kw-secondary"> {probe.latencyMs} 毫秒</span> : null}
        </p>
      ) : null}
      <div className="kw-form-actions">
        <Button
          color="secondary"
          variant="outline"
          loading={test.isPending}
          onClick={() => {
            if (fixed || !validateParserUrl(baseUrl) || check())
              test.mutate({
                kind,
                address: fixed ? '' : baseUrl,
                token: clearKey && !fixed ? '' : apiKey.trim() || undefined,
              });
          }}
        >
          测试连接
        </Button>
        <Button color="primary" loading={save.isPending} disabled={test.isPending} onClick={submit}>
          保存
        </Button>
      </div>
    </div>
  );
}

export function ParserTab() {
  const parser = useQuery({ queryKey: KEY, queryFn: getDocumentParser });
  if (parser.isPending) return <Skeleton rows={5} />;
  if (parser.isError)
    return <Empty area icon={<Warning />} title="没能加载配置" description="请稍后刷新重试" />;
  // 保存后取回的值变了，换 key 让表单按新值重来
  return <ParserForm key={`${parser.data.source}-${parser.data.updatedAt ?? ''}`} parser={parser.data} />;
}
