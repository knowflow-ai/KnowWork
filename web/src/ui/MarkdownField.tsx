/**
 * 写 Markdown 的表单项：「编辑 / 预览」切换，编辑是普通文本框，预览和回答正文同一套渲染（表单项、分段控件、正文渲染都是现有的，
 * 这里只把它们拼起来）。MarkdownView 单独给只读的地方用。
 * 预览时文本框留着占位（只是看不见），预览盖在同一块地方、长了自己滚：切换时高度不变，光标和撤销记录也还在。
 * 单个换行照样换行：很多说明是「一行一条」随手写的，按标准 Markdown 会并成一段。
 */
import { useId, useState } from 'react';
import { SegmentedControl } from '@openai/apps-sdk-ui/components/SegmentedControl';
import { Textarea } from '@openai/apps-sdk-ui/components/Textarea';
import { Markdown } from '../features/chat/components/Markdown';

export function MarkdownView({ text }: { readonly text: string }) {
  return (
    <div className="kw-markdown-view">
      <Markdown text={text} />
    </div>
  );
}

type Mode = 'edit' | 'preview';

export function MarkdownField({
  label,
  help,
  value,
  onChange,
  rows = 10,
  placeholder,
}: {
  readonly label: string;
  readonly help?: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly rows?: number;
  readonly placeholder?: string;
}) {
  const id = useId();
  const [mode, setMode] = useState<Mode>('edit');
  return (
    <div className="kw-field">
      <div className="kw-markdown-field-head">
        <label className="kw-field-label" htmlFor={id}>
          {label}
        </label>
        <SegmentedControl<Mode> aria-label="编辑还是预览" size="xs" pill value={mode} onChange={setMode}>
          <SegmentedControl.Option value="edit">编辑</SegmentedControl.Option>
          <SegmentedControl.Option value="preview">预览</SegmentedControl.Option>
        </SegmentedControl>
      </div>
      <div className="kw-markdown-field-body" data-mode={mode}>
        <Textarea
          id={id}
          rows={rows}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
        {mode === 'preview' ? (
          <div className="kw-markdown-field-preview" role="region" aria-label={`${label}预览`} tabIndex={0}>
            {value.trim() ? <MarkdownView text={value} /> : <p className="kw-secondary-text">还没写内容</p>}
          </div>
        ) : null}
      </div>
      {help ? <div className="kw-field-note">{help}</div> : null}
    </div>
  );
}
