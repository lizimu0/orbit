import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { queryBooleanWithDefault } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

/**
 * P2 批（影响功能正确性的部分）。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('P2-a: 查询参数布尔值不能反转', () => {
  it('queryBoolean 正确解析 "false" / "0" / "no"', () => {
    /**
     * `z.coerce.boolean()` 走 JS 的 Boolean(value)，**非空字符串一律 true**：
     *   "false" → true, "0" → true, "no" → true
     * 于是 `?platformOnly=false` 让过滤反向生效，接口仍返回 200。
     */
    const schema = queryBooleanWithDefault(false);
    expect(schema.parse('false')).toBe(false);
    expect(schema.parse('0')).toBe(false);
    expect(schema.parse('no')).toBe(false);
    expect(schema.parse('off')).toBe(false);
    expect(schema.parse('true')).toBe(true);
    expect(schema.parse('1')).toBe(true);
    expect(schema.parse('yes')).toBe(true);
  });

  it('非法值直接拒绝（不静默给相反语义）', () => {
    const schema = queryBooleanWithDefault(false);
    expect(schema.safeParse('abc').success).toBe(false);
  });

  it('缺省与空串回落到默认值', () => {
    const schema = queryBooleanWithDefault(true);
    expect(schema.parse(undefined)).toBe(true);
    expect(schema.parse('')).toBe(true);
  });

  it('API 里不再有 z.coerce.boolean()', () => {
    const admin = read('apps/api/src/modules/admin/routes.ts');
    const agents = read('apps/api/src/modules/agents/routes.ts');
    expect(admin).not.toMatch(/z\.coerce\.boolean\(\)/);
    expect(agents).not.toMatch(/z\.coerce\.boolean\(\)/);
    expect(admin).toMatch(/queryBooleanWithDefault/);
    expect(agents).toMatch(/queryBooleanWithDefault/);
  });
});

describe('P2-b: 审计游标必须用第一个下划线分隔', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');

  it('用 indexOf 而不是 lastIndexOf', () => {
    /**
     * 格式是 `<ISO>_<id>`，ISO 时间不含下划线。
     * lastIndexOf 会从右边切：`...Z_cm_abc_123` → 时间含 id 片段 →
     * new Date() 失败 → 游标丢弃 → **翻页永远返回第 1 页**。
     */
    const idx = admin.indexOf('function parseAuditCursor');
    const block = admin.slice(idx, idx + 900);
    expect(block).toMatch(/cursor\.indexOf\('_'\)/);
    expect(block).not.toMatch(/lastIndexOf/);
  });
});

describe('P2-c: 超额计费必须真正生效', () => {
  const billing = read('packages/db/src/billing-invoice.ts');
  const calc = read('packages/db/src/billing-calc.ts');

  it('计费入口算出 overageTokens 并传入', () => {
    /**
     * `calculateInvoice` 一直支持 overageTokens，但**唯一调用方从未传它**
     * （只有单测传）→ 超额费用恒为 0，套餐额度用完后继续免费用模型。
     */
    expect(billing).toMatch(/const overageTokens =/);
    /**
     * ⚠️ P1-2：超额必须按**平台侧** token 算，不能用总量。
     *
     *   BYO 用量的模型费由客户直接付给供应商，平台没有垫付 ——
     *   把它算进超额就是重复收费。早期这里是 `usage.totalTokens`。
     */
    expect(billing).toMatch(/usage\.platformTokens > contractTokenLimit/);
    expect(billing, '超额不能用含 BYO 的 totalTokens').not.toMatch(
      /usage\.totalTokens > (plan|contract)TokenLimit/,
    );
    expect(billing).toMatch(/\.\.\.\(overageTokens > 0 \? \{ overageTokens \} : \{\}\)/);
  });

  it('超额单价有默认值（否则第二个条件也不满足）', () => {
    /**
     * calculateInvoice 要求 overageTokens > 0 **且** overagePerMtokUsd > 0。
     * overagePerMtokUsd 早期只从 subscription.overrides 读（默认无值），
     * 于是即使接了 overageTokens 也仍然为 0。
     */
    expect(calc).toMatch(/export const DEFAULT_OVERAGE_PER_MTOK/);
    expect(billing).toMatch(/overrides\.overagePerMtokUsd \?\? DEFAULT_OVERAGE_PER_MTOK/);
  });

  it('token 口径与配额一致（含缓存与嵌入）', () => {
    expect(billing).toMatch(/LLM_CACHED_TOKENS/);
    expect(billing).toMatch(/EMBEDDING_TOKENS/);
  });

  it('SQL 带出套餐 token 额度', () => {
    expect(billing).toMatch(/p\.limits->>'llmTokensPerMonth'/);
  });
});
