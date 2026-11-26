import { randomBytes } from 'node:crypto';

/**
 * slug 生成。
 *
 * 约束：`Project` 是 `@@unique([tenantId, slug])`，`Tenant` 是全局 `slug @unique`。
 * 所以绝不能直接拿 name 当 slug（中文名会变成空串，重名会直接撞约束），
 * 统一走这里：归一化 → 截断 → 冲突时追加随机后缀。
 */

const MAX_SLUG_LENGTH = 48;
const SUFFIX_LENGTH = 4;

/** 归一化：小写、去变音符号、非 [a-z0-9] 折叠成单个连字符 */
export function slugify(input: string, fallback = 'item'): string {
  const normalized = input
    .normalize('NFKD')
    // 去掉组合用变音符号（é → e）
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '');

  if (normalized.length > 0) return normalized;

  // 纯中文 / 纯符号的名称归一化后为空：退化成 `<fallback>-<随机>`，
  // 保证唯一且仍然是合法 URL 片段
  return `${fallback}-${randomSuffix(6)}`;
}

function randomSuffix(length: number): string {
  // base36 里取字母数字，去掉可能出现的 '-'/'_'，长度按字节对齐后截断
  return randomBytes(Math.ceil(length / 2))
    .toString('hex')
    .slice(0, length);
}

/** 冲突时追加 4 位随机后缀（保留可读性，同时把碰撞概率压到可忽略） */
export function withRandomSuffix(slug: string): string {
  const base = slug.slice(0, MAX_SLUG_LENGTH - SUFFIX_LENGTH - 1).replace(/-+$/g, '');
  return `${base}-${randomSuffix(SUFFIX_LENGTH)}`;
}
