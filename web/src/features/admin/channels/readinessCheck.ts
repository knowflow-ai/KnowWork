/** 就绪检查查哪一个、怎么查（Readiness.tsx）：渠道和个人助理各给各的。 */
import { checkChannel, type Readiness } from '../../../api/channels';
import { KEYS } from '../queries';

export interface ReadinessCheck {
  readonly queryKey: readonly unknown[];
  readonly check: () => Promise<Readiness>;
}

/** 渠道机器人的检查 */
export const channelCheck = (channelId: string): ReadinessCheck => ({
  queryKey: [...KEYS.channels, 'check', channelId],
  check: () => checkChannel(channelId),
});
