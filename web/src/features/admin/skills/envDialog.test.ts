import { describe, expect, it } from 'vitest';
import { envChanges, hostsChanges, initialHosts } from './skillsModel';

describe('环境变量对话框交给服务端的改动', () => {
  it('填了的给新值，勾了清空的给 null，没动的不交', () => {
    expect(envChanges({ A: 'x', B: '' }, new Set(['C']))).toEqual({ A: 'x', C: null });
    expect(envChanges({ A: 'x' }, new Set(['A']))).toEqual({ A: null });
    expect(envChanges({}, new Set())).toEqual({});
  });

  it('允许发往的域名：管理员填的优先、其次作者写的；只交改了的，清空交 null（回到作者写的）', () => {
    const env = [
      {
        name: 'CRM_TOKEN',
        required: true,
        description: '',
        hosts: ['api.crm.example.com'],
        inject: 'proxy' as const,
      },
      { name: 'WEBHOOK', required: false, description: '', hosts: [], inject: 'proxy' as const },
      { name: 'DB_PASSWORD', required: true, description: '', hosts: [], inject: 'env' as const },
    ];
    const initial = initialHosts(env, { WEBHOOK: ['hooks.example.com'] });
    expect(initial).toEqual({ CRM_TOKEN: 'api.crm.example.com', WEBHOOK: 'hooks.example.com' });
    expect(hostsChanges({ CRM_TOKEN: 'api.crm.example.com' }, initial)).toEqual({});
    expect(hostsChanges({ CRM_TOKEN: 'a.example.com，B.example.com  c.example.com' }, initial)).toEqual({
      CRM_TOKEN: ['a.example.com', 'b.example.com', 'c.example.com'],
    });
    expect(hostsChanges({ WEBHOOK: ' ' }, initial)).toEqual({ WEBHOOK: null });
  });
});
