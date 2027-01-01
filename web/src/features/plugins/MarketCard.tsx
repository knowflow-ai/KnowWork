/**
 * 「市场」里的一张卡片：右下角始终有一个按钮，没装的是「安装」，装了就地变成「使用」；装了但在这里用不起来的是一个点不了的，写明为什么
 * （只能仅桌面端可用，或没有能直接打开的）。怎么卸在「已安装」页签。点名字看详情。
 */
import { useState } from 'react';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import { CapabilityCard } from '../../ui/CapabilityCard';
import { PluginDetail } from '../admin/plugins/PluginDetail';
import type { PluginRow } from './rows';
import { usePluginChange, useRowUse } from './usePluginActions';

export function MarketCard({
  row,
  onChanged,
}: {
  readonly row: PluginRow;
  readonly onChanged: () => Promise<unknown>;
}) {
  const [viewing, setViewing] = useState(false);
  const change = usePluginChange(row, onChanged);
  const use = useRowUse().actionOf(row);
  return (
    <>
      <CapabilityCard
        title={row.title}
        meta={row.meta}
        description={row.description}
        status={!row.installed && row.desktopOnly ? '仅桌面端可用' : ''}
        onOpen={() => setViewing(true)}
        actions={
          row.installed ? (
            <Button
              color="secondary"
              variant="outline"
              size="sm"
              {...(use ? { 'aria-label': `使用「${row.title}」` } : {})}
              disabled={!use}
              loading={use?.pending ?? false}
              onClick={use?.run}
            >
              {use ? '使用' : row.desktopOnly ? '仅桌面端可用' : '已安装'}
            </Button>
          ) : (
            <Button
              color="primary"
              size="sm"
              aria-label={`安装「${row.title}」`}
              loading={change.pending}
              onClick={() => change.mutate('install')}
            >
              安装
            </Button>
          )
        }
      />
      {viewing ? <PluginDetail view={row.view} onClose={() => setViewing(false)} /> : null}
    </>
  );
}
