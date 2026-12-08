import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BYPASS_ALLOWLIST } from './invariants/bypass-allowlist.js';
import {
  ALL_INVARIANTS,
  createRepoReader,
  formatViolations,
  runInvariants,
  stripComments,
} from './invariants/index.js';

/**
 * 跨文件不变量检查。
 *
 * 分两部分：
 *   A. 当前代码库满足全部不变量（回归）
 *   B. **负向测试** —— 每条规则都必须能抓到植入的违规样本
 *
 * B 是这套机制有没有价值的关键：如果一条规则永远返回"无违规"，
 * 它看着是绿的，实际什么都没检查。所以每条都要用一个故意写错的
 * 代码片段证明它真的会报。
 */

const repoRoot = join(import.meta.dirname, '..', '..', '..');

describe('A. 当前代码库满足全部不变量', () => {
  it('没有违规', () => {
    const repo = createRepoReader(repoRoot);
    const { violations, checkedFiles } = runInvariants(ALL_INVARIANTS, repo);

    expect(checkedFiles, '至少扫描了多个文件').toBeGreaterThan(5);
    expect(
      violations.length,
      `发现 ${violations.length} 处违规：${formatViolations(violations)}`,
    ).toBe(0);
  });

  it('不变量数量与文件清单都不是空的（防止规则被误删成空跑）', () => {
    expect(ALL_INVARIANTS.length).toBeGreaterThanOrEqual(10);
    for (const inv of ALL_INVARIANTS) {
      expect(inv.files.length, `${inv.name} 的文件清单为空`).toBeGreaterThan(0);
      expect(inv.check, `${inv.name} 缺少 check 实现`).toBeTypeOf('function');
    }
  });
});

describe('B. 注释剥离：不能把注释里的示例当违规', () => {
  it('剥掉 // 行注释，保留字符串里的 //', () => {
    const src = ['const a = "https://x.com"; // 注释', 'const b = 1;'].join('\n');
    const out = stripComments(src, 'ts');
    expect(out).toContain('https://x.com'); // 字符串里的不能删
    expect(out).not.toContain('注释');
    expect(out.split('\n').length).toBe(src.split('\n').length); // 行号不变
  });

  it('剥掉块注释（含多行）', () => {
    const src = ['/**', ' * 早期是裸的 prisma.x.create(...)', ' */', 'const y = 2;'].join('\n');
    const out = stripComments(src, 'ts');
    expect(out).not.toContain('prisma.x.create');
    expect(out).toContain('const y = 2;');
    expect(out.split('\n').length).toBe(src.split('\n').length);
  });

  it('剥掉 SQL 的 -- 与 /* */，保留单引号内容', () => {
    const src = [
      "-- UPDATE invoices SET status = 'VOID'",
      "SELECT 'a--b' AS x;",
      '/* block */ SELECT 1;',
    ].join('\n');
    const out = stripComments(src, 'sql');
    expect(out).not.toContain('SET status');
    expect(out).toContain("'a--b'");
    expect(out).not.toContain('block');
  });
});

// ---------------------------------------------------------------------------
// 负向测试
// ---------------------------------------------------------------------------

/** 用一段故意违规的源码跑指定不变量，返回违规数 */
function violationsOf(
  invariantName: string,
  file: string,
  brokenSource: string,
): ReturnType<typeof runInvariants>['violations'] {
  const inv = ALL_INVARIANTS.find((i) => i.name === invariantName);
  expect(inv, `找不到不变量：${invariantName}`).toBeDefined();
  if (!inv) return [];

  return runInvariants([{ ...inv, files: [file] }], { read: () => brokenSource }).violations;
}

describe('B2. 每条不变量都能抓到植入的违规', () => {
  it('retrieve 缺少 skipVectorOnMissingQueryVector → 报', () => {
    const broken = `
      const chunks = await params.retriever.retrieve({
        tenantId: params.tenantId,
        knowledgeBaseIds: params.knowledgeBaseIds,
        query: params.query,
        topK: 10,
      });
    `;
    const v = violationsOf(
      'retrieve() 必须显式传 skipVectorOnMissingQueryVector',
      'apps/api/src/modules/chat/service.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('retrieve 带了 skip 开关 → 不报', () => {
    const ok = `
      const chunks = await params.retriever.retrieve({
        tenantId: params.tenantId,
        skipVectorOnMissingQueryVector: true,
      });
    `;
    const v = violationsOf(
      'retrieve() 必须显式传 skipVectorOnMissingQueryVector',
      'apps/api/src/modules/chat/service.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('embeddingUsage 缺 priced → 报', () => {
    const broken = `
      embeddingUsage = {
        inputTokens: embedded.inputTokens,
        costUsd: embedded.costUsd,
        model: embedded.model,
      };
    `;
    const v = violationsOf(
      'embeddingUsage 必须带 priced 标记',
      'apps/api/src/modules/chat/service.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('embeddingUsage 带了 priced → 不报', () => {
    const ok = `
      embeddingUsage = {
        inputTokens: embedded.inputTokens,
        costUsd: embedded.costUsd,
        model: embedded.model,
        priced: embedded.priced,
      };
    `;
    const v = violationsOf(
      'embeddingUsage 必须带 priced 标记',
      'apps/api/src/modules/chat/service.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('platform_audit_logs 裸写（不在 withBypass）→ 报', () => {
    const broken = `
      async function audit() {
        await prisma.platformAuditLog.create({ data: { action: 'x' } });
      }
    `;
    const v = violationsOf(
      'platform_audit_logs 写入必须在 withBypass 内',
      'apps/api/src/modules/auth/routes.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('在 withBypass 内写 → 不报', () => {
    const ok = `
      await withBypass(async (tx) =>
        tx.platformAuditLog.create({ data: { action: 'x' } }),
      );
    `;
    const v = violationsOf(
      'platform_audit_logs 写入必须在 withBypass 内',
      'apps/api/src/modules/auth/routes.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('有广播但从不 enqueueAll → 报', () => {
    const broken = `
      const broadcast = await broadcastEvent(tx, tenantId, {
        event: 'run.succeeded',
        data: { runId },
      });
      return broadcast.pending;
    `;
    const v = violationsOf(
      'broadcastEvent() 的 pending 必须被 enqueueAll 消费',
      'apps/api/src/modules/agents/approval-routes.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('**void pending 这种假消费也要报**（类型层挡不住它）', () => {
    /**
     * 这是实测出来的真实漏洞：
     * `void pending;` 让编译器认为变量"已使用"，
     * 若同时删掉不再需要的导入，`tsc` 完全通过 —— 而投递永远不发生。
     *
     * brand 类型只能保证"读不到 id"，保证不了"一定会消费"。
     * 这条规则补的正是那个缺口。
     */
    const broken = `
      const broadcast = await broadcastEvent(tx, tenantId, { event: 'x', data: {} });
      void broadcast.pending;
    `;
    const v = violationsOf(
      'broadcastEvent() 的 pending 必须被 enqueueAll 消费',
      'apps/worker/src/processors/agent-run.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('调用了 enqueueAll → 不报', () => {
    const ok = `
      const broadcast = await broadcastEvent(tx, tenantId, { event: 'x', data: {} });
      await broadcast.pending.enqueueAll((id) => queue.add('deliver', { id }));
    `;
    const v = violationsOf(
      'broadcastEvent() 的 pending 必须被 enqueueAll 消费',
      'apps/api/src/modules/agents/approval-routes.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('文件内多处广播、合并成一次入队 → 不报（按文件判，不按调用点）', () => {
    const ok = `
      const a = await broadcastEvent(tx, tenantId, { event: 'x', data: {} });
      const b = await broadcastEvent(tx, tenantId, { event: 'y', data: {} });
      const pending = combine(a.pending, b.pending);
      await pending.enqueueAll((id) => queue.add('deliver', { id }));
    `;
    const v = violationsOf(
      'broadcastEvent() 的 pending 必须被 enqueueAll 消费',
      'apps/api/src/modules/agents/approval-routes.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('账单作废无收款保护 → 报', () => {
    const broken = `
      UPDATE invoices i
      SET status = 'VOID'
      FROM dupes d
      WHERE i.id = d.id AND d.rn > 1;
    `;
    const v = violationsOf(
      '账单作废必须排除已收款',
      'packages/db/prisma/sql/09_invoice_partial_unique.sql',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('账单作废带收款保护 → 不报', () => {
    const ok = `
      UPDATE invoices i
      SET status = 'VOID'
      FROM dupes d
      WHERE i.id = d.id
        AND i.status <> 'PAID'
        AND i.paid_at IS NULL
        AND i.provider_ref IS NULL;
    `;
    const v = violationsOf(
      '账单作废必须排除已收款',
      'packages/db/prisma/sql/09_invoice_partial_unique.sql',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('审批响应缺 approvalSeq → 报', () => {
    const broken = `
      const approvalResponseSchema = z.object({
        runId: z.string(),
        status: z.enum(['QUEUED']),
        deduplicated: z.boolean(),
      });
      // 某个 return
      return { runId, status: mapped, deduplicated: true };
    `;
    const v = violationsOf(
      '审批响应必须回传 approvalSeq',
      'apps/api/src/modules/agents/approval-routes.ts',
      broken,
    );
    expect(v.length).toBeGreaterThan(0);
  });

  it('缺少序号校验 → 报', () => {
    const broken = `
      if (!run) throw new NotFoundError('运行不存在');
      // 直接放行，没有比较 approvalSeq
    `;
    const v = violationsOf(
      '审批接口必须校验 expectedApprovalSeq',
      'apps/api/src/modules/agents/approval-routes.ts',
      broken,
    );
    // 缺 compare + 缺 reject → 两条
    expect(v.length).toBe(2);
  });

  it('failRun 只打日志无重试 → 报', () => {
    const broken = `
      async function failRun(tenantId, runId, code, message) {
        await withTenant(tenantId, async (tx) => {
          await tx.run.update({ where: { id: runId }, data: { status: 'FAILED' } });
        }).catch((error) => {
          logger.error({ err: error, runId }, '标记失败状态时出错');
        });
      }
    `;
    const v = violationsOf(
      'run 终态写入必须有重试，不能只打日志',
      'apps/worker/src/processors/agent-run.ts',
      broken,
    );
    // 缺重试循环 + 缺抛出
    expect(v.length).toBeGreaterThanOrEqual(2);
  });

  it('failRun 有重试且抛出 → 不报', () => {
    const ok = `
      async function failRun(tenantId, runId, code, message) {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          try {
            await withTenant(tenantId, async (tx) => {
              await tx.run.update({ where: { id: runId }, data: { status: 'FAILED' } });
            });
            return;
          } catch (error) {
            lastError = error;
          }
        }
        throw new RunPersistError(runId, code, lastError);
      }
    `;
    const v = violationsOf(
      'run 终态写入必须有重试，不能只打日志',
      'apps/worker/src/processors/agent-run.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('轮换不在事务里 → 报', () => {
    const broken = `
      const claimed = await prisma.session.updateMany({ where: { id }, data: {} });
      const tokens = await createSessionAndTokens(userId, tenant, meta, familyId);
    `;
    const v = violationsOf(
      'refresh 轮换的撤销与换发必须在同一事务',
      'apps/api/src/modules/auth/service.ts',
      broken,
    );
    expect(v.length).toBeGreaterThan(0);
  });

  it('抢占失败分支撤销整族 → 报', () => {
    const broken = `
      if (claimed.count !== 1) {
        await revokeFamily(session.familyId);
        throw new UnauthorizedError('x', { reason: 'refresh_race' });
      }
    `;
    const v = violationsOf(
      '抢占失败分支不得撤销整族',
      'apps/api/src/modules/auth/service.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('抢占失败不撤销 → 不报', () => {
    const ok = `
      if (claimed.count !== 1) return null;
    `;
    const v = violationsOf('抢占失败分支不得撤销整族', 'apps/api/src/modules/auth/service.ts', ok);
    expect(v.length).toBe(0);
  });

  it('gateway.embed 不返回 priced → 报', () => {
    const broken = `
      async embed(alias, input, options) {
        const pricing = await this.pricingFor(provider, model);
        const costUsd = computeEmbeddingCost(tokens, pricing);
        return { ...result, costUsd };
      }
    `;
    const v = violationsOf(
      'gateway.embed() 必须返回 priced',
      'packages/llm/src/gateway.ts',
      broken,
    );
    expect(v.length).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // 运行时配置：两条都是 2026-11-29 首次 `pnpm dev` 全链路验证时实测到的
  // -------------------------------------------------------------------------

  it('存储目录用 process.cwd() 拼 .data → 报', () => {
    /**
     * api 与 worker 各写一份一字不差的表达式，读代码时怎么都觉得是同一个目录。
     * 实际 pnpm dev 下 cwd 是 apps/api 与 apps/worker —— 上传成功、入库必失败。
     */
    const broken = `
      function storageBaseDir(): string {
        return process.env.STORAGE_DIR ?? join(process.cwd(), '.data', 'storage');
      }
    `;
    const v = violationsOf(
      '对象存储目录不能用 process.cwd() 解析',
      'apps/api/src/lib/storage.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('存储目录用 resolveStorageDir → 不报', () => {
    const ok = `
      function storageBaseDir(): string {
        return resolveStorageDir(import.meta.url);
      }
    `;
    const v = violationsOf(
      '对象存储目录不能用 process.cwd() 解析',
      'apps/api/src/lib/storage.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('process.cwd() 与存储无关（例如只是日志）→ 不报', () => {
    const ok = `
      logger.info({ cwd: process.cwd() }, '启动');
    `;
    const v = violationsOf(
      '对象存储目录不能用 process.cwd() 解析',
      'apps/api/src/lib/storage.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('存储目录自己拼、没走 resolveStorageDir → 报', () => {
    const broken = `
      const baseDir = join(__dirname, '..', '..', '..', '.data', 'storage');
    `;
    const v = violationsOf(
      'api 与 worker 必须共用 resolveStorageDir',
      'apps/worker/src/processors/document-ingest.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('**把 import.meta.url 传给 resolveStorageDir** → 也报（第一版错误）', () => {
    /**
     * 实测：`apps/api/src/lib` 上溯 3 层是 `apps/`，`apps/worker/src/processors`
     * 上溯 3 层也是 `apps/` —— 碰巧对齐，所以链路能跑通，
     * 但目录位置错了，且换个目录深度就会再次错位。
     */
    const broken = `
      function storageBaseDir(): string {
        return resolveStorageDir(import.meta.url);
      }
    `;
    const v = violationsOf(
      'api 与 worker 必须共用 resolveStorageDir',
      'apps/api/src/lib/storage.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('通过 storageOptionsFromEnv()（内部用 resolveStorageDir）→ 不报', () => {
    const ok = `
      storage ??= createStorage(storageOptionsFromEnv());
    `;
    const v = violationsOf(
      'api 与 worker 必须共用 resolveStorageDir',
      'apps/worker/src/processors/document-ingest.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('零参数调用 resolveStorageDir → 不报', () => {
    const ok = `
      function storageBaseDir(): string {
        return resolveStorageDir();
      }
    `;
    const v = violationsOf(
      'api 与 worker 必须共用 resolveStorageDir',
      'apps/api/src/lib/storage.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('lazyConnect 但没有 connect() → 报', () => {
    /**
     * 实测：进程起来后第一次 /readyz 必然 503，第二次才 200。
     * 原因是 lazyConnect + enableOfflineQueue:false 时，连接就绪前的命令立即抛错。
     */
    const broken = `
      client = new Redis(env.REDIS_URL, {
        lazyConnect: true,
        enableOfflineQueue: false,
      });
      return client;
    `;
    const v = violationsOf(
      'lazyConnect + 关离线队列必须显式 connect',
      'apps/api/src/lib/redis.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('lazyConnect 且构造后立刻 connect() → 不报', () => {
    const ok = `
      client = new Redis(env.REDIS_URL, {
        lazyConnect: true,
        enableOfflineQueue: false,
      });
      client.connect().catch(() => undefined);
      if (client.status !== 'ready') throw new Error('not ready');
      return client;
    `;
    const v = violationsOf(
      'lazyConnect + 关离线队列必须显式 connect',
      'apps/api/src/lib/redis.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('**只 connect() 但不等 ready** → 也要报（第一版修复不够）', () => {
    /**
     * 这是实测第二步才发现的：加了 connect() 之后
     * 「释放配额预扣」依旧失败，因为 connect() 只"发起"建连，
     * 而 enableOfflineQueue:false 要求 status=ready 才放行命令。
     */
    const broken = `
      client = new Redis(env.REDIS_URL, {
        lazyConnect: true,
        enableOfflineQueue: false,
      });
      client.connect().catch(() => undefined);
      await client.eval(lua, 1, key, value);
    `;
    const v = violationsOf(
      'lazyConnect + 关离线队列必须显式 connect',
      'apps/worker/src/quota-hold.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('connect() 写在构造之前（此时客户端还不存在）→ 报', () => {
    const broken = `
      const early = pool.connect().catch(() => undefined);
      client = new Redis(url, { lazyConnect: true, enableOfflineQueue: false });
    `;
    const v = violationsOf(
      'lazyConnect + 关离线队列必须显式 connect',
      'apps/api/src/lib/redis.ts',
      broken,
    );
    expect(v.length).toBeGreaterThan(0);
  });

  it('没有 lazyConnect 的文件不参与这条规则 → 不报', () => {
    const ok = `
      const client = new Redis(url);
      await client.ping();
    `;
    const v = violationsOf(
      'lazyConnect + 关离线队列必须显式 connect',
      'apps/api/src/lib/redis.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('未登记文件里的 withBypass( → 报', () => {
    const broken = `
      export async function leak() {
        return withBypass(async (tx) => tx.project.findMany());
      }
    `;
    const v = violationsOf(
      'withBypass 只能出现在登记过的文件里',
      'apps/api/src/modules/evil/routes.ts',
      broken,
    );
    expect(v.length).toBe(1);
    expect(v[0]?.reason).toContain('BYPASS_ALLOWLIST');
  });

  it('登记文件里的 withBypass( → 不报', () => {
    const ok = `
      export async function list() {
        return withBypass(async (tx) => tx.membership.findMany());
      }
    `;
    const v = violationsOf(
      'withBypass 只能出现在登记过的文件里',
      'apps/api/src/lib/identity.ts',
      ok,
    );
    expect(v.length).toBe(0);
  });

  it('登记文件若不再调用 → 报，避免白名单腐烂', () => {
    const stale = 'export const unused = 1;\n';
    const v = violationsOf(
      'withBypass 只能出现在登记过的文件里',
      'apps/api/src/lib/identity.ts',
      stale,
    );
    expect(v.length).toBe(1);
    expect(v[0]?.reason).toContain('没有 withBypass');
  });

  it('字符串和模板正文里的 withBypass( 不算调用', () => {
    const broken = `
      const quoted = "return withBypass(async (tx) => tx)";
      const sample = \`await withBypass(async (tx) => tx)\`;
    `;
    const v = violationsOf(
      'withBypass 只能出现在登记过的文件里',
      'apps/api/src/modules/evil/routes.ts',
      broken,
    );
    expect(v.length).toBe(0);
  });

  it('模板插值里的 withBypass( 仍然算调用', () => {
    const broken = ['const run = `', '$', '{withBypass(() => 1)}`;', '\n'].join('');
    const v = violationsOf(
      'withBypass 只能出现在登记过的文件里',
      'apps/api/src/modules/evil/routes.ts',
      broken,
    );
    expect(v.length).toBe(1);
  });

  it('函数定义 withBypass<T>( 不是调用', () => {
    const broken = 'export async function withBypass<T>(fn: T): T { return fn; }\n';
    const v = violationsOf(
      'withBypass 只能出现在登记过的文件里',
      'packages/db/src/tenant-context.ts',
      broken,
    );
    expect(v.length).toBe(0);
  });

  it('能定位带类型参数的调用及命名导入的别名', () => {
    const source = [
      "import { withBypass as run } from '@orbit/db';",
      'const a = run<number>(() => 1);',
      'const b = db.withBypass<string>(() => "ok");',
    ].join('\n');
    const result = violationsOf('withBypass 只能出现在登记过的文件里', 'test.ts', source);
    expect(result.map((v) => v.line)).toEqual([2, 3]);
  });

  it('带转义引号的 TS 字符串内保留斜杠，同行后续代码参与扫描', () => {
    const source = String.raw`const path = 'it\'s // local'; run(); // example`;
    expect(stripComments(source, 'ts').trimEnd()).toBe(
      String.raw`const path = 'it\'s // local'; run();`,
    );
  });

  it('docs/06 写明白名单里的每一个文件', () => {
    const doc = readFileSync(join(repoRoot, 'docs/06-security-and-compliance.md'), 'utf8');
    expect(doc).toContain('BYPASS_ALLOWLIST');
    expect(doc).not.toContain('只有 **2 处**');
    expect(doc).not.toContain('只有 2 处');
    for (const file of BYPASS_ALLOWLIST) {
      expect(doc, file).toContain(file);
    }
  });
});
