/**
 * 树形选择框：外观同组件库的 Select（直接用它的 SelectControl），点开是带搜索的可展开树（Tree）。
 * 用在要按层级挑的地方，例如授权时选知识源下的目录或知识库：平铺的下拉看不出层级，同名目录也分不清。
 * 浮层放进 portal（Radix Popover，对话框的滚动区裁不掉）；打开时焦点交给搜索框（照 Combobox 自己管，
 * 组件库 Popover 的自动聚焦放在对话框里会被焦点陷阱拉回）。分组节点（selectable: false）只用来展开收起。
 * multiple 时可以选多个（「给谁用」挑部门、用户组、成员）：点一下选上或取消、浮层不收，框里列出选中项的名字。
 * 选上级即含下级：选了上级，下级显示「已包含」；点已包含的下级就改选它（包含它的上级取消，不用先手动取消上级）；
 * 先选了下级再选上级，下级从已选里去掉。
 * 「全部知识库」「全体成员」这类项（coversSiblings）同理包含同组的其他项：选着「全体成员」时点某个部门，就换成只给这个部门。
 * independent 时不算包含：上级、下级各选各的（带档位的「给谁用」要能「全体成员使用 + 财务部编辑」，见 TieredUsersDialog）。
 */
import { useRef, useState, type ReactNode } from 'react';
import { Popover } from 'radix-ui';
import { Input } from '@openai/apps-sdk-ui/components/Input';
import { Search } from '@openai/apps-sdk-ui/components/Icon';
import { SelectControl } from '@openai/apps-sdk-ui/components/SelectControl';
import { Tree, type TreeNode } from './Tree';

export interface TreeSelectNode {
  readonly key: string;
  readonly label: string;
  readonly children: readonly TreeSelectNode[];
  /** false 时只是分组，不能选 */
  readonly selectable?: boolean;
  /** 名字前面的类型图标（目录、知识库……），只在树里显示；搜索与选中后的路径只用 label */
  readonly icon?: ReactNode;
  /** 「全部知识库」「全部工具」「全体成员」：选它就包含同组的其他项（及其下级） */
  readonly coversSiblings?: boolean;
}

interface Common {
  readonly nodes: readonly TreeSelectNode[];
  readonly placeholder: string;
  readonly searchPlaceholder: string;
  readonly emptyMessage: string;
  readonly disabled?: boolean;
  readonly invalid?: boolean;
  /** 树的名字（读屏、测试按它找） */
  readonly 'aria-label': string;
}

interface Single extends Common {
  readonly multiple?: false;
  readonly value: string;
  readonly onChange: (key: string) => void;
}

interface Multiple extends Common {
  readonly multiple: true;
  readonly value: readonly string[];
  readonly onChange: (keys: string[]) => void;
  /** 上级不包含下级，各选各的（各自还要定一档时用） */
  readonly independent?: boolean;
}

type Props = Single | Multiple;

/** 只留名字里有 query 的节点和它们的上级；节点本身匹配时整棵子树都留（搜目录名时连同下面的一起看到）。 */
export function filterTree(nodes: readonly TreeSelectNode[], query: string): readonly TreeSelectNode[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return nodes;
  return nodes.flatMap((node) => {
    if (node.label.toLowerCase().includes(wanted)) return [node];
    const children = filterTree(node.children, wanted);
    return children.length > 0 ? [{ ...node, children }] : [];
  });
}

/** 节点自己的名字；找不到返回 undefined。 */
export function labelOf(nodes: readonly TreeSelectNode[], key: string): string | undefined {
  for (const node of nodes) {
    if (node.key === key) return node.label;
    const below = labelOf(node.children, key);
    if (below !== undefined) return below;
  }
  return undefined;
}

/** 节点从根起的完整路径（「扩展知识库 / 产品资料 / 电风扇说明书」）；找不到返回 undefined。 */
export function pathOf(nodes: readonly TreeSelectNode[], key: string): string | undefined {
  for (const node of nodes) {
    if (node.key === key) return node.label;
    const below = pathOf(node.children, key);
    if (below !== undefined) return `${node.label} / ${below}`;
  }
  return undefined;
}

/** 下级里能选的项（分组本身只展开收起，不算）。 */
function descendants(node: TreeSelectNode, into: Set<string>): void {
  for (const child of node.children) {
    if (child.selectable !== false) into.add(child.key);
    descendants(child, into);
  }
}

/** 已选项包含了的节点：已选项的下级；选了「全部…」（coversSiblings）的，同组的其他项及其下级。 */
export function coveredBy(nodes: readonly TreeSelectNode[], selected: readonly string[]): Set<string> {
  const chosen = new Set(selected);
  const covered = new Set<string>();
  const walk = (siblings: readonly TreeSelectNode[]) => {
    const all = siblings.some((node) => node.coversSiblings && chosen.has(node.key));
    for (const node of siblings) {
      if (all && !(node.coversSiblings && chosen.has(node.key))) {
        if (node.selectable !== false) covered.add(node.key);
        descendants(node, covered);
      } else if (chosen.has(node.key)) {
        descendants(node, covered);
      } else {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return covered;
}

/**
 * 多选点一下：已选的取消；没选的选上，并去掉被它包含了的已选项。点的是被已选项包含了的（选着「全部…」或它的上级），
 * 先去掉包含它的那几个再选它，即改选它。
 */
export function toggleKey(nodes: readonly TreeSelectNode[], value: readonly string[], key: string): string[] {
  if (value.includes(key)) return value.filter((k) => k !== key);
  const covering = value.filter((k) => coveredBy(nodes, [k]).has(key));
  const next = [...value.filter((k) => !covering.includes(k)), key];
  const covered = coveredBy(nodes, next);
  return next.filter((k) => !covered.has(k));
}

function toTree(nodes: readonly TreeSelectNode[]): readonly TreeNode[] {
  return nodes.map((node) => ({
    key: node.key,
    title: node.icon ? (
      <span className="kw-tree-node">
        <span className="kw-tree-node-icon" aria-hidden>
          {node.icon}
        </span>
        {node.label}
      </span>
    ) : (
      node.label
    ),
    selectable: node.selectable,
    children: toTree(node.children),
  }));
}

/** 框里显示什么：单选是完整路径，多选是各项的名字（顿号隔开，太长时由控件截断）。 */
function display(props: Props): string | undefined {
  if (!props.multiple) return props.value ? pathOf(props.nodes, props.value) : undefined;
  const names = props.value.flatMap((key) => labelOf(props.nodes, key) ?? []);
  return names.length > 0 ? names.join('、') : undefined;
}

export function TreeSelect(props: Props) {
  const { nodes, placeholder, searchPlaceholder, emptyMessage, disabled, invalid } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const shown = filterTree(nodes, query);
  const selected = display(props);
  const toggle = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  };
  const pick = (key: string) => {
    if (!props.multiple) {
      props.onChange(key);
      toggle(false);
      return;
    }
    props.onChange(
      props.independent
        ? props.value.includes(key)
          ? props.value.filter((k) => k !== key)
          : [...props.value, key]
        : toggleKey(nodes, props.value, key),
    );
  };
  return (
    <Popover.Root open={open} onOpenChange={toggle}>
      <Popover.Anchor asChild>
        <SelectControl
          block
          selected={selected !== undefined}
          disabled={disabled}
          invalid={invalid}
          aria-haspopup="tree"
          aria-expanded={open}
          onInteract={() => toggle(!open)}
        >
          {selected ?? placeholder}
        </SelectControl>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          className="kw-combobox-menu kw-tree-select-menu"
          align="start"
          sideOffset={4}
          style={{ width: 'var(--radix-popover-trigger-width)' }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            search.current?.focus();
          }}
        >
          <Input
            ref={search}
            size="sm"
            aria-label={searchPlaceholder}
            placeholder={searchPlaceholder}
            startAdornment={<Search className="fill-secondary" width={14} height={14} />}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {shown.length === 0 ? (
            <div className="kw-combobox-empty">{emptyMessage}</div>
          ) : (
            <Tree
              // 搜索时换一棵树：之前收起过的节点全部重新展开，匹配的都看得到
              key={query.trim() ? 'search' : 'all'}
              aria-label={props['aria-label']}
              className="kw-tree-select-tree"
              nodes={toTree(shown)}
              selected={props.value}
              multiple={props.multiple}
              covered={props.multiple && !props.independent ? coveredBy(nodes, props.value) : undefined}
              onSelect={pick}
            />
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
