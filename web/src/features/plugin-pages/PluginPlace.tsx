/** 在我们界面的一个位置上画插件登记的内容；整页、右侧标签用 fill 撑满、自己滚 */
import { usePluginPages, type PlaceProps } from './store';
import './pluginPages.css';

export function PluginPlace({ fill = false, ...place }: PlaceProps & { readonly fill?: boolean }) {
  const { Place } = usePluginPages();
  if (Place === undefined) return null;
  const content = <Place {...place} />;
  return fill ? <div className="kw-plugin-place">{content}</div> : content;
}
