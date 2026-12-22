/** 扩展给左栏的状态按钮（插槽 app.sidebar.status）：展开时在账号旁边，收起时是「展开侧栏」按钮上的小圆点。 */
import { slotItems } from '../slots/registry';

export function SidebarStatus({ compact }: { readonly compact: boolean }) {
  return slotItems('app.sidebar.status').map(({ Component }, index) => (
    <Component key={index} compact={compact} />
  ));
}
