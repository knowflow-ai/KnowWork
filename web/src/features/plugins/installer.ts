import { slotItems } from '../../slots/registry';

/** 能在这台设备上装、跑插件的（桌面端登记的插槽 plugins.add）；网页端没有 */
export const pluginInstaller = () => slotItems('plugins.add').find((item) => item.usable());
