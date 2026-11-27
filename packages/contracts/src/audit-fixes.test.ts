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
    const matches = http.match(/if \(retryable && attempt <= maxRetries\)/g) ?? [];
    expect(matches.length, '网络错误与超时两处都应检查 retryable').toBeGreaterThanOrEqual(2);
  });
});
