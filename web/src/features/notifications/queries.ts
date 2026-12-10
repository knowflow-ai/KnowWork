/** 站内通知的查询：开着页面时 5 分钟取一次（页面在后台不取，同管理员待处理的提醒）。 */
import { useQuery } from '@tanstack/react-query';
import { fetchNotices } from '../../api/notifications';

export const NOTICES = ['me', 'notifications'] as const;
const REFRESH_MS = 5 * 60 * 1000;

export const useNotices = () =>
  useQuery({ queryKey: NOTICES, queryFn: fetchNotices, refetchInterval: REFRESH_MS, retry: false });
