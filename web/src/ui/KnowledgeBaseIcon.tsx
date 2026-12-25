/**
 * 知识库的图标：灰色线条的「展开的书本」，和目录的线条文件夹同样的颜色、粗细，不带底块、不上色。
 * 之前是合着的书，轮廓和文件夹接近，加过底块和靛蓝色来区分，在一列素色图标里太抢眼；展开的书本靠形状就分得开。
 *
 * 目录与知识库会出现在一起的地方都用它（知识库首页列表、输入框 @ 菜单与已选标签、授权、选知识库的树、专家详情）。
 */
import { BookOpen } from '@openai/apps-sdk-ui/components/Icon';
import { cx } from './cx';

export function KnowledgeBaseIcon({ className }: { readonly className?: string }) {
  return (
    <span className={cx('kw-kb-icon', className)} aria-hidden>
      <BookOpen />
    </span>
  );
}
