import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router';
import { Folder } from '@openai/apps-sdk-ui/components/Icon';
import userEvent, { pickOption } from '../../test/user';
import { ApiError } from '../../api/http';
import { jsonResponse, ME, renderWithApp, routeFetch } from '../../test/render';
import { register } from '../../slots/registry';
import ChatPage from './ChatPage';
import type { ConversationFiles, ConversationSource } from './sources';

vi.mock('../preview/PdfView', () => ({
  default: ({ data }: { data: ArrayBuffer }) => <div>PDF 阅读器：{new TextDecoder().decode(data)}</div>,
}));

afterEach(() => vi.unstubAllGlobals());

const started = vi.fn(async (text: string) => ({ id: 'x1', firstMessage: { text } }));
// 新对话交给来源的整份输入（看带没带会话预设）
const startedWith = vi.fn();
const sent = vi.fn(async () => undefined);
const stopped = vi.fn(async () => undefined);
const decided = vi.fn(async () => undefined);
const answered = vi.fn(async () => undefined);
const readFile = vi.fn<ConversationFiles['read']>(
  async () => new TextEncoder().encode('# 季度报告\n\n正文').buffer,
);
const openFile = vi.fn<NonNullable<ConversationFiles['open']>>(async () => undefined);
const pdfFile = vi.fn<NonNullable<ConversationFiles['pdf']>>(
  async () => new TextEncoder().encode('%PDF-本机转的').buffer,
);
const saveFile = vi.fn<NonNullable<ConversationFiles['save']>>(async () => undefined);
// 能在编辑器里打开（只有 Word）：给编辑器地址
const editFile = vi.fn<NonNullable<ConversationFiles['edit']>>(async () => ({
  url: 'http://127.0.0.1:5123/docs/?path=%2Fw%2Freport.docx',
}));
// 文件面板：工作文件夹里一层的直接子项（根下两个文件），不跟变化
const listFiles = vi.fn<NonNullable<ConversationFiles['list']>>(async (_id, path) => ({
  root: '/w',
  path,
  truncated: false,
  entries:
    path === ''
      ? [
          { name: 'report.docx', type: 'file' },
          { name: 'notes.md', type: 'file' },
        ]
      : [],
}));
const watchFiles = vi.fn<NonNullable<ConversationFiles['watch']>>(() => () => undefined);
// 文件的版本号（官方 stat）：默认一直是 v1，文件没变
const statFile = vi.fn<NonNullable<ConversationFiles['stat']>>(async () => ({ version: 'v1' }));
// 附件编辑用的副本：工作目录根上的同名文件
const copyFile = vi.fn<NonNullable<ConversationFiles['workingCopy']>>(async (_id, source) =>
  'path' in source ? (source.path.split('/').pop() ?? source.path) : null,
);
let blocked = false;
// 新对话页要不要备空白对话（来源的 useDraft）：默认不备，备的用例打开
let drafts = false;
// useDraft 每次被调时的 active（只有选中、能发的那个来源为真）
const draftAsked = vi.fn();
// 能不能在这里继续：null 能，字符串是不能的原因，ApiError 是问不到（例如本机执行环境没起来）
let here: string | null | Error = null;

/** 一个不在业务服务上执行的来源：新对话怎么建、操作交给谁由它定；读的还是业务服务。 */
const OTHER: ConversationSource = {
  id: 'elsewhere',
  label: '别处',
  description: '在别处执行',
  server: false,
  welcome: '在别处做点什么？',
  footnote: '在别处执行',
  limits: {
    answerMode: { value: 'agent', reason: '别处只有智能体' },
    attachments: { tip: '别处直接用文件夹里的文件', blocked: '别处不能带附件' },
    mentions: '别处还不能 @',
    model: '别处用默认模型',
  },
  Picker: () => (
    <span>
      <Folder /> 选好的文件夹
    </span>
  ),
  start: (input) => {
    startedWith(input);
    return started(input.text);
  },
  useBlocker: () => (blocked ? '先选好再说' : null),
  useDraft: (active) => {
    draftAsked(active);
    return drafts && active ? 'd1' : null;
  },
  actions: {
    check: async () => {
      if (here instanceof Error) throw here;
      return here;
    },
    send: sent,
    cancel: stopped,
    decide: decided,
    answer: answered,
  },
  files: {
    read: readFile,
    pdf: pdfFile,
    save: saveFile,
    open: openFile,
    edit: editFile,
    workingCopy: copyFile,
    list: listFiles,
    watch: watchFiles,
    stat: statFile,
    folder: { get: () => '/w', subscribe: () => () => undefined },
  },
};
register('chat.sources', OTHER);
// 扩展说得出在用户设备上执行的对话在哪台设备上（chat.place）：默认说不出
let device: string | null = null;
register('chat.place', { describe: async () => device });

/** 用户消息带的附件（服务端投影成名字、大小与工作区里的路径） */
interface SentFile {
  readonly name: string;
  readonly size: number;
  readonly path?: string;
}

/** 业务服务的事件流里有一条助手消息（对话的内容不管在哪执行都从这里来）；给了附件，前面先有一条带附件的用户消息。 */
function eventsWith(text: string, attachments?: readonly SentFile[]) {
  const item = (seq: number, id: string, data: Record<string, unknown>) => ({
    schema_version: 'events.v1',
    type: 'item.completed',
    seq,
    run_id: 'run-1',
    time: seq,
    item_id: id,
    kind: 'message',
    data,
  });
  const events = [
    ...(attachments ? [item(1, 'u1', { role: 'user', text: '看看这几份', attachments })] : []),
    item(2, 'm1', { role: 'assistant', text }),
  ];
  const body = events
    .map((event) => `id: ${event.seq}.0\nevent: message\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function server(source = 'elsewhere', answer = '业务服务里的回答', attachments?: readonly SentFile[]) {
  routeFetch({
    'GET /api/auth/me': jsonResponse(ME),
    'GET /api/workspaces/default/conversations/mention-options': jsonResponse({
      bases: [],
      services: [],
      skills: [],
    }),
    'GET /api/workspaces/default/conversations/d1/plugin-uis': jsonResponse({
      onDevice: true,
      plugins: [
        {
          id: 'pi_1',
          name: 'desk',
          title: '审批',
          version: '1',
          tools: [],
          ui: [{ id: 'desk', title: '台面', placement: 'panel', app: 'ui/app.jsx' }],
        },
      ],
    }),
    'GET /api/workspaces/default/answer-modes': jsonResponse([]),
    'GET /api/workspaces/default/chat-models': jsonResponse([]),
    'GET /api/workspaces/default/conversations/x1': jsonResponse({ id: 'x1', title: '', source }),
    'GET /api/workspaces/default/conversations/x1/scope': jsonResponse(null),
    'GET /api/workspaces/default/conversations/x1/feedback': jsonResponse([]),
    'GET /api/workspaces/default/conversations/x1/events': () => eventsWith(answer, attachments),
    'GET /api/workspaces/default/conversations/x1/artifacts': jsonResponse([]),
    'GET /api/workspaces/default/conversations/x1/citations': jsonResponse({ items: [] }),
  });
}

function Arrived() {
  const state = useLocation().state as { openPlugin?: unknown } | null;
  return <p>打开 {JSON.stringify(state?.openPlugin)}</p>;
}

async function chooseElsewhere() {
  await pickOption(document.body, '在哪执行', /别处/);
}

describe('对话的来源：同一个对话页、都读业务服务，只有在哪执行、操作交给谁不同', () => {
  it('新对话页默认云端；输入框下面选「在哪执行」，换成别处：标题、旁边的控件、下面的小字由它给', async () => {
    server();
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <div>会话页</div> },
    });
    expect(await screen.findByRole('heading', { name: '有什么可以帮你？' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: '在哪执行' })).toHaveTextContent('云端');
    expect(screen.queryByText('选好的文件夹')).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: '消息' }), '整理一下');
    await chooseElsewhere();
    expect(await screen.findByRole('heading', { name: '在别处做点什么？' })).toBeInTheDocument();
    expect(screen.getByText('选好的文件夹')).toBeInTheDocument();
    expect(screen.getByText('在别处执行', { selector: '.kw-composer-hint' })).toBeInTheDocument();
    // 换执行位置不丢已经打的字
    expect(screen.getByRole('textbox', { name: '消息' })).toHaveValue('整理一下');
    await userEvent.type(screen.getByRole('textbox', { name: '消息' }), '{Enter}');
    await waitFor(() => expect(started).toHaveBeenCalledWith('整理一下'));
    expect(await screen.findByText('会话页')).toBeInTheDocument();
  });

  it('来源备空白对话（照官方新会话先有会话）：选中、能发时才备；新对话页右上角有「文件」，开始时带上它', async () => {
    drafts = true;
    try {
      server();
      renderWithApp(<ChatPage />, {
        route: '/chat',
        path: '/chat',
        extraRoutes: { '/chat/:conversationId': <div>会话页</div> },
      });
      await screen.findByRole('textbox', { name: '消息' });
      expect(draftAsked).toHaveBeenLastCalledWith(false);
      expect(screen.queryByRole('button', { name: '文件' })).not.toBeInTheDocument();
      await chooseElsewhere();
      await userEvent.click(await screen.findByRole('button', { name: '文件' }));
      // 右侧工作区开出文件页（官方文件页的目录树）
      expect(await screen.findByRole('tab', { name: /^文件/ })).toBeInTheDocument();
      expect(await screen.findByRole('button', { name: 'notes.md' })).toBeInTheDocument();
      expect(listFiles).toHaveBeenCalledWith('d1', '');
      await userEvent.type(screen.getByRole('textbox', { name: '消息' }), '整理一下{Enter}');
      await waitFor(() =>
        expect(startedWith).toHaveBeenLastCalledWith(expect.objectContaining({ draft: 'd1' })),
      );
    } finally {
      drafts = false;
    }
  });

  it('带着要打开的插件界面进来：先选好文件夹（有空白对话）才开，只开一次', async () => {
    server();
    startedWith.mockClear();
    const page = {
      route: '/chat?place=elsewhere',
      state: { openPlugin: { plugin: 'pi_1', ui: 'desk' } },
      path: '/chat',
      extraRoutes: { '/chat/:conversationId': <Arrived /> },
    };
    const waiting = renderWithApp(<ChatPage />, page);
    await screen.findByRole('textbox', { name: '消息' });
    expect(startedWith).not.toHaveBeenCalled();
    waiting.unmount();
    drafts = true;
    try {
      renderWithApp(<ChatPage />, page);
      expect(await screen.findByText('打开 {"plugin":"pi_1","ui":"desk"}')).toBeInTheDocument();
      expect(startedWith).toHaveBeenCalledTimes(1);
      expect(startedWith).toHaveBeenCalledWith(
        expect.objectContaining({ text: '台面', blank: true, draft: 'd1' }),
      );
    } finally {
      drafts = false;
    }
  });

  it('别处用不了的输入能力：按钮照常摆着、置灰，回答方式固定为智能体', async () => {
    server();
    renderWithApp(<ChatPage />, { route: '/chat', path: '/chat' });
    await screen.findByRole('textbox', { name: '消息' });
    expect(screen.getByRole('button', { name: '添加文件' })).toBeEnabled();
    await chooseElsewhere();
    await waitFor(() => expect(screen.getByRole('button', { name: '添加文件' })).toBeDisabled());
    expect(screen.getByRole('button', { name: '@ 点名' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '默认模型' })).toBeDisabled();
    // 组件库的选择框置灰时用 aria-disabled
    expect(within(screen.getByRole('group', { name: '回答方式' })).getByRole('button')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('group', { name: '回答方式' })).toHaveTextContent('智能体');
  });

  it('来源说还不能发时，输入框不可用、占位文字写原因', async () => {
    server();
    blocked = true;
    renderWithApp(<ChatPage />, { route: '/chat', path: '/chat' });
    const box = await screen.findByRole('textbox', { name: '消息' });
    expect(box).toBeEnabled();
    await chooseElsewhere();
    await waitFor(() => expect(box).toBeDisabled());
    expect(box).toHaveAttribute('placeholder', '先选好再说');
    blocked = false;
  });

  it('会话页：内容从业务服务来，发消息交给这段对话的来源，输入框下面写明在哪执行', async () => {
    server();
    here = null;
    renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
    expect(await screen.findByText('业务服务里的回答')).toBeInTheDocument();
    expect(await screen.findByLabelText('在哪执行：别处')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: '消息' }), '接着来{Enter}');
    // 交出的是和云端发消息同一个请求
    await waitFor(() =>
      expect(sent).toHaveBeenCalledWith('x1', expect.objectContaining({ text: '接着来', mode: 'followup' })),
    );
  });

  it('来源说这里不能继续：照样能看，输入框换成一条说明栏（2026-12-12 设计稿）', async () => {
    server();
    here = '在另一台电脑上执行';
    renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
    expect(await screen.findByText('业务服务里的回答')).toBeInTheDocument();
    const bar = await screen.findByRole('status', { name: '只能看' });
    expect(within(bar).getByText('在另一台电脑上执行')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '消息' })).not.toBeInTheDocument();
    here = null;
  });

  it('问不到能不能在这里继续：照不能继续处理，写出原因，不让人发出去才报错', async () => {
    server();
    here = new ApiError(503, '本机执行环境没有起来，请重新打开桌面端再试'); // 来源的约定：出错抛 ApiError，说明给人看
    renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
    expect(await screen.findByText('业务服务里的回答')).toBeInTheDocument();
    const box = screen.getByRole('textbox', { name: '消息' });
    await waitFor(() => expect(box).toBeDisabled());
    expect(box).toHaveAttribute('placeholder', '本机执行环境没有起来，请重新打开桌面端再试');
    here = null;
  });

  it('在用户设备上执行、这里没有能接手的（网页、手机）：只读，说明栏写明在别的电脑上执行', async () => {
    server('device');
    renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
    expect(await screen.findByText('业务服务里的回答')).toBeInTheDocument();
    const bar = await screen.findByRole('status', { name: '只能看' });
    expect(within(bar).getByText('这段对话在创建它的电脑上执行，这里只能看')).toBeInTheDocument();
    expect(within(bar).getByText(/回到那台电脑上的桌面端接着聊/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '消息' })).not.toBeInTheDocument();
    expect(screen.queryByText('本机')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重新生成' })).not.toBeInTheDocument();
  });

  it('扩展说得出在哪台设备上（chat.place）：说明栏写出那台设备（网页、手机上回看时知道回哪台继续）', async () => {
    device = '李雷的 MacBook Pro';
    try {
      server('device');
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      expect(
        await screen.findByText('这段对话在「李雷的 MacBook Pro」上执行，这里只能看'),
      ).toBeInTheDocument();
    } finally {
      device = null;
    }
  });

  describe('回答里的文件链接（照 DSH 官方：点开在右侧预览，相对路径按这段对话的工作目录）', () => {
    const ANSWER = '写好了：[季度报告](./out/report.md)，参考了 [官网](https://example.com)';

    it('能在这里继续的对话：文件链接点开在右侧预览，字节由来源读；顶部「打开」交给来源用本机程序打开或显示位置', async () => {
      server('elsewhere', ANSWER);
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      const link = await screen.findByRole('button', { name: '季度报告' });
      // 网址照常是链接
      expect(screen.getByRole('link', { name: /官网/ })).toHaveAttribute('href', 'https://example.com');
      await userEvent.click(link);
      const sheet = await screen.findByRole('region', { name: /report\.md/ });
      expect(await within(sheet).findByRole('heading', { name: '季度报告' })).toBeInTheDocument();
      // 官方文件地址把 ./ 规范掉，交给来源的是相对工作文件夹的写法
      expect(readFile).toHaveBeenCalledWith('x1', 'out/report.md');
      // 本机文件不给下载，给「打开」
      expect(within(sheet).queryByRole('link', { name: /下载/ })).not.toBeInTheDocument();
      await userEvent.click(within(sheet).getByRole('button', { name: '打开' }));
      await waitFor(() => expect(openFile).toHaveBeenCalledWith('x1', 'out/report.md', 'app'));
      await userEvent.click(within(sheet).getByRole('button', { name: '更多打开方式' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: '显示文件位置' }));
      await waitFor(() => expect(openFile).toHaveBeenCalledWith('x1', 'out/report.md', 'reveal'));
    });

    it('要转换的（旧格式 PPT 这类编辑器开不了的）由来源转成 PDF 交给 PDF 阅读器；箭头菜单里能另存为', async () => {
      server('elsewhere', '做好了：[简报](deck.ppt)');
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      await userEvent.click(await screen.findByRole('button', { name: '简报' }));
      const sheet = await screen.findByRole('region', { name: /deck\.ppt/ });
      expect(await within(sheet).findByText('PDF 阅读器：%PDF-本机转的')).toBeInTheDocument();
      expect(pdfFile).toHaveBeenCalledWith('x1', 'deck.ppt');
      await userEvent.click(within(sheet).getByRole('button', { name: '更多打开方式' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: '另存为…' }));
      await waitFor(() => expect(saveFile).toHaveBeenCalledWith('x1', 'deck.ppt'));
    });

    it('文件都在右侧工作区（官方停靠面板）开成标签：对话照常能输入；再点开的加在后面、切过去，已开的只聚焦；关掉最后一个整栏收起', async () => {
      editFile.mockClear();
      server('elsewhere', '改好了：[季度报告](report.docx)，还有[预算](budget.xlsx)');
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      await userEvent.click(await screen.findByRole('button', { name: '季度报告' }));
      const pane = await screen.findByRole('region', { name: 'report.docx' });
      expect(within(pane).queryByText(/暂时只能预览/)).not.toBeInTheDocument();
      expect(await within(pane).findByTitle('编辑 report.docx')).toHaveAttribute(
        'src',
        'http://127.0.0.1:5123/docs/?path=%2Fw%2Freport.docx',
      );
      expect(editFile).toHaveBeenCalledWith('x1', 'report.docx');
      // 不是盖在对话上的抽屉：对话与输入框照常可见、能输入
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      const input = screen.getByRole('textbox');
      await userEvent.type(input, '把第二段改短');
      expect(input).toHaveValue('把第二段改短');
      const titles = () => screen.getAllByRole('tab').map((tab) => tab.textContent);
      await userEvent.click(screen.getByRole('button', { name: '预算' }));
      expect(await screen.findByRole('region', { name: 'budget.xlsx' })).toBeInTheDocument();
      expect(titles()).toEqual(['report.docx', 'budget.xlsx']);
      expect(screen.getByRole('tab', { name: /budget\.xlsx/ })).toHaveAttribute('aria-selected', 'true');
      // 再点已经开着的：不另开，切过去
      await userEvent.click(screen.getByRole('button', { name: '季度报告' }));
      expect(titles()).toEqual(['report.docx', 'budget.xlsx']);
      await waitFor(() =>
        expect(screen.getByRole('tab', { name: /report\.docx/ })).toHaveAttribute('aria-selected', 'true'),
      );
      // 每个标签自己关；关掉最后一个，整栏收起（官方关闭规则）
      for (const name of [/budget\.xlsx/, /report\.docx/]) {
        await userEvent.click(
          within(screen.getByRole('tab', { name })).getByRole('button', { name: '关闭' }),
        );
      }
      await waitFor(() =>
        expect(screen.queryByRole('region', { name: 'report.docx' })).not.toBeInTheDocument(),
      );
      expect(screen.getByRole('textbox')).toHaveValue('把第二段改短');
    });
    it('照官方右侧栏保留打开过的文件：收起不关标签，对话头上的按钮展开回来、编辑器不用重开；离开再回来还在', async () => {
      editFile.mockClear();
      server('elsewhere', '改好了：[季度报告](report.docx)，还有[预算](budget.xlsx)');
      here = null;
      const page = renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      await userEvent.click(await screen.findByRole('button', { name: '季度报告' }));
      await userEvent.click(screen.getByRole('button', { name: '预算' }));
      expect(await screen.findByRole('region', { name: 'budget.xlsx' })).toBeInTheDocument();
      expect(editFile).toHaveBeenCalledTimes(2);

      // 收起：这一栏藏起来，标签还在；对话头上出现展开按钮
      await userEvent.click(screen.getByRole('button', { name: '收起右侧边栏' }));
      await waitFor(() =>
        expect(screen.queryByRole('region', { name: 'budget.xlsx' })).not.toBeInTheDocument(),
      );
      await userEvent.click(screen.getByRole('button', { name: '打开右侧边栏' }));
      expect(await screen.findByRole('region', { name: 'budget.xlsx' })).toBeInTheDocument();
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
        'report.docx',
        'budget.xlsx',
      ]);
      expect(editFile).toHaveBeenCalledTimes(2);

      // 离开这段对话再回来：标签和当前那个都在（官方按会话记在浏览器里）
      page.unmount();
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      expect(await screen.findByRole('region', { name: 'budget.xlsx' })).toBeInTheDocument();
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
        'report.docx',
        'budget.xlsx',
      ]);
    });
    it('文件页（官方）：对话头上「文件」或 ⌘⌥P 打开；点开的文件另开标签、交给来源的是相对路径，文件页留着', async () => {
      server('elsewhere', '好了');
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      await userEvent.click(await screen.findByRole('button', { name: '文件' }));
      // 标题行是工作文件夹的位置（官方 PathLabel）
      await waitFor(() => expect(document.querySelector('[data-files-path]')).toHaveTextContent('/w'));
      await userEvent.click(await screen.findByRole('button', { name: 'report.docx' }));
      expect(await screen.findByRole('region', { name: 'report.docx' })).toBeInTheDocument();
      expect(editFile).toHaveBeenCalledWith('x1', 'report.docx');
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['文件', 'report.docx']);
      // ⌘⌥P 回到文件页（已开着就聚焦，不另开）
      await userEvent.keyboard('{Meta>}{Alt>}p{/Alt}{/Meta}');
      await waitFor(() =>
        expect(screen.getByRole('tab', { name: /^文件/ })).toHaveAttribute('aria-selected', 'true'),
      );
      expect(screen.getAllByRole('tab')).toHaveLength(2);
      expect(listFiles).toHaveBeenCalledWith('x1', '');
    });
    it('文件标签照官方的头部：路径、打开方式（Markdown / 代码）、自动换行、重新读取；头部末端开目录树，树上点别的文件在本标签换过去', async () => {
      server('elsewhere', '好了');
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      await userEvent.click(await screen.findByRole('button', { name: '文件' }));
      await userEvent.click(await screen.findByRole('button', { name: 'notes.md' }));
      const tab = await screen.findByRole('region', { name: 'notes.md' });
      // 路径照官方：这段对话工作文件夹里的绝对路径
      expect(tab.querySelector('.kw-file-tab-path')).toHaveTextContent('/w/notes.md');
      // 默认按 Markdown 渲染；打开方式里换成「代码」看原文
      expect(await within(tab).findByRole('heading', { name: '季度报告' })).toBeInTheDocument();
      expect(within(tab).queryByRole('button', { name: '自动换行' })).toBeNull();
      await userEvent.click(within(tab).getByRole('button', { name: '打开方式' }));
      await userEvent.click(await screen.findByText('代码'));
      await waitFor(() => expect(tab.querySelector('.kw-preview-text')).toHaveTextContent('# 季度报告'));
      // 看原文时能关掉自动换行（默认开）
      const wrap = within(tab).getByRole('button', { name: '自动换行' });
      expect(wrap).toHaveAttribute('aria-pressed', 'true');
      await userEvent.click(wrap);
      expect(tab.querySelector('.kw-preview-text')).toHaveClass('is-nowrap');
      // 重新读取文件：再读一次
      const reads = readFile.mock.calls.length;
      await userEvent.click(within(tab).getByRole('button', { name: '重新读取文件' }));
      await waitFor(() => expect(readFile.mock.calls.length).toBeGreaterThan(reads));
      // 目录树在正文右边，在树上点别的文件：本标签换成它，不另开
      await userEvent.click(within(tab).getByRole('button', { name: '显示文件树' }));
      await userEvent.click(await within(tab).findByRole('button', { name: 'report.docx' }));
      expect(await screen.findByRole('region', { name: 'report.docx' })).toBeInTheDocument();
      expect(screen.getAllByRole('tab').map((item) => item.textContent)).toEqual(['文件', 'report.docx']);
    });
    it('文件标签跟着文件变：可能变了时按版本号比，变了才重新读；文件不在了在头部上方说一句，旧内容留着', async () => {
      statFile.mockResolvedValue({ version: 'v1' });
      server('elsewhere', '好了');
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      await userEvent.click(await screen.findByRole('button', { name: '文件' }));
      await userEvent.click(await screen.findByRole('button', { name: 'notes.md' }));
      const tab = await screen.findByRole('region', { name: 'notes.md' });
      expect(await within(tab).findByRole('heading', { name: '季度报告' })).toBeInTheDocument();
      await waitFor(() => expect(statFile).toHaveBeenCalledWith('x1', 'notes.md'));
      // 来源说这一层可能变了（云端是每轮回答结束）：通知跟着根目录的那几处
      const maybeChanged = () =>
        act(() => {
          watchFiles.mock.calls.filter(([, path]) => path === '').forEach(([, , listener]) => listener());
        });
      const reads = () => readFile.mock.calls.filter(([, path]) => path === 'notes.md').length;
      const before = reads();
      const asked = statFile.mock.calls.length;
      maybeChanged();
      await waitFor(() => expect(statFile.mock.calls.length).toBeGreaterThan(asked));
      expect(reads()).toBe(before);
      // 版本号变了：重新读
      statFile.mockResolvedValue({ version: 'v2' });
      maybeChanged();
      await waitFor(() => expect(reads()).toBeGreaterThan(before));
      // 文件不在了：头部上方说一句，正文还在
      statFile.mockResolvedValue('gone');
      maybeChanged();
      expect(await within(tab).findByText('文件不存在，可能已被移动或删除')).toBeInTheDocument();
      expect(within(tab).getByRole('heading', { name: '季度报告' })).toBeInTheDocument();
      // 又找到了：收起
      statFile.mockResolvedValue({ version: 'v2' });
      maybeChanged();
      await waitFor(() => expect(within(tab).queryByText('文件不存在，可能已被移动或删除')).toBeNull());
      statFile.mockResolvedValue({ version: 'v1' });
    });
    it('消息上带的附件点得开：Word 先要一份同名副本、按副本在编辑器里打开；PDF 只读预览原件；没有路径的只是文字', async () => {
      copyFile.mockClear();
      server('elsewhere', '收到', [
        { name: '简介.docx', size: 10, path: 'input/简介.docx' },
        { name: '合同.pdf', size: 5, path: 'input/合同.pdf' },
        { name: '旧的.docx', size: 1 },
      ]);
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      const chips = await screen.findByRole('list', { name: '这条消息带的附件' });
      expect(within(chips).queryByRole('button', { name: /旧的\.docx/ })).not.toBeInTheDocument();
      expect(within(chips).getByText('旧的.docx')).toBeInTheDocument();

      await userEvent.click(await within(chips).findByRole('button', { name: /简介\.docx/ }));
      const pane = await screen.findByRole('region', { name: '简介.docx' });
      expect(copyFile).toHaveBeenCalledWith('x1', { path: 'input/简介.docx' });
      expect(await within(pane).findByTitle('编辑 简介.docx')).toBeInTheDocument();
      expect(editFile).toHaveBeenCalledWith('x1', '简介.docx');
      await userEvent.click(
        within(screen.getByRole('tab', { name: /简介\.docx/ })).getByRole('button', { name: '关闭' }),
      );

      await userEvent.click(within(chips).getByRole('button', { name: /合同\.pdf/ }));
      expect(await screen.findByRole('region', { name: /合同\.pdf/ })).toBeInTheDocument();
      await waitFor(() => expect(readFile).toHaveBeenCalledWith('x1', 'input/合同.pdf'));
      expect(copyFile).toHaveBeenCalledTimes(1);
    });

    it('拿不到附件的副本（这里没开在线编辑）：照旧只读预览原件', async () => {
      copyFile.mockResolvedValueOnce(null);
      server('elsewhere', '收到', [{ name: '报价.xlsx', size: 10, path: 'input/报价.xlsx' }]);
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      const chips = await screen.findByRole('list', { name: '这条消息带的附件' });
      await userEvent.click(await within(chips).findByRole('button', { name: /报价\.xlsx/ }));
      expect(await screen.findByRole('region', { name: /报价\.xlsx/ })).toBeInTheDocument();
      expect(copyFile).toHaveBeenCalledWith('x1', { path: 'input/报价.xlsx' });
      expect(editFile).toHaveBeenLastCalledWith('x1', 'input/报价.xlsx');
    });

    it('窗口窄于 768px：右侧工作区照官方自动全屏', async () => {
      vi.stubGlobal('innerWidth', 600);
      server('elsewhere', '改好了：[季度报告](report.docx)');
      here = null;
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      await userEvent.click(await screen.findByRole('button', { name: '季度报告' }));
      const pane = await screen.findByRole('region', { name: 'report.docx' });
      expect(await within(pane).findByTitle('编辑 report.docx')).toBeInTheDocument();
      expect(pane.closest('[data-sidebar-right-panel]')).toHaveAttribute(
        'data-sidebar-right-panel',
        'fullscreen',
      );
    });
    it('这里不能继续（在别的电脑上执行）：文件链接只是文字', async () => {
      server('elsewhere', ANSWER);
      here = '在另一台电脑上执行';
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      expect(await screen.findByText(/写好了/)).toBeInTheDocument();
      expect(await screen.findByRole('status', { name: '只能看' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '季度报告' })).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: '季度报告' })).not.toBeInTheDocument();
      expect(screen.getByText(/写好了/)).toHaveTextContent('写好了：季度报告，参考了');
      here = null;
    });

    it('云端对话：文件链接按路径读业务服务，PPT 用服务端转的 PDF，顶部是下载', async () => {
      const calls = routeFetch({
        'GET /api/auth/me': jsonResponse(ME),
        'GET /api/workspaces/default/conversations/mention-options': jsonResponse({
          bases: [],
          services: [],
          skills: [],
        }),
        'GET /api/workspaces/default/answer-modes': jsonResponse([]),
        'GET /api/workspaces/default/chat-models': jsonResponse([]),
        'GET /api/workspaces/default/conversations/x1': jsonResponse({
          id: 'x1',
          title: '',
          source: 'server',
        }),
        'GET /api/workspaces/default/conversations/x1/scope': jsonResponse(null),
        'GET /api/workspaces/default/conversations/x1/feedback': jsonResponse([]),
        'GET /api/workspaces/default/conversations/x1/events': () =>
          eventsWith('做好了：[简报](out/deck.pptx)，参考了 [官网](https://example.com)'),
        'GET /api/workspaces/default/conversations/x1/artifacts': jsonResponse([]),
        'GET /api/workspaces/default/conversations/x1/citations': jsonResponse({ items: [] }),
        'GET /api/workspaces/default/conversations/x1/files/preview': (call) =>
          new Response(`%PDF-服务端转的 ${call.query.get('path')}`),
      });
      renderWithApp(<ChatPage />, { route: '/chat/x1', path: '/chat/:conversationId' });
      const deck = await screen.findByRole('button', { name: '简报' });
      expect(screen.getByRole('link', { name: /官网/ })).toBeInTheDocument();
      await userEvent.click(deck);
      const sheet = await screen.findByRole('region', { name: /deck\.pptx/ });
      expect(await within(sheet).findByText('PDF 阅读器：%PDF-服务端转的 out/deck.pptx')).toBeInTheDocument();
      // 云端对话给不出编辑：Office 文件说清楚只能预览、去哪能改
      expect(within(sheet).getByText(/暂时只能预览，不能编辑/)).toBeInTheDocument();
      expect(calls.find('GET', '/api/workspaces/default/conversations/x1/files/preview')).toHaveLength(1);
      // 云端没有本机程序可开：顶部只有下载
      expect(within(sheet).getByRole('button', { name: /下载/ })).toBeInTheDocument();
      expect(within(sheet).queryByRole('button', { name: '打开' })).not.toBeInTheDocument();
    });
  });
});

describe('会话预设按在哪执行判断（例如创造模式：云端看能不能装给云端，本机看能不能装给本机）', () => {
  it('扩展的 available 收「在不在业务服务上执行」；换到别处能用就选上，建对话时把预设交给那个来源', async () => {
    const asked: boolean[] = [];
    register('chat.presets', {
      key: 'kw-elsewhere-mode',
      label: '别处的模式',
      placeholder: '想在别处做个什么',
      available: async (server: boolean) => {
        asked.push(server);
        return !server;
      },
    });
    server();
    renderWithApp(<ChatPage />, {
      route: '/chat',
      path: '/chat',
      state: { text: '帮我做一个插件：', preset: 'kw-elsewhere-mode' },
      extraRoutes: { '/chat/:conversationId': <div>会话页</div> },
    });
    const box = await screen.findByRole('textbox', { name: '消息' });
    await waitFor(() => expect(asked).toContain(true));
    expect(box).not.toHaveAttribute('placeholder', '想在别处做个什么');
    await chooseElsewhere();
    await waitFor(() => expect(asked).toContain(false));
    // 选上了：占位换成它的（这个替身来源把回答方式固定成智能体，下拉显示的是固定的那个）
    await waitFor(() => expect(box).toHaveAttribute('placeholder', '想在别处做个什么'));
    await userEvent.type(box, '{Enter}');
    await waitFor(() => expect(startedWith).toHaveBeenCalled());
    expect(startedWith.mock.calls.at(-1)?.[0]).toMatchObject({ preset: 'kw-elsewhere-mode' });
  });
});
