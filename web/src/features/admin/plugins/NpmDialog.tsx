/**
 * 从 npm 添加插件（管理员给空间添加、成员在桌面端给自己装共用）：填包名和确切的版本。取包、补齐依赖在后台做，填完就关，进度在列表里看。
 * 不收 latest：每次取到的可能不一样，管理员审过的就不是装上的那份了。
 */
import { useState } from 'react';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { readableError } from '../../../api/http';
import { Dialog, DialogActions } from '../../../ui/Dialog';
import { Field } from '../../../ui/Field';

const SPACE_HELP =
  '后台下载插件和它的依赖，打成一份固定的包，检查通过后再由你决定上不上架、给谁用。空间里已有的会升级到这个版本。';
const PERSONAL_HELP =
  '后台下载插件和它的依赖，检查通过后装到这台电脑上，只有你自己能用。装过的会升级到这个版本。';

export function NpmDialog({
  personal = false,
  onAdd,
  onClose,
}: {
  /** 给自己装：只在这台电脑上用 */
  readonly personal?: boolean;
  readonly onAdd: (name: string, version: string) => Promise<void>;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [version, setVersion] = useState('');
  const [problem, setProblem] = useState<string>();
  const [pending, setPending] = useState(false);
  const submit = async () => {
    if (!name.trim() || !version.trim()) return setProblem('包名和版本都要填');
    setProblem(undefined);
    setPending(true);
    try {
      await onAdd(name.trim(), version.trim());
      onClose();
    } catch (error) {
      setProblem(readableError(error, '没能添加，请稍后重试'));
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog
      title={personal ? '从 npm 安装插件' : '从 npm 添加插件'}
      description={personal ? PERSONAL_HELP : SPACE_HELP}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={<DialogActions okText={personal ? '安装' : '添加'} loading={pending} onCancel={onClose} />}
    >
      <div className="kw-field-stack">
        <Field label="包名" required>
          <Input
            value={name}
            placeholder="例如 dsh-context"
            aria-label="包名"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field label="版本" required help="填确切的版本号，不能填 latest">
          <Input
            value={version}
            placeholder="例如 1.2.3"
            aria-label="版本"
            onChange={(event) => setVersion(event.target.value)}
          />
        </Field>
        <p className="kw-plugin-upload-warning">
          社区插件由第三方编写。{personal ? '它在这台电脑上运行，' : '装到员工电脑上的'}
          能读写本机文件、执行命令、联网，没有容器隔离，请只{personal ? '装' : '添加'}来源可信的。
        </p>
        {problem ? (
          <p className="kw-plugin-upload-problem" role="alert">
            {problem}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
