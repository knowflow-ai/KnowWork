/**
 * 页面出错时的兜底（路由的 errorElement，老前端和官方外壳里的页面面板共用 buildRoutes）：在内容区说一句、给一个刷新按钮，
 * 左栏、管理导航照常在。最常见的是刚升级过、开着的页面去取旧版本的分包取不到；不兜底的话路由库会整块换成它的英文报错页。
 */
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { Warning } from '@openai/apps-sdk-ui/components/Icon';
import { Empty } from '../ui/Empty';

export function RouteError() {
  return (
    <Empty
      area
      icon={<Warning />}
      title="页面没能打开"
      description="可能刚升级过，刷新页面再试；还打不开请联系管理员。"
      action={
        <Button color="primary" onClick={() => window.location.reload()}>
          刷新页面
        </Button>
      }
    />
  );
}
