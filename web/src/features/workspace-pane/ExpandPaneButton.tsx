/**
 * 对话头角上的「展开右侧栏」：直接用官方 ExpandButton（右侧栏收起时才有，图形是左栏收起图标的镜像；窄屏一直在）。
 */
import { ExpandButton } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/ExpandButton.tsx';
import { valueHook } from '../../official/store';
import { paneT, surfaceOf } from './pane';
import { PANE_SHORTCUTS } from './shortcuts';

type Props = Parameters<typeof ExpandButton>[0];

export function ExpandPaneButton({ conversationId }: { readonly conversationId: string }) {
  const surface = surfaceOf(conversationId);
  const mobile = typeof window !== 'undefined' && window.innerWidth < 768;
  const props = {
    sessionId: conversationId,
    useStore: surface.useStore,
    actions: surface.actions,
    t: paneT,
    useShortcuts: valueHook(PANE_SHORTCUTS),
    useMobile: () => mobile,
  };
  return <ExpandButton {...(props as unknown as Props)} />;
}
