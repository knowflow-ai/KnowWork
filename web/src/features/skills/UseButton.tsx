/**
 * 技能卡片右下角的「使用」：进新对话，输入框里已经点名这个技能（同问数的「去问」，带着 mentions 进 /chat；胶囊写给人看的名字，
 * 宿主按内部名 id 加载）。
 */
import { useNavigate } from 'react-router';
import { Button } from '@openai/apps-sdk-ui/components/Button';
import type { NewChatState } from '../chat/ChatPage';
import type { SkillRow } from './rows';

export function UseButton({ row }: { readonly row: SkillRow }) {
  const navigate = useNavigate();
  const state: NewChatState = { mentions: [{ type: 'skill', id: row.name, name: row.title }] };
  return (
    <Button
      color="secondary"
      variant="outline"
      size="sm"
      aria-label={`使用「${row.title}」`}
      onClick={() => navigate('/chat', { state })}
    >
      使用
    </Button>
  );
}
