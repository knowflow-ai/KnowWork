/**
 * 左栏的视图状态：直接用官方的 store（dsh-client-ui-workspace 的 createWorkspaceViewStore：分组方式、排序、归档筛选、
 * 每组展开、手动排序记录），官方自己存浏览器（键 dsh.workspace.view.v5）。整页一份。
 */
import { createWorkspaceViewStore } from '@deepseek-ai/dsh-client-ui-workspace/src/client/stores.ts';
import { bindStore } from '../../official/store';

export const workspaceViewHandle = createWorkspaceViewStore();
export const workspaceView = bindStore(workspaceViewHandle);
