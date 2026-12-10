/** 飞书扫码这一步的进度形状（FeishuScan.tsx 的 ScanSteps）：渠道注册和个人助理扫码都转成它。 */

/** 一次扫码的进度：等扫码（带创建页和验证码）、建好了（result：渠道是 App ID，个人助理是机器人编号）、结束了（带原因） */
export interface ScanProgress {
  readonly id: string;
  readonly phase: 'waiting' | 'done' | 'ended';
  readonly url: string;
  readonly code: string;
  readonly result: string;
  readonly ended: string;
}

/** 怎么开始、怎么查进度、怎么放弃 */
export interface ScanSource {
  readonly queryKey: readonly unknown[];
  readonly start: () => Promise<ScanProgress>;
  readonly poll: (id: string) => Promise<ScanProgress>;
  readonly cancel: (id: string) => Promise<void>;
}

/** 飞书注册的结束原因，渠道和个人助理一样的说法 */
export const SCAN_ENDED: Readonly<Record<string, string>> = {
  expired: '二维码过期了，换一个新的再扫',
  denied: '在飞书里取消了创建',
};
