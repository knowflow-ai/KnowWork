/**
 * 网页接入的预览页（/preview/:key）：一张示意网页，右下角挂着真实的悬浮窗。插入的就是嵌入代码里那行
 * <script src="/embed/v1/widget.js" data-channel="<发布令牌>">（embed/widget.ts），访客在接入方网站上看到的是什么样，
 * 这里就是什么样：按钮的颜色、位置、名字照渠道的设置，点开能真聊、能传附件。
 *
 * - 不用登录，链接可以直接发给客户看效果（管理页「渠道 → 网页接入」的「预览」）；
 * - 小窗里的嵌入页（/embed/:key）嵌在 KnowWork 自己的域名下，网关给它的 frame-ancestors 一直带 'self'，
 *   不用把预览页加进「允许嵌入的网站」；
 * - 认证访问的渠道本来要接入方后端签的登录信息：预览页让悬浮窗去 KnowWork 的预览接口取（data-token-url，
 *   channels/api.py 的 web-preview），已登录的渠道管理员按本人打开、能直接问；没登录的（例如拿到链接的客户）取不到，
 *   点开小窗会说明要从接入的系统里打开，只能看样子；
 * - 预览里聊的对话和普通访客一样记（「谁在问」、运行记录、限次）。
 */
import { useEffect } from 'react';
import { useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { TextLink } from '@openai/apps-sdk-ui/components/TextLink';
import { fetchEmbedConfig, type EmbedConfig } from '../../api/embed';
import { ApiError, readableError } from '../../api/http';
import './preview.css';

const GONE = '这个入口已经关闭或不存在';
/** 认证访问时悬浮窗取登录信息的地址：KnowWork 的预览接口，空间就是发布令牌 ~ 前面那段 */
const previewTokenUrl = (key: string) =>
  `/api/workspaces/${encodeURIComponent(key.split('~')[0] ?? '')}/channels/web-preview?key=${encodeURIComponent(key)}`;

/**
 * 插进页面的就是嵌入代码里那行脚本（认证访问多一个 data-token-url，同接入方的写法）。读到入口的访问方式再插；
 * 带个标记，同一页只插一次（开发时 React 会把副作用跑两遍）
 */
function useWidget(key: string | undefined, access: EmbedConfig['access'] | undefined) {
  useEffect(() => {
    if (!key || !access || document.querySelector('script[data-knowwork-preview]') !== null) return;
    const script = document.createElement('script');
    script.src = '/embed/v1/widget.js';
    script.async = true;
    script.dataset.channel = key;
    if (access === 'member') script.dataset.tokenUrl = previewTokenUrl(key);
    script.dataset.knowworkPreview = '';
    document.body.append(script);
  }, [key, access]);
}

/** 示意网页：几块灰色占位，像一个普通的企业网站，只为衬出右下角的悬浮窗 */
function SampleSite() {
  return (
    <div className="kw-preview-site" aria-hidden>
      <div className="kw-preview-site-nav">
        <span className="kw-preview-block is-logo" />
        <span className="kw-preview-block is-link" />
        <span className="kw-preview-block is-link" />
        <span className="kw-preview-block is-link" />
      </div>
      <div className="kw-preview-site-hero">
        <span className="kw-preview-block is-title" />
        <span className="kw-preview-block is-line" />
        <span className="kw-preview-block is-line is-short" />
        <span className="kw-preview-block is-button" />
      </div>
      <div className="kw-preview-site-cards">
        <span className="kw-preview-block is-card" />
        <span className="kw-preview-block is-card" />
        <span className="kw-preview-block is-card" />
      </div>
    </div>
  );
}

export default function PreviewPage() {
  const { key } = useParams();
  const config = useQuery({
    queryKey: ['embed-config', key],
    queryFn: () => fetchEmbedConfig(key ?? ''),
    enabled: Boolean(key),
    retry: false,
  });
  useWidget(key, config.data?.access);
  const encoded = encodeURIComponent(key ?? '');
  let note: string;
  if (config.isError) {
    note =
      config.error instanceof ApiError && config.error.status === 404
        ? GONE
        : readableError(config.error, '没能读到这个入口的设置，请稍后刷新');
  } else if (!config.data) {
    note = '正在读这个入口的设置…';
  } else if (config.data.access === 'member') {
    note = `「${config.data.title}」的预览：右下角的按钮就是访客在你们网站上看到的样子。这是认证访问：登录着 KnowWork 的渠道管理员点开会按本人打开、能直接问；没登录的人（例如客户）只能看样子。`;
  } else {
    note = `「${config.data.title}」的预览：右下角的按钮就是访客在你们网站上看到的样子，点开就能问，也能传附件。`;
  }
  return (
    <div className="kw-preview">
      <header className="kw-preview-note">
        <span className="kw-secondary">{note}</span>
        {config.data?.access === 'public' ? (
          <TextLink as="a" href={`/s/${encoded}`} target="_blank" rel="noopener">
            看整页的样子
          </TextLink>
        ) : null}
      </header>
      <SampleSite />
    </div>
  );
}
