/**
 * 填写技能的环境变量（空间技能、我的技能、企业技能共用）。值只写不读：已填的只显示「已填写」，不改就留空，
 * 也可以勾「清空」。
 * 每个凭据还有「允许发往」的域名（技能作者写的预填，管理员可改）：部署开了出网代理（默认不开）时，填了域名的凭据不进沙箱，
 * 容器里只有占位符，代理只往这些域名代填真值；没填域名的、标了只进环境变量的，照旧在技能加载以后注入命令、
 * 输出里换成 ******。
 */
import { useState } from 'react';
import { Checkbox } from '@openai/apps-sdk-ui/components/Checkbox';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import type { EnvChanges, SkillEnv } from '../../../api/skills';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { Field } from '../../../ui/Field';
import { envChanges, hostsChanges, initialHosts } from './skillsModel';

const MAX_VALUE = 4096;

interface Props {
  readonly name: string;
  readonly env: readonly SkillEnv[];
  readonly filled: readonly string[];
  /** 管理员填过的允许发往的域名 */
  readonly hosts: Readonly<Record<string, readonly string[]>>;
  readonly pending: boolean;
  /** 只交改了的。返回是否保存成功 */
  readonly onSave: (changes: EnvChanges) => Promise<boolean>;
  readonly onClose: () => void;
}

export function EnvDialog({ name, env, filled, hosts, pending, onSave, onClose }: Props) {
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [cleared, setCleared] = useState<ReadonlySet<string>>(new Set());
  const [initial] = useState(() => initialHosts(env, hosts));
  const [typedHosts, setTypedHosts] = useState<Record<string, string>>(initial);
  const toggleClear = (key: string, on: boolean) =>
    setCleared((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  const submit = async () => {
    const changes = { values: envChanges(typed, cleared), hosts: hostsChanges(typedHosts, initial) };
    if (Object.keys(changes.values).length === 0 && Object.keys(changes.hosts).length === 0) {
      onClose();
      return;
    }
    if (await onSave(changes)) onClose();
  };
  return (
    <Dialog
      title={`「${name}」的环境变量`}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText="保存" loading={pending} onCancel={onClose} />}
    >
      <p className="kw-secondary-text">
        值保存后看不到原文。技能加载以后，值会注入它跑的命令，命令输出里出现的值会被换成
        ******。部署开了出网代理时，填了允许发往的域名的凭据不进沙箱，只在发往这些域名的请求里由代理代填。
      </p>
      {env.map((spec) => {
        const isFilled = filled.includes(spec.name);
        const clearing = cleared.has(spec.name);
        const help = [
          spec.description,
          isFilled ? '已填写，不改就留空' : spec.required ? '必填' : '选填',
          spec.inject === 'env' ? '只进环境变量（不经出网代理）' : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <div key={spec.name}>
            <Field label={spec.name} help={help}>
              {(id) => (
                <div className="kw-check-list">
                  <Input
                    id={id}
                    type="password"
                    autoComplete="new-password"
                    maxLength={MAX_VALUE}
                    disabled={clearing}
                    placeholder={isFilled ? '已填写' : '填写值'}
                    value={typed[spec.name] ?? ''}
                    onChange={(e) => setTyped((prev) => ({ ...prev, [spec.name]: e.target.value }))}
                  />
                  {isFilled ? (
                    <Checkbox
                      label="清空"
                      checked={clearing}
                      onCheckedChange={(checked) => toggleClear(spec.name, checked === true)}
                    />
                  ) : null}
                </div>
              )}
            </Field>
            {spec.inject === 'env' ? null : (
              <Field
                label={`${spec.name} 允许发往`}
                help="域名，逗号分隔，例如 api.example.com、*.example.com；不填就照旧注入命令"
              >
                {(id) => (
                  <Input
                    id={id}
                    placeholder="api.example.com"
                    value={typedHosts[spec.name] ?? ''}
                    onChange={(e) => setTypedHosts((prev) => ({ ...prev, [spec.name]: e.target.value }))}
                  />
                )}
              </Field>
            )}
          </div>
        );
      })}
    </Dialog>
  );
}
