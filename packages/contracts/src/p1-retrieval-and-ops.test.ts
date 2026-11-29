import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * P1-7 / P1-8 / P1-14 的防回归测试。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

describe('P1-7: 检索路必须用 SAVEPOINT 隔离', () => {
  const retriever = read('packages/rag/src/db-retriever.ts');

  it('三条路都包在 runIsolated 里', () => {
    /**
     * JavaScript 的 try/catch 救不了 PG 事务：
     * 一条 SQL 报错后事务立即进入 25P02，**后续所有语句被拒** ——
     * 包括本应降级生效的关键词路与 trigram 路。
     *
     * 实测场景：向量维度不匹配 → 向量路报错 → 事务中毒
     * → 关键词路与 trigram 路全部失败 → 检索返回空。
     */
    expect(retriever).toMatch(/runIsolated\('vector'/);
    expect(retriever).toMatch(/runIsolated\('keyword'/);
    expect(retriever).toMatch(/runIsolated\('trigram'/);
  });

  it('确实发出 SAVEPOINT / ROLLBACK TO SAVEPOINT', () => {
    expect(retriever).toMatch(/SAVEPOINT \$\{savepoint\}/);
    expect(retriever).toMatch(/ROLLBACK TO SAVEPOINT \$\{savepoint\}/);
    expect(retriever).toMatch(/RELEASE SAVEPOINT/);
  });

  it('embedQuery 优先用预计算向量', () => {
    /**
     * 外部 HTTP 调用（最长 60s）若在事务里执行：
     * 一直占着连接，且会撞上 15s 事务超时。
     */
    expect(retriever).toMatch(/options\.queryVector \?\? \(await this\.options\.embedQuery/);
  });
});

describe('P1-7: 调用方在事务外算向量', () => {
  it('chat/service 先算 queryVector 再进事务', () => {
    const chat = read('apps/api/src/modules/chat/service.ts');
    expect(chat).toMatch(/let queryVector: number\[\] \| undefined/);
    // queryVector 必须在 getTenantRunner 之前计算
    const vIdx = chat.indexOf('let queryVector');
    const tIdx = chat.indexOf('getTenantRunner()(params.tenantId', vIdx);
    expect(vIdx).toBeGreaterThan(0);
    expect(tIdx, 'getTenantRunner 应在 queryVector 计算之后').toBeGreaterThan(vIdx);
  });

  it('agent-run 同样在事务外算', () => {
    const worker = read('apps/worker/src/processors/agent-run.ts');
    const vIdx = worker.indexOf('let queryVector');
    const tIdx = worker.indexOf('withTenant(context.tenantId', vIdx);
    expect(vIdx).toBeGreaterThan(0);
    expect(tIdx).toBeGreaterThan(vIdx);
  });
});

describe('P1-8: 队列重试策略不能一刀切', () => {
  const queue = read('apps/api/src/lib/queue.ts');

  it('agent-run 不重试（无步骤检查点会重复计费）', () => {
    /**
     * `attempts: 3` 对 agent-run 有害：重试从图开头重新执行，
     * 已完成的 LLM/HTTP 调用再扣一次费，且 persistStep 每次用新的随机 id
     * 生成 idempotencyKey，去重完全失效。
     */
    expect(queue).toMatch(/RETRY_POLICY/);
    const idx = queue.indexOf("'agent-run'");
    const block = queue.slice(idx, idx + 120);
    expect(block).toMatch(/attempts:\s*1/);
  });

  it('其他队列有独立配置（不是写死 3）', () => {
    expect(queue).toMatch(/'document-ingest':\s*\{\s*attempts:\s*3/);
    expect(queue).toMatch(/'webhook-deliver':\s*\{\s*attempts:\s*5/);
  });
});

describe('P1-8: webhook 入队失败不能回滚 READY 文档', () => {
  const ingest = read('apps/worker/src/processors/document-ingest.ts');

  it('入队在 try 之外，且失败不抛出', () => {
    /**
     * 早期入队在同一个 try 里：Redis 抖动 → 抛错 → 外层 catch
     * 把**已 READY 的文档改成 FAILED**，并让 BullMQ 重试整篇文档
     *（重新付一次 embedding 费用）。
     *
     * 第十三轮起入队统一走 `pending.enqueueAll()`：它内部隔离单条失败、
     * 返回 `{ enqueued, failed }` 而不是抛错 —— 正好满足"入队失败不影响文档"。
     */
    expect(ingest).toMatch(/let pending: PendingDeliveryIds = EMPTY_PENDING_DELIVERIES/);
    expect(ingest).toMatch(/pending\.enqueueAll\(/);
    // 失败项只记录，不抛
    expect(ingest).toMatch(/for \(const item of indexedEnqueue\.failed\)/);
  });

  it('pending 在 try 外声明（跨作用域传递）', () => {
    const declIdx = ingest.indexOf('let pending: PendingDeliveryIds = EMPTY_PENDING_DELIVERIES');
    const assignIdx = ingest.indexOf('pending = innerPending');
    expect(declIdx).toBeGreaterThan(0);
    expect(assignIdx).toBeGreaterThan(declIdx);
  });
});

describe('P1-14: 数据库连接变量三处语义必须一致', () => {
  const compose = read('docker-compose.prod.yml');
  const example = read('.env.production.example');
  const doc = read('docs/08-deployment.md');

  it('DATABASE_URL 是运行时账号，MIGRATION_DATABASE_URL 是迁移账号', () => {
    /**
     * 早期文档说 DATABASE_URL 是迁移账号，而 compose 把它当运行时用 ——
     * 两边**定义相反**。按文档填 .env 的人会把 owner 账号交给 api，
     * RLS 静默失效且没有任何报错。
     */
    // example：DATABASE_URL 用 orbit_app（非特权）
    expect(example).toMatch(/^MIGRATION_DATABASE_URL=postgresql:\/\/orbit_admin/m);
    expect(example).toMatch(/^DATABASE_URL=postgresql:\/\/orbit_app/m);

    // compose：api 的 DATABASE_URL 来源是运行时那条
    expect(compose).toMatch(/DATABASE_URL: \$\{DATABASE_URL:\?Set the runtime/);

    // 文档：表格里 DATABASE_URL 对应"非特权角色"
    expect(doc).toMatch(/\| `DATABASE_URL`\s+\| \*\*非特权角色\*\*/);
    expect(doc).toMatch(/\| `MIGRATION_DATABASE_URL` \| 表 owner/);
  });

  it('compose 的 migrator 用 MIGRATION_DATABASE_URL', () => {
    expect(compose).toMatch(/DATABASE_URL: \$\{MIGRATION_DATABASE_URL:\?Set the migration/);
  });
});

describe('P1-14: README 链接必须带 docs/ 前缀', () => {
  const readme = read('README.md');

  it('没有缺前缀的文档索引链接', () => {
    /**
     * 早期一致性测试自己给链接补了 `docs/` 再检查文件存在，
     * 于是 11 个坏链接全部"通过" —— GitHub 上点进去是 404。
     */
    const naked = [...readme.matchAll(/\]\((\d+[a-z]?-[a-z-]+\.md)\)/g)].map((m) => m[1]);
    expect(naked, `缺 docs/ 前缀：${naked.join(', ')}`).toHaveLength(0);
  });

  it('至少有 8 个带前缀的有效链接', () => {
    const links = [...readme.matchAll(/\]\((docs\/[a-z0-9-]+\.md)\)/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThanOrEqual(8);
  });
});
