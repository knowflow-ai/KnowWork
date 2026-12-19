/** 树形选择框：外观同下拉框，点开是带搜索的树；分组节点只展开收起不能选；搜索时留下匹配的和它们的上级。 */
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '../test/user';
import { renderWithApp } from '../test/render';
import {
  coveredBy,
  filterTree,
  labelOf,
  pathOf,
  toggleKey,
  TreeSelect,
  type TreeSelectNode,
} from './TreeSelect';

const NODES: readonly TreeSelectNode[] = [
  {
    key: 'source:builtin',
    label: '扩展知识库',
    selectable: false,
    children: [
      { key: 'knowledge_base:builtin.*', label: '全部知识库', children: [] },
      {
        key: 'knowledge_folder:f1',
        label: '产品资料',
        children: [{ key: 'knowledge_base:builtin.kb1', label: '电风扇说明书', children: [] }],
      },
    ],
  },
  {
    key: 'source:kf',
    label: 'KnowFlow',
    selectable: false,
    children: [{ key: 'knowledge_base:kf.d1', label: '制度', children: [] }],
  },
];

function Harness() {
  const [value, setValue] = useState('');
  return (
    <TreeSelect
      aria-label="知识库"
      nodes={NODES}
      value={value}
      onChange={setValue}
      placeholder="选择知识库或目录"
      searchPlaceholder="搜索"
      emptyMessage="没有匹配的选项"
    />
  );
}

describe('TreeSelect', () => {
  it('点开选一个节点，按钮上显示它的完整路径；分组节点点了只展开收起', async () => {
    renderWithApp(<Harness />);
    const trigger = screen.getByRole('button', { name: /选择知识库或目录/ });
    await userEvent.click(trigger);
    const tree = await screen.findByRole('tree', { name: '知识库' });
    await userEvent.click(within(tree).getByRole('button', { name: '扩展知识库' }));
    expect(within(tree).queryByRole('button', { name: '产品资料' })).toBeNull();
    await userEvent.click(within(tree).getByRole('button', { name: '扩展知识库' }));
    await userEvent.click(within(tree).getByRole('button', { name: '电风扇说明书' }));
    expect(screen.queryByRole('tree')).toBeNull();
    expect(
      screen.getByRole('button', { name: /扩展知识库 \/ 产品资料 \/ 电风扇说明书/ }),
    ).toBeInTheDocument();
  });

  it('搜索时只留匹配的节点和它们的上级，匹配目录时带上它下面的', async () => {
    renderWithApp(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: /选择知识库或目录/ }));
    await userEvent.type(screen.getByRole('textbox', { name: '搜索' }), '制度');
    const tree = screen.getByRole('tree', { name: '知识库' });
    expect(within(tree).getByRole('button', { name: '制度' })).toBeInTheDocument();
    expect(within(tree).queryByRole('button', { name: '产品资料' })).toBeNull();
    await userEvent.clear(screen.getByRole('textbox', { name: '搜索' }));
    await userEvent.type(screen.getByRole('textbox', { name: '搜索' }), '查不到');
    expect(screen.getByText('没有匹配的选项')).toBeInTheDocument();
  });
});

function MultiHarness({ seen }: { readonly seen: string[][] }) {
  const [value, setValue] = useState<string[]>([]);
  return (
    <TreeSelect
      multiple
      aria-label="知识库"
      nodes={NODES}
      value={value}
      onChange={(next) => {
        seen.push(next);
        setValue(next);
      }}
      placeholder="选择知识库或目录"
      searchPlaceholder="搜索"
      emptyMessage="没有匹配的选项"
    />
  );
}

describe('TreeSelect 多选', () => {
  it('点一下选上、再点取消，浮层不收；框里列出选中项的名字', async () => {
    const seen: string[][] = [];
    renderWithApp(<MultiHarness seen={seen} />);
    await userEvent.click(screen.getByRole('button', { name: /选择知识库或目录/ }));
    const tree = await screen.findByRole('tree', { name: '知识库' });
    expect(tree).toHaveAttribute('aria-multiselectable', 'true');
    await userEvent.click(within(tree).getByRole('button', { name: '电风扇说明书' }));
    await userEvent.click(within(tree).getByRole('button', { name: '制度' }));
    expect(seen.at(-1)).toEqual(['knowledge_base:builtin.kb1', 'knowledge_base:kf.d1']);
    expect(screen.getByRole('tree', { name: '知识库' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /电风扇说明书、制度/ })).toBeInTheDocument();
    await userEvent.click(within(tree).getByRole('button', { name: '电风扇说明书' }));
    expect(seen.at(-1)).toEqual(['knowledge_base:kf.d1']);
  });
});

describe('树的纯函数', () => {
  it('过滤与路径', () => {
    const kept = filterTree(NODES, '产品');
    expect(kept.map((n) => n.key)).toEqual(['source:builtin']);
    expect(kept[0]?.children.map((n) => n.key)).toEqual(['knowledge_folder:f1']);
    expect(kept[0]?.children[0]?.children.map((n) => n.key)).toEqual(['knowledge_base:builtin.kb1']);
    expect(filterTree(NODES, ' ')).toBe(NODES);
    expect(pathOf(NODES, 'knowledge_base:builtin.kb1')).toBe('扩展知识库 / 产品资料 / 电风扇说明书');
    expect(pathOf(NODES, 'nope')).toBeUndefined();
    expect(labelOf(NODES, 'knowledge_base:builtin.kb1')).toBe('电风扇说明书');
    expect(labelOf(NODES, 'nope')).toBeUndefined();
  });
});

describe('多选时选上级即含下级', () => {
  const ALL = 'knowledge_base:builtin.*';
  const FOLDER = 'knowledge_folder:f1';
  const KB = 'knowledge_base:builtin.kb1';
  // 「全部知识库」包含同组的其他项
  const nodes = NODES.map((source) => ({
    ...source,
    children: source.children.map((n) => (n.key === ALL ? { ...n, coversSiblings: true } : n)),
  }));

  it('选了目录，下面的知识库算已包含；选了「全部」，同组的都算已包含；分组本身不算', () => {
    expect([...coveredBy(nodes, [FOLDER])]).toEqual([KB]);
    expect([...coveredBy(nodes, [ALL])].sort()).toEqual([KB, FOLDER].sort());
    expect(coveredBy(nodes, [ALL]).has('source:builtin')).toBe(false);
    expect(coveredBy(nodes, ['knowledge_base:kf.d1']).size).toBe(0);
  });

  it('先选下级再选上级：下级从已选里去掉；再点一次取消', () => {
    expect(toggleKey(nodes, [KB, 'knowledge_base:kf.d1'], FOLDER)).toEqual(['knowledge_base:kf.d1', FOLDER]);
    expect(toggleKey(nodes, [FOLDER, 'knowledge_base:kf.d1'], ALL)).toEqual(['knowledge_base:kf.d1', ALL]);
    expect(toggleKey(nodes, [FOLDER], FOLDER)).toEqual([]);
  });

  it('点已包含的项：换成选它，包含它的已选项去掉（选了「全部」或上级时直接改选，不用先取消）', () => {
    expect(toggleKey(nodes, [ALL], KB)).toEqual([KB]);
    expect(toggleKey(nodes, [ALL, 'knowledge_base:kf.d1'], FOLDER)).toEqual(['knowledge_base:kf.d1', FOLDER]);
    expect(toggleKey(nodes, [FOLDER, 'knowledge_base:kf.d1'], KB)).toEqual(['knowledge_base:kf.d1', KB]);
  });

  it('树里已包含的写「已包含」；点它就改选它（包含它的上级取消）', async () => {
    function Multi() {
      const [value, setValue] = useState<string[]>([FOLDER]);
      return (
        <TreeSelect
          multiple
          aria-label="知识库"
          nodes={nodes}
          value={value}
          onChange={setValue}
          placeholder="选择知识库"
          searchPlaceholder="搜索"
          emptyMessage="没有"
        />
      );
    }
    renderWithApp(<Multi />);
    await userEvent.click(screen.getByRole('button', { name: '产品资料' }));
    const tree = await screen.findByRole('tree', { name: '知识库' });
    const kb = within(tree).getByRole('button', { name: '电风扇说明书' });
    expect(within(kb.closest('li') as HTMLElement).getByText('已包含')).toBeInTheDocument();
    await userEvent.click(kb);
    // 换成只选这个知识库：目录取消，它不再写「已包含」
    expect(within(kb.closest('li') as HTMLElement).queryByText('已包含')).toBeNull();
    expect(kb.closest('[role=treeitem]')).toHaveAttribute('aria-selected', 'true');
    const folder = within(tree).getByRole('button', { name: '产品资料' });
    expect(folder.closest('[role=treeitem]')).toHaveAttribute('aria-selected', 'false');
  });

  it('上下级各选各的（independent，带档位的「给谁用」）：选了上级，下级照样能选、不写「已包含」，已选的下级也不去掉', async () => {
    const changes: string[][] = [];
    function Independent() {
      const [value, setValue] = useState<string[]>([FOLDER]);
      return (
        <TreeSelect
          multiple
          independent
          aria-label="知识库"
          nodes={nodes}
          value={value}
          onChange={(next) => {
            changes.push(next);
            setValue(next);
          }}
          placeholder="选择知识库"
          searchPlaceholder="搜索"
          emptyMessage="没有"
        />
      );
    }
    renderWithApp(<Independent />);
    await userEvent.click(screen.getByRole('button', { name: '产品资料' }));
    const tree = await screen.findByRole('tree', { name: '知识库' });
    const kb = within(tree).getByRole('button', { name: '电风扇说明书' });
    expect(kb).not.toBeDisabled();
    expect(within(kb.closest('li') as HTMLElement).queryByText('已包含')).not.toBeInTheDocument();
    await userEvent.click(kb);
    expect(changes.at(-1)).toEqual([FOLDER, KB]);
  });
});
