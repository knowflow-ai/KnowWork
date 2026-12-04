/**
 * 测试用（只在 tests/overlays/plugin-presets.yml 里挂）：像环境层那样登记一个会话预设 kw-test-mode，内容是测试用的探针
 * 工具插件。合同里带 preset: kw-test-mode 的会话才有 kw_preset_probe。
 */

import { registerSessionPreset } from './plugin-presets.mjs'

export const name = 'knowwork-test-session-preset'

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  ctx.effect(() => registerSessionPreset('kw-test-mode', { rows: [{ name: '@knowwork/dsh-host/test-preset-tool' }] }),
    'knowwork.test-session-preset')
}
