import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P2：管理端用量统计必须与配额口径一致（历史汇总 + 今天实时）。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//');
    })
    .join('\n');

describe('P2: 管理端本月用量不能只读 usage_daily', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');
  const code = stripComments(admin);

  it('租户列表合并了 usage_daily 与 usage_events', () => {
    /**
     * `usage_daily` 由 worker 每小时第 5 分钟汇总（`5 * * * *`）。
     * 只查它的话，当天产生的用量要等下一个整点才出现。
     *
     * 实测（修复前）：本月 usage_daily 3,434 vs 实际 55,629 ——
     * 管理端显示的是实际的 **6.2%**，运营据此判断用量与毛利会严重误判。
     */
    const idx = code.indexOf('const todayStart');
    expect(idx, '必须有 todayStart 边界').toBeGreaterThan(0);

    // 历史天用汇总表
    expect(code).toMatch(
      /usageDaily\.groupBy\(\{[\s\S]{0,200}day: \{ gte: monthStart, lt: todayStart \}/,
    );
    // 当天用事实表
    expect(code).toMatch(/usageEvent\.groupBy\(\{[\s\S]{0,200}occurredAt: \{ gte: todayStart \}/);
  });

  it('平台统计的模型成本也合并（否则毛利被高估）', () => {
    /**
     * `grossMarginUsd = paidUsd - modelCostUsd`。
     * 少算当天成本 = 高估毛利，而这是运营看板的核心指标。
     */
    expect(code).toMatch(
      /modelCostUsd =\s*\n?\s*Number\(usageTotals\._sum\.costUsd \?\? 0\) \+ Number\(todayUsageTotals\._sum\.costUsd \?\? 0\)/,
    );
  });

  it('平台统计的 token 总量也合并', () => {
    const idx = code.indexOf('usage: {');
    const block = code.slice(idx, idx + 400);
    expect(block).toMatch(/Number\(usageTotals\._sum\.quantity \?\? 0\)/);
    expect(block).toMatch(/Number\(todayUsageTotals\._sum\.quantity \?\? 0\)/);
  });
});

describe('P2: 事实表条件必须是「今天」，不能是「本月」', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');
  const code = stripComments(admin);

  it('所有 usageEvent 查询都用 todayStart 而非 monthStart/since', () => {
    /**
     * ⚠️ 这是我在修复过程中**实际踩到的坑**：
     *
     *   第一次写成 `occurredAt: { gte: monthStart }` —— 想当然地以为
     *   "本月的事实表"就是需要的。但事实表包含**已被 rollup 汇总过的历史天**，
     *   于是历史天被算两遍。
     *
     *   实测：覆盖率 106.2%（虚高）。改成 `gte: todayStart` 后降到 96%。
     *
     * 教训：「历史汇总 + 实时事实」这个模式里，实时部分的边界必须是
     *       "汇总的截止点"（今天 0 点），而不是查询范围的起点。
     */
    // 逐个抓 `occurredAt: { gte: X }`，断言 X 必须是 todayStart
    const bounds = [...code.matchAll(/occurredAt: \{ gte: (\w+)/g)].map((m) => m[1]);
    expect(bounds.length, '应有实时事实查询').toBeGreaterThanOrEqual(2);
    for (const bound of bounds) {
      expect(bound, '实时事实的边界必须是 todayStart').toBe('todayStart');
    }
  });
});
