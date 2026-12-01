import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第三轮代码审查的防回归测试。
 *
 * 这些问题的共同点：**逻辑上"看起来对"，只有真实环境才会暴露**，
 * 所以用源码级断言锁住，防止被"顺手简化"改回去。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('P1-1: seed 只在指定 demo 账号时才提升它', () => {
  const seed = read('packages/db/src/seed.ts');
  /**
   * 去掉注释与字符串字面量后再断言。
   *
   * 注释里会引用旧写法（解释为什么不能那样写），
   * 直接正则匹配会误报 —— 这个坑已踩过两次，统一在这里处理。
   */
  const code = seed
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');

  it('不能只判断"有没有设置邮箱"', () => {
    /**
     * 早期 `Boolean(platformAdminEmail)` 只要有值就提升 demo。
     * 运维填 PLATFORM_ADMIN_EMAIL=ceo@company.com 时，
     * 被提升的是密码公开的 demo 账号 —— 比不提升更危险：
     * 运维以为配好了，实际留了个公开口令的后门。
     */
    expect(code).not.toMatch(/Boolean\(platformAdminEmail\)/);
  });

  it('必须比较邮箱是否等于 demo 账号', () => {
    expect(code).toMatch(/isDemoAccountTargeted/);
    expect(code).toMatch(/=== DEMO\.ownerEmail\.toLowerCase\(\)/);
  });
});

describe('P1-2: 生产 compose 必须传向量服务配置', () => {
  const compose = read('docker-compose.prod.yml');

  it('EMBEDDING_MODEL / BASE_URL / API_KEY 都要注入', () => {
    // 缺任一项，生产环境的知识库无法索引任何文档
    expect(compose).toMatch(/EMBEDDING_MODEL:/);
    expect(compose).toMatch(/EMBEDDING_BASE_URL:/);
    expect(compose).toMatch(/EMBEDDING_API_KEY:/);
  });
});

describe('P1-3: 向量端点的密钥不能跨供应商串用', () => {
  const providers = read('packages/llm/src/providers/index.ts');
  const block = (() => {
    // 凭据解析已提取为 embedCredential（envCredentialResolver 的实现细节）
    const i = providers.indexOf('function embedCredential');
    return providers.slice(i, i + 2600);
  })();

  it('key 与 baseUrl 必须成对回退', () => {
    /**
     * 反例（早期实现）：
     *   apiKey  = EMBEDDING_API_KEY ?? OPENAI_API_KEY
     *   baseUrl = EMBEDDING_BASE_URL ?? OPENAI_BASE_URL
     *
     * 只配 EMBEDDING_BASE_URL 而不配 EMBEDDING_API_KEY 时，
     * 会把 **OpenAI 的密钥发给 SiliconFlow** —— 真实的凭据泄露，
     * 而且日志里看不出任何异常。
     */
    expect(block, '不能出现 key 与 baseUrl 各自独立回退').not.toMatch(
      /EMBEDDING_API_KEY\)?\s*\?\?\s*trim\(source\.OPENAI_API_KEY\)/,
    );
    // 配了专用端点就必须有专用 key
    expect(block).toMatch(/if \(!embeddingApiKey\) return null/);
  });
});

describe('P1-4: 审批 resume 的 jobId 不能用时间戳', () => {
  const routes = read('apps/api/src/modules/agents/approval-routes.ts');
  const block = (() => {
    const i = routes.indexOf('async function enqueueResume');
    return routes.slice(i, i + 1400);
  })();

  it('jobId 不能含 Date.now()', () => {
    /**
     * `Date.now()` 作为 jobId 有两个致命问题：
     *   1. 同一毫秒内的两次请求互相去重 → 第二个 job 被丢弃
     *      而 run 已是 QUEUED → 永久卡住，无任何错误
     *   2. 响应超时后重试拿到新时间戳 → 两个 job 都执行 → 重复计费
     */
    expect(block).not.toMatch(/jobId:\s*`[^`]*Date\.now\(\)/);
  });

  it('jobId 使用稳定的 approvalSeq', () => {
    expect(block).toMatch(/approvalSeq/);
    expect(block).toMatch(/jobId:\s*`run_\$\{runId\}_resume_\$\{approvalSeq\}`/);
  });
});

describe('P1-5: 带 provider 前缀的模型名也能查到价格', () => {
  const pricing = read('packages/db/src/usage-pricing.ts');

  it('有 stripProviderPrefix 且 lookupPrice 会回退到裸名', () => {
    /**
     * KnowledgeBase.embeddingModel 存 `openai:text-embedding-3-small`，
     * 而 model_prices.model 是裸名。直接查必然查不到 → priced:false → 成本记 0。
     * 实测 3361 个 embedding token 全部按零成本入账。
     */
    expect(pricing).toMatch(/export function stripProviderPrefix/);
    expect(pricing).toMatch(/stripProviderPrefix\(model\)/);
    expect(pricing).toMatch(/bareModel !== model/);
  });
});

describe('P2-1: 历史泄漏的平台审计必须被清理', () => {
  const migration = read(
    'packages/db/prisma/migrations/20261128000000_platform_audit_logs/migration.sql',
  );
  const backfill = read('packages/db/prisma/sql/08_backfill_platform_audit.sql');

  it('清理逻辑必须在 sql:apply 的幂等脚本里，不能在迁移里', () => {
    /**
     * ⚠️ 这是第四轮审查发现的：迁移只在**首次应用**时执行一次。
     * 已经跑过该迁移的部署，`_prisma_migrations` 里已有记录，
     * `migrate deploy` 直接跳过 —— 而历史泄漏恰恰存在于那些库。
     * 实测：升级场景下迁移被跳过，platform.* 记录仍对租户可见。
     *
     * sql:apply 每次都重放，所以清理必须放那里。
     */
    expect(backfill, 'sql/08 必须执行清理').toMatch(
      /DELETE FROM "audit_logs"[\s\S]*?LIKE 'platform\.%'/,
    );
    expect(backfill).toMatch(/INSERT INTO "platform_audit_logs"/);

    // 迁移里不应再有实际的 DELETE（说明注释可以，语句不行）
    const migrationStatements = migration
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');
    expect(migrationStatements, '迁移里不能有 DELETE（升级路径会跳过它）').not.toMatch(
      /DELETE FROM "audit_logs"/,
    );
  });

  it('清理时临时禁用 append-only 触发器，且用守卫避免表不存在', () => {
    expect(backfill).toMatch(/DISABLE TRIGGER "audit_logs_append_only"/);
    expect(backfill).toMatch(/ENABLE TRIGGER "audit_logs_append_only"/);
    expect(backfill).toMatch(/pg_trigger/);
  });
});

describe('P2-2: 平台审计表也要只追加保护', () => {
  const rls = read('packages/db/prisma/sql/02_rls.sql');

  it('platform_audit_logs 有 append-only 触发器', () => {
    // 审计是绕过 RLS 后唯一的追责依据；
    // 能改自己的操作记录等于审计失效 —— 而那正是越权者最想抹掉的。
    expect(rls).toMatch(/platform_audit_logs_append_only/);
    expect(rls).toMatch(/BEFORE UPDATE OR DELETE ON platform_audit_logs/);
  });

  it('用 to_regclass 守卫（表可能还不存在）', () => {
    expect(rls).toMatch(/to_regclass\('public\.platform_audit_logs'\)/);
  });
});

describe('P2-3: 审计游标必须是复合键', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');

  it('游标包含 id，且翻页条件是 (时间, id) 复合比较', () => {
    /**
     * 只用时间会漏掉同一毫秒的其余记录 —— 批量操作/脚本循环很容易产生。
     * 表现是审计页静默少几条，排查越权事件时最不能容忍。
     */
    expect(admin).toMatch(/function parseAuditCursor/);
    expect(admin).toMatch(/function buildAuditCursor/);
    expect(admin).toMatch(/createdAt: cursor\.at, id: \{ lt: cursor\.id \}/);
  });
});

describe('P3-1: 只有标题的 Markdown 不能切出零片段', () => {
  it('chunker 对空 body 的 section 回退到标题本身', () => {
    /**
     * 只有标题的大纲（如目录页）早期会切 0 个 chunk，
     * 入库检查 chunks.length > 0 直接失败，用户看到"上传失败"，
     * 很难联想到"因为我的文档只有标题"。
     */
    const chunker = read('packages/rag/src/chunker.ts');
    expect(chunker).toMatch(/pieces\.length === 0/);
    expect(chunker).toMatch(/headingOnly: true/);
  });
});

describe('P3-2: 租户列表要支持游标分页', () => {
  const page = read('apps/web/src/app/admin/tenants/tenants-view.tsx');

  it('使用 nextCursor 并支持加载更多', () => {
    expect(page).toMatch(/setCursor\(result\.nextCursor\)/);
    expect(page).toMatch(/cursor,/);
    expect(page).toMatch(/加载更多/);
  });
});

describe('P3-3: /admin 在 access 过期时不能直接跳登录', () => {
  const layout = read('apps/web/src/app/admin/layout.tsx');

  it('区分 expired 与 unauthorized', () => {
    /**
     * getMe 把「未登录」「access 过期」「后端不可达」都压成 null，
     * 一律 redirect('/login') 会让"只是令牌过期"的用户被无谓地踢出，
     * 而他本可以用 refresh cookie 静默续期。
     */
    expect(layout).toMatch(/getSessionWithReason/);
    expect(layout).toMatch(/reason === 'expired'/);
    expect(layout).toMatch(/SessionRefreshing/);
  });
});
