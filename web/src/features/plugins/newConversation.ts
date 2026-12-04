/**
 * 为打开插件界面新建一段对话（插件页的「打开」、新对话页输入框「+」里的插件共用）：建好以后预热，宿主上先按这个人的插件
 * 开好会话，界面第一次调操作不用等。预热尽力而为：没热好时调操作的那一下业务服务照样先打开会话。
 */
import { warmConversation } from '../../api/conversations';

export async function startPluginConversation(
  create: () => Promise<{ readonly id: string }>,
): Promise<string> {
  const { id } = await create();
  await warmConversation(id).catch(() => undefined);
  return id;
}
