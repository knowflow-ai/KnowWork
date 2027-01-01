import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { readableError } from '../../../api/http';
import { saveMenuSetting, type MenuSetting } from '../../../api/sidebarMenu';
import { menuSettingKey } from '../../../layout/menuSetting';
import { toast } from '../../../ui/toastStore';

// null 是恢复默认，也是一份待提交的改动。按对象区分先后，旧请求完成时不能清掉后续编辑。
interface Edit {
  readonly setting: MenuSetting;
}

export function useMenuAutosave(saved: MenuSetting) {
  const client = useQueryClient();
  const key = menuSettingKey();
  const [draft, setDraft] = useState<Edit>();
  const scheduled = useRef<(() => void) | undefined>(undefined);
  const mounted = useRef(false);
  const save = useMutation({
    scope: { id: key.join('/') },
    networkMode: 'always',
    retry: false,
    mutationFn: (edit: Edit) => saveMenuSetting(key[1], edit.setting),
    onSuccess: async (_, edit) => {
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, edit.setting);
      setDraft((latest) => (latest === edit ? undefined : latest));
    },
    onError: (error) => {
      if (!mounted.current) toast.error(readableError(error, '侧栏菜单未保存，请返回设置页重试'));
    },
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // 在站内跳转或切换空间时，把最后一次调整也交给原空间的保存队列。
      scheduled.current?.();
    };
  }, []);
  const unsaved = draft !== undefined;
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      scheduled.current?.();
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  const change = (setting: MenuSetting) => {
    const edit = { setting };
    setDraft(edit);
    const submit = () => {
      if (scheduled.current !== submit) return;
      scheduled.current = undefined;
      save.mutate(edit);
    };
    scheduled.current = submit;
    if (setting === null) submit();
    else setTimeout(submit, 350);
  };
  return {
    setting: draft ? draft.setting : saved,
    change,
    unsaved,
    error: draft && save.variables === draft && save.isError ? readableError(save.error, '请稍后重试') : null,
    retry: () => {
      if (draft) save.mutate(draft);
    },
  };
}
