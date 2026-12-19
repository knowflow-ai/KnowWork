// 样式必须最先导入：index.css 开头声明了层级顺序（theme < base < components < utilities）。
// 组件库的样式都在 components 层，要是它先于这句声明出现，components 就成了最低的一层，
// Tailwind 的重置会盖掉按钮的底色、圆角、内边距（2026-10-20 按钮全变成方块、菜单项贴边）。
import './styles/index.css';
import './styles/tokens.css';
import './styles/ui.css';
import './styles/app.css';
import './styles/chat.css';
import './styles/mentions.css';
import './styles/preview.css';
import './styles/admin.css';
import './styles/auth.css';
import './styles/trace.css';
import './styles/theme.css';
// 直接复用的 DSH 官方组件读的样式变量（套了我们的配色，scripts/gen-official-theme.mjs 生成）
import './official/theme.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { Providers } from './app/Providers';
import { createRouter } from './app/router';
import { applyStoredTheme } from './features/brand/theme';
import { installOfficialIcons } from './official/icons';

applyStoredTheme(); // 先套上次的主题色，取到品牌后再按它校正
installOfficialIcons(); // 官方组件的图标雪碧图
const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <Providers>
        <RouterProvider router={createRouter()} />
      </Providers>
    </StrictMode>,
  );
}
