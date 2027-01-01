/** 上传的插件在列表里名字下面的一行试装结果（管理页的两张表和使用端的插件页共用）。 */
import type { Trialed } from './labels';

/** 列表里插件名下面的一行：检查中、没通过和原因；可用的只在有待生效的新版本时写它 */
export function TrialNote({ plugin }: { readonly plugin: Trialed }) {
  if (plugin.fetching) return <span className="kw-secondary">正在从 npm 下载插件和依赖…</span>;
  if (plugin.status === 'checking') return <span className="kw-secondary">正在试装，通过以后才生效…</span>;
  if (plugin.status === 'failed')
    return <span className="kw-plugin-failed">没通过检查，不会生效：{plugin.reason || '没有给出原因'}</span>;
  if (plugin.update?.retrial) {
    if (plugin.update.status === 'checking')
      return <span className="kw-secondary">正在重新试装，当前版本继续可用</span>;
    return <span className="kw-plugin-failed">补试装未通过，{plugin.update.reason || '没有给出原因'}</span>;
  }
  if (plugin.update?.status === 'checking')
    return <span className="kw-secondary">正在准备新版本 {plugin.update.version}，现在的版本照常使用…</span>;
  if (plugin.update?.status === 'failed')
    return (
      <span className="kw-plugin-failed">
        新版本 {plugin.update.version} 没通过，还在用现在的版本：{plugin.update.reason || '没有给出原因'}
      </span>
    );
  return null;
}
