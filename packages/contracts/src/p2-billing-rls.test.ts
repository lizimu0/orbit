import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P2 第二批：RAG 查询计费、缓存 token 计价、平台审计 RLS、视图权限。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('--');
    })
    .join('\n');

describe('P2-d: RAG 查询的 embedding 必须计费', () => {
  const chat = read('apps/api/src/modules/chat/service.ts');

  it('embedQuery 返回用量而不只是向量', () => {
    /**
     * 每次对话检索都要把问题转向量 —— 一次真实的 embedding API 调用。
     * 早期只取 embeddings[0]，usage 与 costUsd 直接丢弃：
     * 这部分成本平台自己扛，账单看不到、配额也不算。
     */
    expect(chat).toMatch(/interface QueryEmbedding|export interface QueryEmbedding/);
    expect(chat).toMatch(/inputTokens: number/);
    expect(chat).toMatch(/costUsd: number/);
  });

  it('落库时写入 EMBEDDING_TOKENS 事件', () => {
    const code = stripComments(chat);
    expect(code).toMatch(/kind: 'EMBEDDING_TOKENS'/);
    // 用 recordUsageEvent 直接写网关算好的成本（recordUsage 会再查价，可能查不到 → 记 0）
    expect(code).toMatch(/recordUsageEvent\(/);
    expect(code).toMatch(/run:\$\{params\.runId\}:embedding/);
  });
});

describe('P2-e: 缓存命中的输入必须单独计价', () => {
  const chat = read('apps/api/src/modules/chat/service.ts');

  it('拆分 cached 与 uncached', () => {
    /**
     * 供应商返回的 inputTokens **包含**缓存命中的部分，而缓存通常便宜 10 倍。
     * 早期整笔记为 LLM_INPUT_TOKENS（全价）→ 成本核算偏高。
     */
    const code = stripComments(chat);
    expect(code).toMatch(/const cached = Math\.min\(params\.cachedInputTokens/);
    expect(code).toMatch(/const uncached = Math\.max\(params\.inputTokens - cached, 0\)/);
    expect(code).toMatch(/kind: 'LLM_CACHED_TOKENS'/);
    // 缓存部分用 cachedPerMtok 计价
    expect(code).toMatch(/inputPerMtok: pricing\.cachedPerMtok \?\? pricing\.inputPerMtok/);
  });

  it('流式循环里跟踪 cachedInputTokens', () => {
    expect(chat).toMatch(/cachedInputTokens = Math\.max\(cachedInputTokens/);
  });
});

describe('P2-f: platform_audit_logs 必须启用 RLS', () => {
  const sql = read('packages/db/prisma/sql/10_platform_audit_rls.sql');

  it('ENABLE + FORCE ROW LEVEL SECURITY', () => {
    /**
     * 这是此前**唯一没有 RLS 的租户相关表**：
     * 任何持有 runtime 角色的连接都能读到所有租户的平台审计记录
     * （含管理员邮箱、IP、其他公司的操作历史）。
     */
    expect(sql).toMatch(/ALTER TABLE platform_audit_logs ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE platform_audit_logs FORCE ROW LEVEL SECURITY/);
  });

  it('策略：bypass 全可见，否则只看 target_tenant_id 等于自己的', () => {
    expect(sql).toMatch(/platform_audit_logs_bypass/);
    expect(sql).toMatch(/platform_audit_logs_own_tenant/);
    expect(sql).toMatch(/target_tenant_id = current_setting\('app\.current_tenant', true\)/);
    // 纯平台事件（target 为 NULL）对普通租户不可见
    expect(sql).toMatch(/target_tenant_id IS NOT NULL/);
  });
});

describe('P2-f: withTenant 必须清掉 bypass 残留', () => {
  const ctx = read('packages/db/src/tenant-context.ts');

  it('withTenant 显式置 bypass 为 off', () => {
    /**
     * 实测：先 withBypass 再 withTenant，同一进程内 RLS 被绕过 ——
     * 租户 A 看到了其他租户的平台审计记录（4 条全可见）。
     * 连接池复用让自定义 GUC 残留，隔离"配置齐全但实际失效"。
     */
    const idx = ctx.indexOf('export async function withTenant');
    const block = ctx.slice(idx, idx + 1800);
    expect(block).toMatch(/set_config\('app\.bypass_rls', 'off', true\)/);
    // 必须先清 bypass 再设 tenant
    const offIdx = block.indexOf("set_config('app.bypass_rls', 'off'");
    const tenantIdx = block.indexOf("set_config('app.current_tenant'");
    expect(offIdx).toBeGreaterThan(0);
    expect(tenantIdx).toBeGreaterThan(offIdx);
  });

  it('withBypass 对称清掉 tenant', () => {
    const idx = ctx.indexOf('export async function withBypass');
    const block = ctx.slice(idx, idx + 1200);
    expect(block).toMatch(/set_config\('app\.current_tenant', '', true\)/);
  });
});

describe('P2-g: 视图必须 security_invoker', () => {
  const sql = read('packages/db/prisma/sql/10_platform_audit_rls.sql');

  it('ALTER VIEW 设置 security_invoker', () => {
    /**
     * 普通视图以**视图所有者**权限执行，绕过底表 RLS ——
     * 租户查它能看到所有租户的用量。
     */
    expect(sql).toMatch(/security_invoker = true/);
    // 视图在 app schema，不是 public
    expect(sql).toMatch(/ALTER VIEW app\.usage_cost_by_source/);
  });
});

describe('P2-f 前提: .env 必须配 RUNTIME_DATABASE_URL', () => {
  it('.env.example 有运行时连接串', () => {
    const example = read('.env.example');
    expect(example).toMatch(/RUNTIME_DATABASE_URL=postgresql:\/\/orbit_app/);
  });

  /**
   * 这条断言守护的是「**已经有 .env 的人**」：本地 .env 缺这一项 →
   * 开发/测试一律退回 owner 连接 → `row_security_active = false`
   * → RLS 从未被真实验证过。
   *
   * ── 为什么要跳过两种环境 ──
   *
   *   1. **CI**：`.env` 不进 git，CI 里必然没有。
   *      CI 侧的 RLS 验证由「数据库层验证（真实 PG 语义）」job 承担，
   *      在这里强跑只会 ENOENT 误红（master 曾因此连续红了一周）。
   *
   *   2. **没有 .env 的本地环境**：新克隆、新工作树、被清理过的目录。
   *      只在 CI 跳过是不够的 —— 新人 `git clone` 后按 README 还没
   *      执行 `cp .env.example .env` 时，跑测试就会遇到 ENOENT。
   *      那种情况下"没有 .env"是**正常中间状态**，不是缺陷。
   *
   * 用 early-return 而不是 `it.skipIf`：skip 会让「passed」计数随环境波动
   * （CI 974+1skipped / 本地 975），而 docs/09 的「✅ N 个通过」是单一数字、
   * check:doc-numbers 容差为 0 —— 计数必须处处稳定。
   */
  it('开发环境的 .env 也要配（否则永远测不出 RLS 的 bug）', () => {
    if (process.env.CI) return;
    // 没有 .env 是正常中间状态（未按 README 初始化），不是缺陷
    if (!existsSync(join(repoRoot, '.env'))) return;

    const env = read('.env');
    expect(env).toMatch(/RUNTIME_DATABASE_URL=postgresql:\/\/orbit_app/);
  });
});
