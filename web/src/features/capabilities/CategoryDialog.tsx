/** 改插件、技能的分类：成员在市场里按它筛。填一个词，或点一个已经有的；空着就是不分类。预置插件的分类随版本定，不在这里改。 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { Field } from '../../ui/Field';

const MAX_CATEGORY = 20;

export function CategoryDialog({
  title,
  initial,
  known,
  pending,
  onSave,
  onClose,
}: {
  /** 改哪一个（给人看的名字） */
  readonly title: string;
  readonly initial: string;
  /** 这个空间已经有的分类 */
  readonly known: readonly string[];
  readonly pending: boolean;
  /** 交回存上了没有 */
  readonly onSave: (category: string) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const [category, setCategory] = useState(initial);
  const save = async () => {
    if (await onSave(category.trim())) onClose();
  };
  return (
    <Dialog
      title={`「${title}」的分类`}
      onClose={onClose}
      onSubmit={() => void save()}
      footer={<DialogActions okText="保存" loading={pending} onCancel={onClose} />}
    >
      <Field label="分类" help="成员在市场里按分类筛，空着就是不分类">
        {(id) => (
          <Input
            id={id}
            value={category}
            maxLength={MAX_CATEGORY}
            placeholder="例如：办公"
            onChange={(event) => setCategory(event.target.value)}
          />
        )}
      </Field>
      {known.length > 0 ? (
        <div className="kw-cap-categories" role="group" aria-label="已有的分类">
          {known.map((name) => (
            <Button
              key={name}
              color="secondary"
              variant="soft"
              size="sm"
              pill
              onClick={() => setCategory(name)}
            >
              {name}
            </Button>
          ))}
        </div>
      ) : null}
    </Dialog>
  );
}
