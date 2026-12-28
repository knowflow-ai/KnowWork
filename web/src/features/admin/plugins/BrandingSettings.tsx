/**
 * 「品牌定制」的配置：名称、主题色、智能体介绍改完一起保存；Logo 选了图就换。整套部署一份，只有系统管理员打得开。
 * 品牌包把这些存成一个文件，在另一套部署导入（或首次启动前放进部署目录）就能用。
 */
import { Fragment, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { FileUpload } from '@openai/apps-sdk-ui/components/Icon';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { Textarea } from '@openai/apps-sdk-ui/components/Textarea';
import { downloadFrom, readableError } from '../../../api/http';
import {
  BRAND_PACKAGE_URL,
  DEFAULT_BRAND,
  DEFAULT_MARK,
  getBrandConfig,
  importBrandPackage,
  MAX_BRAND_NAME,
  MAX_PERSONA,
  resetLogo,
  saveBrand,
  THEME_COLORS,
  uploadLogo,
  validateBrandName,
  validateLogo,
  type BrandConfig,
  type BrandText,
} from '../../../api/system';
import { confirm } from '../../../ui/confirmStore';
import { Field } from '../../../ui/Field';
import { Skeleton } from '../../../ui/Skeleton';
import { toast } from '../../../ui/toastStore';
import { slotItems } from '../../../slots/registry';
import { BRAND_CONFIG_KEY, BRAND_KEY } from '../../brand/queries';

function useBrandChange<Value>(fn: (value: Value) => Promise<BrandConfig>, success: string, failure: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (config) => {
      client.setQueryData(BRAND_CONFIG_KEY, config);
      // 侧栏、标签页、主题色跟着换
      void client.invalidateQueries({ queryKey: BRAND_KEY });
      toast.success(success);
    },
    onError: (error) => toast.error(readableError(error, failure)),
  });
}

function LogoField({ config }: { readonly config: BrandConfig }) {
  const picker = useRef<HTMLInputElement>(null);
  const upload = useBrandChange(uploadLogo, 'Logo 已更新', 'Logo 没能上传，请稍后重试');
  const reset = useBrandChange(resetLogo, '已恢复默认 Logo', '没能恢复，请稍后重试');
  const pick = (file: File | undefined) => {
    if (!file) return;
    const problem = validateLogo(file);
    if (problem) toast.warning(problem);
    else upload.mutate(file);
  };
  return (
    <Field label="Logo" help="建议用方形图标，选好就换上；PNG、JPEG、WebP 或 SVG，不超过 512 KB">
      <div className="kw-brand-logo">
        <img className="kw-brand-logo-preview" src={config.logoUrl ?? DEFAULT_MARK} alt="当前 Logo" />
        <Button
          color="secondary"
          variant="outline"
          loading={upload.isPending}
          onClick={() => picker.current?.click()}
        >
          <FileUpload />
          上传 Logo
        </Button>
        {config.logoUrl ? (
          <Button
            color="secondary"
            variant="ghost"
            loading={reset.isPending}
            onClick={() => reset.mutate(undefined)}
          >
            恢复默认
          </Button>
        ) : null}
        <input
          ref={picker}
          type="file"
          hidden
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          aria-label="选择 Logo 图片"
          onChange={(event) => {
            pick(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
      </div>
    </Field>
  );
}

function BrandForm({ config }: { readonly config: BrandConfig }) {
  // 只记改过的几项：传 Logo、导入品牌包以后没改过的跟着新值走
  const [draft, setDraft] = useState<Partial<BrandText>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const save = useBrandChange(saveBrand, '已保存', '没能保存，请稍后重试');
  const saved: BrandText = { name: config.name, theme: config.theme, persona: config.persona };
  const value: BrandText = { ...saved, ...draft };
  const change = (part: Partial<BrandText>) => setDraft((current) => ({ ...current, ...part }));
  const unchanged =
    value.name.trim() === saved.name && value.theme === saved.theme && value.persona.trim() === saved.persona;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const invalid = validateBrandName(value.name);
    setProblem(invalid);
    if (!invalid) save.mutate(value, { onSuccess: () => setDraft({}) });
  };
  return (
    <form onSubmit={submit} noValidate>
      <div className="kw-field-stack">
        <Field
          label="名称"
          help={`显示在浏览器标签、侧栏、登录页和桌面端；留空用 ${DEFAULT_BRAND.name}`}
          error={problem ?? undefined}
        >
          {(id) => (
            <Input
              id={id}
              placeholder={DEFAULT_BRAND.name}
              maxLength={MAX_BRAND_NAME}
              invalid={Boolean(problem)}
              value={value.name}
              onChange={(event) => change({ name: event.target.value })}
            />
          )}
        </Field>
        <LogoField config={config} />
        <Field label="主题色" help="侧栏、你发的消息、主按钮和链接跟着换；默认是黑白">
          <div className="kw-theme-options" role="radiogroup" aria-label="主题色">
            {THEME_COLORS.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={value.theme === option.value}
                className="kw-theme-option"
                onClick={() => change({ theme: option.value })}
              >
                <span className={`kw-theme-dot is-${option.value}`} aria-hidden="true" />
                {option.label}
              </button>
            ))}
          </div>
        </Field>
        <Field
          label="智能体介绍"
          help="有人在对话里问「你是谁」时按它回答，也可以写说话方式；用「你是……」开头。留空用输入框里灰字这段，跟着名称变"
        >
          {(id) => (
            <Textarea
              id={id}
              rows={4}
              maxLength={MAX_PERSONA}
              placeholder={config.defaultPersona}
              value={value.persona}
              onChange={(event) => change({ persona: event.target.value })}
            />
          )}
        </Field>
      </div>
      <div className="kw-form-actions">
        <Button type="submit" color="primary" loading={save.isPending} disabled={unchanged}>
          保存
        </Button>
      </div>
    </form>
  );
}

function BrandPackage() {
  const picker = useRef<HTMLInputElement>(null);
  const load = useBrandChange(importBrandPackage, '已换成品牌包里的品牌', '品牌包没能导入，请稍后重试');
  const pick = async (file: File | undefined) => {
    if (!file) return;
    const ok = await confirm({
      title: '导入这个品牌包？',
      description: '名称、Logo、主题色和智能体介绍都会换成包里的，现在的会被覆盖；想留着就先导出一份。',
      okText: '导入',
    });
    if (ok) load.mutate(file);
  };
  return (
    <section className="kw-detail-section">
      <h3>品牌包</h3>
      <p className="kw-secondary-text">
        把已保存的品牌存成一个文件，在另一套部署的这里导入，或者安装前放进部署目录的
        brand/，第一次打开就是这个品牌。
      </p>
      <div className="kw-form-actions kw-brand-package">
        <Button color="secondary" variant="outline" onClick={() => downloadFrom(BRAND_PACKAGE_URL)}>
          导出品牌包
        </Button>
        <Button
          color="secondary"
          variant="outline"
          loading={load.isPending}
          onClick={() => picker.current?.click()}
        >
          导入品牌包
        </Button>
        <input
          ref={picker}
          type="file"
          hidden
          accept=".zip,application/zip"
          aria-label="选择品牌包"
          onChange={(event) => {
            void pick(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
      </div>
    </section>
  );
}

export function BrandingSettings() {
  const config = useQuery({ queryKey: BRAND_CONFIG_KEY, queryFn: getBrandConfig });
  if (config.isPending) return <Skeleton rows={6} />;
  if (config.isError)
    return <p className="kw-secondary-text">{readableError(config.error, '品牌没有加载出来，请稍后重试')}</p>;
  return (
    <>
      <section className="kw-detail-section">
        <h3>设置</h3>
        {config.data.enabled ? null : (
          <p className="kw-secondary-text">插件停用着，现在显示的是默认品牌；启用以后下面填的才生效。</p>
        )}
        <BrandForm config={config.data} />
      </section>
      {slotItems('admin.branding.sections').map((item, index) => (
        <Fragment key={index}>{item.children}</Fragment>
      ))}
      <BrandPackage />
    </>
  );
}
