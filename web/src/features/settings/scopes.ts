/**
 * API Key 能选的权限范围：内置的（api/identity.ts，与后端 principals.py 一致）加扩展登记的（插槽 settings.apiKeyScopes），
 * 建 Key 的对话框与列表都用这一份。插槽给的数组在同一份启用名单下不变，合并结果按它缓存，页面拿它当依赖时不会每次重算。
 */
import { API_KEY_SCOPES } from '../../api/identity';
import { slotItems, type ApiKeyScopeItem } from '../../slots/registry';

let cachedFrom: readonly ApiKeyScopeItem[] | null = null;
let cached: readonly ApiKeyScopeItem[] = API_KEY_SCOPES;

export function apiKeyScopes(): readonly ApiKeyScopeItem[] {
  const extra = slotItems('settings.apiKeyScopes');
  if (extra !== cachedFrom) {
    const builtIn = new Set<string>(API_KEY_SCOPES.map((scope) => scope.value));
    cached = [...API_KEY_SCOPES, ...extra.filter((scope) => !builtIn.has(scope.value))];
    cachedFrom = extra;
  }
  return cached;
}

export function scopeLabel(scope: string): string {
  return apiKeyScopes().find((item) => item.value === scope)?.label ?? scope;
}
