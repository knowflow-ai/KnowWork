/**
 * 资源授权页「查权限」「按资源」选资源用的树：按资源类型分组，知识库照知识源与目录成树（和授权时选知识库同一棵），
 * 工具按 MCP 服务分组，别的类型平铺。只列具体的资源和目录，不列「全部知识库」「全部工具」这类通配（问的是某一个资源）。
 */
import type { TreeSelectNode } from '../../../ui/TreeSelect';
import { resourceOptions } from './form';
import { resourceIcon } from './icons';
import { knowledgeNodes } from './KnowledgeBasePicker';
import type { Directory } from './labels';
import { toolNodes } from './ToolPicker';

function concrete(nodes: readonly TreeSelectNode[]): readonly TreeSelectNode[] {
  return nodes
    .filter((node) => !node.key.endsWith('*'))
    .map((node) => ({ ...node, children: concrete(node.children) }));
}

function nodesOf(type: string, dir: Directory): readonly TreeSelectNode[] {
  if (type === 'knowledge_base') return concrete(knowledgeNodes(dir.knowledge, dir.trees));
  if (type === 'tool') return concrete(toolNodes(dir.tools));
  return resourceOptions(type, dir).map((option) => {
    const key = `${type}:${option.value}`;
    return { key, label: option.label, icon: resourceIcon(key), children: [] };
  });
}

/** 数据类在前（知识库最先，设计稿），能力类在后 */
const FIRST = ['knowledge_base'];

export function resourceTree(dir: Directory): readonly TreeSelectNode[] {
  const order = (value: string) => (FIRST.includes(value) ? 0 : 1);
  return [...dir.resourceTypes]
    .sort((a, b) => order(a.value) - order(b.value))
    .map((type) => ({
      key: `type:${type.value}`,
      label: type.label,
      selectable: false,
      children: nodesOf(type.value, dir),
    }))
    .filter((group) => group.children.length > 0);
}
