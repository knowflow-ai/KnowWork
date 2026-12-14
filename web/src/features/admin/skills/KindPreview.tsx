/**
 * 扩展登记的技能类型的预览（插槽 skills.kind.preview，按清单里的 kind 认）：审核抽屉、管理端技能详情、我的技能详情共用。
 * before 是空间里已有那份的类型定义（只有审核更新时给，用来对比）。没登记这个类型的什么都不画。
 */
import type { SkillManifest } from '../../../api/skills';
import { slotItems } from '../../../slots/registry';

export function KindPreview({
  manifest,
  before = null,
}: {
  readonly manifest: SkillManifest | null | undefined;
  readonly before?: Readonly<Record<string, unknown>> | null;
}) {
  const definition = manifest?.kindDefinition;
  if (!manifest?.kind || !definition) return null;
  return (
    <>
      {slotItems('skills.kind.preview')
        .filter((item) => item.kind === manifest.kind)
        .map(({ Component }, index) => (
          <Component key={index} definition={definition} before={before} />
        ))}
    </>
  );
}
