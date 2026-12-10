/**
 * 站内通知（server 的 notifications/）：本人最近 30 天的通知、有没有未读、点一条标已读、全部标已读。
 * 每条是「关于哪个对象的一句话」加站内链接，点了跳过去。
 */
import { request, seg } from './http';
import { bool, isRecord, listOf, num, str, text } from './parse';
import { workspacePath } from './workspace';

export interface Notice {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  /** 站内地址，以 / 开头 */
  readonly link: string;
  readonly createdAt: string;
  readonly read: boolean;
  /** 并进来的件数（同一个对象没读的合并成一条） */
  readonly count: number;
}

export interface Notices {
  readonly items: readonly Notice[];
  readonly unread: boolean;
}

function noticeOf(raw: unknown): Notice | undefined {
  if (!isRecord(raw) || !str(raw.id)) return undefined;
  const link = str(raw.link) ?? '';
  return {
    id: str(raw.id) ?? '',
    kind: str(raw.kind) ?? '',
    title: text(raw.title) ?? '',
    body: text(raw.body) ?? '',
    // 只认站内地址：服务端也只收这种，这里再挡一道
    link: link.startsWith('/') && !link.startsWith('//') ? link : '',
    createdAt: str(raw.created_at) ?? '',
    read: bool(raw.read),
    count: num(raw.count) ?? 1,
  };
}

const mine = (path = '') => workspacePath(`/me/notifications${path}`);

export async function fetchNotices(): Promise<Notices> {
  const body = await request<unknown>(mine());
  const record = isRecord(body) ? body : {};
  return { items: listOf(record.items, noticeOf), unread: bool(record.unread) };
}

export async function readNotice(id: string): Promise<void> {
  await request(mine(`/${seg(id)}/read`), { method: 'POST' });
}

export async function readAllNotices(): Promise<void> {
  await request(mine('/read'), { method: 'POST' });
}

/** 只标这几条已读（通知面板关上时，把刚才看过的标掉；看的这会儿新到的不跟着标） */
export async function readNotices(ids: readonly string[]): Promise<void> {
  await request(mine('/read'), { method: 'POST', body: { ids } });
}
