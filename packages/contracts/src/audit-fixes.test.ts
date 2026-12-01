import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 代码审查发现的问题的防回归测试。
 *
 * 这些都是**真实 bug**，且每一类都符合一个特征：
 *   「不跑真实环境就发现不了，改回去也不会有测试失败」。
 * 所以用源码级断言锁住。
 *
 * 对应审查编号见各测试标题。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('P1-1: 生产 compose 必须提供运行时连接串', () => {
  const compose = read('docker-compose.prod.yml');

  it('x-app-env 同时提供 DATABASE_URL 与 RUNTIME_DATABASE_URL', () => {
    // api/worker 把 DATABASE_URL 当作运行时账号；
    // 代码里 RUNTIME_DATABASE_URL 是生产环境硬性要求，缺失会直接启动失败。
    expect(compose).toMatch(/RUNTIME_DATABASE_URL:/);
  });

  it('迁移服务使用独立的迁移账号', () => {
    expect(compose).toMatch(/MIGRATION_DATABASE_URL/);
  });
});

describe('P1-2: embed 路由不能指向 chat 模型', () => {
  const routes = read('packages/llm/src/routes.ts');

  it('embed 的候选为空或指向真正的 embedding 模型', () => {
    // 早期把 embed 指到 qwen3.8-27b（chat 模型），
    // 结果是文档上传后永远 FAILED，错误信息还说"模型不存在"。
    const embedBlock = /embed:\s*\{[\s\S]*?\n {2}\},/.exec(routes)?.[0] ?? '';
    expect(embedBlock, '没找到 embed 路由定义').not.toBe('');

    // 只检查**实际配置的 model 字段**（注释里提到 chat 模型是说明性文字，不算违规）
    const configuredModels = [...embedBlock.matchAll(/model:\s*'([^']+)'/g)].map((m) => m[1]);
    for (const model of configuredModels) {
      expect(String(model).toLowerCase(), `embed 路由配置了非 embedding 模型：${model}`).toContain(
        'embed',
      );
    }

    // 应显式声明为空（而非静默配一个错的）
    expect(embedBlock).toContain('candidates: []');
  });
});

describe('P1-3: 刷新 token 后必须保存', () => {
  const client = read('apps/web/src/lib/api-client.ts');

  it('refreshSession 会把新 token 写回', () => {
    // 早期只返回 response.ok，不更新 accessToken →
    // 刷新"成功"了但下一个请求还是旧 token → 无限 401。
    const idx = client.indexOf('async function refreshSession');
    const body = client.slice(idx, idx + 1400);
    expect(body, 'refreshSession 必须调用 setAccessToken 保存新 token').toMatch(/setAccessToken\(/);
  });

  it('有主动续期逻辑（不只在 401 后被动刷新）', () => {
    expect(client).toMatch(/msUntilExpiry/);
    expect(client).toMatch(/remaining < 60_000|remaining\s*<\s*60000/);
  });
});

describe('P1-4: Agent 入队失败必须标记 run 失败', () => {
  const routes = read('apps/api/src/modules/agents/routes.ts');

  it('入队包在 try/catch 里并标记 FAILED', () => {
    // 否则 run 永远停在 QUEUED：没有 worker 会捡它，用户看到"排队中"一直转。
    const idx = routes.indexOf('QUEUE_NAMES.AGENT_RUN');
    const after = routes.slice(idx, idx + 1600);
    expect(after).toMatch(/catch/);
    expect(after).toMatch(/status: 'FAILED'/);
    expect(after).toMatch(/QUEUE_UNAVAILABLE/);
  });
});

describe('P1-6: 停用租户仍要出账', () => {
  const billing = read('packages/db/src/billing-invoice.ts');

  it('listBillableTenants 包含 SUSPENDED', () => {
    // 只取 ACTIVE 会让"停用前已产生的用量"永远不出账 —— 直接收入损失。
    const idx = billing.indexOf('listBillableTenants');
    const body = billing.slice(idx, idx + 900);
    expect(body).toMatch(/status IN \('ACTIVE', 'SUSPENDED'\)/);
  });
});

describe('P2-1: 配额读取数据库套餐限额', () => {
  const quota = read('apps/api/src/lib/quota.ts');

  it('从 plans 表读 limits，而不是只用硬编码常量', () => {
    expect(quota).toMatch(/tx\.plan\.findUnique/);
  });

  it('有 JSON 规整逻辑（脏数据不能静默失效）', () => {
    // limits 是 JSONB，可能是任意形状。直接 as 会让 undefined 流进比较，
    // 表现为"配额永远不超"。
    expect(quota).toMatch(/normalizePlanLimits/);
  });
});

describe('P2-2: 平台审计不写租户', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');

  it('平台操作写 platformAuditLog', () => {
    expect(admin).toMatch(/tx\.platformAuditLog\.create/);
  });

  it('授予管理员/改套餐不写租户审计', () => {
    // 定位授予管理员那段，确认里面没有 auditLog.create
    const grantIdx = admin.indexOf("'platform.admin.granted'");
    expect(grantIdx).toBeGreaterThan(0);
    const window = admin.slice(grantIdx, grantIdx + 900);
    expect(window).not.toMatch(/tx\.auditLog\.create/);
  });
});

describe('P2-5: SDK 非幂等请求不重试', () => {
  const http = read('packages/sdk/src/http.ts');

  it('重试条件包含幂等判断', () => {
    // POST/PATCH 重试会重复创建资源（如重复发起 Agent 运行并重复计费）。
    expect(http).toMatch(/retryable/);
    expect(http).toMatch(/spec\.idempotent === true/);
  });

  it('网络错误与超时的重试也受幂等约束', () => {
    // 传输层错误（网络/超时）统一走 handleTransportError，重试判据收敛在 ctx 上
    const matches = http.match(/if \(ctx\.retryable && ctx\.attempt <= ctx\.maxRetries\)/g) ?? [];
    expect(matches.length, '网络错误与超时两处都应检查 retryable').toBeGreaterThanOrEqual(2);
  });
});

// ===========================================================================
// 第二轮审查（2026-11-28）
// ===========================================================================

describe('P1-1: platform_audit_logs 必须有迁移', () => {
  it('迁移目录里包含该表的 CREATE TABLE', () => {
    const { readdirSync, existsSync } = require('node:fs') as typeof import('node:fs');
    const dir = join(repoRoot, 'packages/db/prisma/migrations');
    const dirs = readdirSync(dir).filter((d) => existsSync(join(dir, d, 'migration.sql')));

    const hasTable = dirs.some((d) => {
      const sql = read(join('packages/db/prisma/migrations', d, 'migration.sql'));
      return /CREATE TABLE "platform_audit_logs"/.test(sql);
    });

    expect(
      hasTable,
      'schema 里有 platform_audit_logs，但迁移文件里没有 —— 空库 migrate deploy 会缺表',
    ).toBe(true);
  });
});

describe('P1-2: 残留 cookie 不能把用户锁在登录页外', () => {
  const mw = read('apps/web/src/middleware.ts');

  it('/login 的跳转判据必须是 orbit_at，而不是"曾登录"信号', () => {
    // 若用 hasSessionCookie（含 orbit_tid），退出后残留的 tid 会让
    // /login 立刻弹回 /dashboard，而 SSR 又拿不到用户 → 彻底锁死。
    //
    // 注意：middleware 里有多处 `AUTH_ONLY_PATHS.some`（force 清理分支也用了），
    // 所以要锚定到**真正读取 ACCESS_COOKIE 的那一处**，而不是第一个匹配位置。
    const idx = mw.indexOf('readCookie(request, ACCESS_COOKIE) && AUTH_ONLY_PATHS.some');
    expect(idx, '/login 跳转必须检查 orbit_at').toBeGreaterThan(0);
  });

  it('无可访问凭证时会清理残留的提示 cookie', () => {
    expect(mw).toMatch(/cookies\.delete\(SESSION_HINT_COOKIE\)/);
  });
});

describe('P1-3: embedding 可通过环境变量启用', () => {
  const routes = read('packages/llm/src/routes.ts');
  const env = read('packages/config/src/env.ts');

  it('有 buildDefaultRoutes，且读 EMBEDDING_MODEL', () => {
    expect(routes).toMatch(/buildDefaultRoutes/);
    expect(routes).toMatch(/EMBEDDING_MODEL/);
  });

  it('env schema 定义了 embedding 相关变量', () => {
    expect(env).toMatch(/EMBEDDING_MODEL/);
    expect(env).toMatch(/EMBEDDING_BASE_URL/);
    expect(env).toMatch(/EMBEDDING_API_KEY/);
  });

  it('embedding 使用独立的 provider kind（可用不同端点）', () => {
    // 复用 openai 会让 embedding 被迫走 chat 的 baseURL。
    expect(routes).toMatch(/provider: 'openai-embed'/);
  });

  it('createGateway 用 buildDefaultRoutes 而非静态常量', () => {
    const index = read('packages/llm/src/index.ts');
    expect(index).toMatch(/buildDefaultRoutes\(\)/);
  });
});

describe('P1-4: 审批恢复入队失败必须标记 FAILED', () => {
  const routes = read('apps/api/src/modules/agents/approval-routes.ts');

  it('入队包在 try/catch 里', () => {
    const idx = routes.indexOf("'resume'");
    expect(idx).toBeGreaterThan(0);
    const window = routes.slice(Math.max(0, idx - 300), idx + 1500);
    expect(window).toMatch(/catch/);
    expect(window).toMatch(/status: 'FAILED'/);
    expect(window).toMatch(/QUEUE_UNAVAILABLE/);
  });
});

describe('P1-5: seed 默认不提升 demo 账号', () => {
  const seed = read('packages/db/src/seed.ts');

  it('管理员邮箱必须显式指定，不能回落到 demo', () => {
    // 早期 `?? DEMO.ownerEmail` 会把公开口令的 demo 账号变成平台管理员。
    //
    // 注意：注释里会提到这个旧写法（说明问题背景），
    // 所以要**去掉注释后**再断言，否则会误报。
    const code = seed
      .split('\n')
      .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
      .join('\n');

    expect(code, 'seed 不能默认把 demo 账号提升为管理员').not.toMatch(
      /PLATFORM_ADMIN_EMAIL\s*\?\?\s*DEMO\.ownerEmail/,
    );
    expect(code).toMatch(/PLATFORM_ADMIN_EMAIL\?\.trim\(\)/);
  });
});

describe('P2-1: 跨租户审计合并两个数据源', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');

  it('同时查询 auditLog 与 platformAuditLog', () => {
    // 只查平台表会让管理员看不到任何租户内安全事件（登录失败、密钥吊销）。
    expect(admin).toMatch(/tx\.auditLog\.findMany/);
    expect(admin).toMatch(/tx\.platformAuditLog\.findMany/);
  });
});

describe('P2-2: 审计查询复用事务连接', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');

  it('loadActorEmail 接收 tx，不用全局 prisma', () => {
    // 事务内用全局 prisma 会另开连接：高并发下耗尽连接池，极端时死锁。
    const idx = admin.indexOf('async function loadActorEmail');
    const window = admin.slice(idx, idx + 400);
    expect(window, 'loadActorEmail 的第一个参数应是 tx').toMatch(/loadActorEmail\(\s*tx/);
    expect(window).not.toMatch(/prisma\.user\.findUnique/);
  });
});

describe('P2-3: 零额度不能除零', () => {
  const quota = read('apps/api/src/lib/quota.ts');

  it('有 computePercent 处理 limit === 0', () => {
    expect(quota).toMatch(/function computePercent/);
    expect(quota).toMatch(/limit === 0/);
  });
});

// ===========================================================================
// embedding 配置（2026-11-28 接入 SiliconFlow 时发现）
// ===========================================================================

describe('embedding 凭据解析必须过滤空字符串', () => {
  const providers = read('packages/llm/src/providers/index.ts');

  it('openai-embed 不能直接用 ?? 回退', () => {
    /**
     * `.env` 里写 `EMBEDDING_API_KEY=`（声明但未填）时值是 `''` 而非 undefined。
     * `??` 只在 null/undefined 时回退 —— `'' ?? OPENAI_API_KEY` 得到 `''`，
     * 随后 `if (!apiKey) return null` 直接失败。
     *
     * 后果：用户留了一行空占位，即使 OPENAI_API_KEY 完全可用，
     * embedding 也报「没有可用候选」，排查方向被误导。
     */
    // 凭据解析已提取为 embedCredential；trimEnv 是统一的去空白入口
    const idx = providers.indexOf('const trimEnv');
    expect(idx).toBeGreaterThan(0);
    const block = providers.slice(idx, idx + 1200);

    expect(block, 'openai-embed 必须先 trim 再判断').toMatch(/trim\(/);
    expect(block, '不能出现裸的 ?? OPENAI_API_KEY 回退').not.toMatch(
      /EMBEDDING_API_KEY\s*\?\?\s*source\.OPENAI_API_KEY/,
    );
  });

  it('openai-compat 的本地 key 不能用裸 ?? 回退到 not-needed', () => {
    // 空字符串会绕过 ?? 得到 ''，让 Authorization 变成 `Bearer `（尾部空），
    // 有些本地推理实现会因此 401。
    const idx = providers.indexOf("case 'openai-compat'");
    const block = providers.slice(idx, idx + 600);
    expect(block).not.toMatch(/OPENAI_API_KEY\s*\?\?\s*'not-needed'/);
  });
});

describe('embedding 路由由环境变量驱动', () => {
  it('EMBEDDING_MODEL 控制 embed 候选，且 provider 是 openai-embed', () => {
    const routes = read('packages/llm/src/routes.ts');
    const idx = routes.indexOf('function buildDefaultRoutes');
    const block = routes.slice(idx, idx + 1400);

    expect(block).toMatch(/EMBEDDING_MODEL/);
    expect(block).toMatch(/provider: 'openai-embed'/);
  });

  it('env schema 允许 embedding 三项留空（optional）', () => {
    const env = read('packages/config/src/env.ts');
    expect(env).toMatch(/EMBEDDING_MODEL:.*optional/);
    expect(env).toMatch(/EMBEDDING_BASE_URL:.*optionalUrl/);
    expect(env).toMatch(/EMBEDDING_API_KEY:.*optional/);
  });
});
