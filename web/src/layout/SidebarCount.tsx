/** 侧栏上的待办数（灰色小胶囊，使用端不上色）：管理后台菜单项上，和使用端账号按钮上给管理员的提醒；没有就不显示。 */
export function SidebarCount({ count, label }: { readonly count: number; readonly label: string }) {
  if (count === 0) return null;
  return (
    <span className="kw-sidebar-count" aria-label={`${count} ${label}`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}
