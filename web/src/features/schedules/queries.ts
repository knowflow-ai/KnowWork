/** 我的定时任务：列表（侧栏入口和页面共用一个查询）与立即运行、暂停恢复、删除 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { deleteSchedule, listMySchedules, runSchedule, setScheduleActive } from '../../api/schedules';
import { readableError } from '../../api/http';
import { toast } from '../../ui/toastStore';

export const SCHEDULES_KEY = ['me', 'schedules'] as const;

export const useMySchedules = () =>
  useQuery({ queryKey: SCHEDULES_KEY, queryFn: listMySchedules, staleTime: 60_000, retry: false });

function useScheduleMutation<T>(run: (input: T) => Promise<unknown>, success: string, failure: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: () => {
      toast.success(success);
      void client.invalidateQueries({ queryKey: SCHEDULES_KEY });
    },
    onError: (error) => toast.error(readableError(error, failure)),
  });
}

export function useScheduleActions() {
  return {
    run: useScheduleMutation(runSchedule, '已发到它的对话里，结果在对话里看', '没能立即运行，请稍后重试'),
    setActive: useScheduleMutation(
      ({ id, active }: { readonly id: string; readonly active: boolean }) => setScheduleActive(id, active),
      '已更新',
      '没能更新，请稍后重试',
    ),
    remove: useScheduleMutation(deleteSchedule, '已删除', '没能删除，请稍后重试'),
  };
}
