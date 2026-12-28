/** 插件的整页（/p/<编号>）：左栏点开的那一页，内容由插件画。 */
import { useParams } from 'react-router';
import { PluginGone } from './PluginGone';
import { PluginPlace } from './PluginPlace';
import { usePluginPages } from './store';

export default function PluginPage() {
  const { id = '' } = useParams();
  const mains = usePluginPages((s) => s.mains);
  if (mains.includes(id)) return <PluginPlace key={id} fill slot="main" entryKey={id} />;
  return <PluginGone />;
}
