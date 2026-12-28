/** 使用端外壳里的一个空组件：加载插件页面，并把路由接给它们（选页面、开新对话、现在在哪一页）。 */
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { usePluginPages } from './store';
import { usePluginPagesSync } from './usePluginPagesSync';

const panelAt = (pathname: string) => {
  const id = /^\/p\/([^/]+)$/.exec(pathname)?.[1];
  return id === undefined ? null : decodeURIComponent(id);
};

export function PluginPagesHost() {
  usePluginPagesSync();
  const ready = usePluginPages((s) => s.Place !== undefined);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useEffect(() => {
    if (!ready) return;
    void import('./runtime').then((runtime) => {
      runtime.setNavigator((path, state) => void navigate(path, { state }));
      runtime.setActivePanel(panelAt(pathname));
    });
  }, [ready, navigate, pathname]);
  return null;
}
