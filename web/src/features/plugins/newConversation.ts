/**
 * 为在右边打开插件新建一段对话（插件页的「使用」）：建好以后预热，宿主上先按这个人的插件
 * 开好会话，智能体第一句不用等。预热尽力而为：没热好时调操作的那一下业务服务照样先打开会话。
 */
import { warmConversation } from '../../api/conversations';

export async function startPluginConversation<T extends { readonly id: string }>(
  create: () => Promise<T>,
): Promise<T> {
  const created = await create();
  await warmConversation(created.id).catch(() => undefined);
  return created;
}
