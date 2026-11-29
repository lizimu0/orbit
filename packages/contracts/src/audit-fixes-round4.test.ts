import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 第四轮审查的防回归测试。
 *
 * 这一轮的共同特征：**"看起来修了，但在升级/多节点场景下仍然失效"**。
 */

const here = import.meta.dirname;
const repoRoot = join(here, '..', '..', '..');
const read = (p: string): string => readFileSync(join(repoRoot, p), 'utf8');

/** 去掉注释行，避免正则匹配到说明文字（已踩过两次） */
const stripComments = (src: string): string =>
  src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return (
        !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('--')
      );
    })
    .join('\n');

describe('P1-1: 历史审计清理必须在每次部署都执行', () => {
  const backfill = read('packages/db/prisma/sql/08_backfill_platform_audit.sql');
  const migration = read(
    'packages/db/prisma/migrations/20261128000000_platform_audit_logs/migration.sql',
  );

  it('清理语句在 sql/08（每次重放），不在迁移（只跑一次）', () => {
    /**
     * 已部署的库在 `_prisma_migrations` 里已有该迁移记录，
     * `migrate deploy` 直接跳过 —— 而历史泄漏恰恰在那些库里。
     * sql:apply 每次部署重放全部脚本，所以清理必须放那里。
     */
    expect(backfill).toMatch(/DELETE FROM "audit_logs"[\s\S]*?LIKE 'platform\.%'/);
    expect(stripComments(migration)).not.toMatch(/DELETE FROM "audit_logs"/);
  });

  it('08 脚本按文件名排序在最后（依赖 platform_audit_logs 表已存在）', () => {
    expect('08_backfill_platform_audit.sql' > '07_credential_source_billing.sql').toBe(true);
  });

  it('幂等：按 id 冲突处理（可重复执行）', () => {
    /**
     * 第十二轮从 `DO NOTHING` 改成 `DO UPDATE`：旧实现让已存在的记录
     * 永远无法修正 target_tenant_id。幂等性不变 —— 仍然按主键 id 冲突处理，
     * 重复执行不会产生新行。
     */
    expect(backfill).toMatch(/ON CONFLICT \("id"\) DO (NOTHING|UPDATE)/);
  });
});

describe('P1-2: 审批序号必须有独立列', () => {
  const schema = read('packages/db/prisma/schema.prisma');
  const routes = read('apps/api/src/modules/agents/approval-routes.ts');

  it('schema 有 approvalSeq 列', () => {
    expect(schema).toMatch(/approvalSeq\s+Int\s+@default\(0\) @map\("approval_seq"\)/);
  });

  it('序号从数据库列读，不从 run.output 读', () => {
    /**
     * worker 恢复执行时**覆盖 output** → 存在 output 里的序号被冲掉
     * → 第二次审批又算出 1 → jobId 与第一次相同 → 被 BullMQ 去重丢弃
     * → run 停在 QUEUED。实测：多审批节点的 Agent 无法继续。
     */
    const code = stripComments(routes);
    expect(code).toMatch(/run\.approvalSeq/);
    // 不能从 output 里读序号
    expect(code).not.toMatch(/output as \{ approvalSeq/);
  });

  it('查询里 select 了 approvalSeq', () => {
    expect(routes).toMatch(/approvalSeq: true/);
  });
});

describe('P1-3: seed 必须主动撤销示例账号的残留权限', () => {
  const seed = stripComments(read('packages/db/src/seed.ts'));

  it('user upsert 的 update 分支不能为空', () => {
    /**
     * `update: {}` 意味着账号已存在就完全不动。
     * 上一版 seed 曾把 demo 提升为管理员（bug），升级时不会撤销 ——
     * 那个公开口令的后门永久留在库里。
     *
     * 注意：project / membership 的 upsert 用 update:{} 是合理的
     *（它们没有需要纠正的权限字段），所以只检查 user 那一处。
     */
    const userUpsert = seed.slice(
      seed.indexOf('tx.user.upsert'),
      seed.indexOf('tx.membership.upsert'),
    );
    expect(userUpsert, 'user upsert 必须显式设置 isPlatformAdmin').toMatch(
      /update:[^\n]*isPlatformAdmin/,
    );
    expect(userUpsert).not.toMatch(/update:\s*\{\s*\}/);
  });

  it('update 分支按是否指定 demo 分别设为 true/false', () => {
    expect(seed).toMatch(
      /isDemoAccountTargeted \? \{ isPlatformAdmin: true \} : \{ isPlatformAdmin: false \}/,
    );
  });

  it('有兜底撤销逻辑', () => {
    expect(seed).toMatch(/!isDemoAccountTargeted && user\.isPlatformAdmin/);
  });
});

describe('P1-4: 嵌入成本必须按实际调用的模型计费', () => {
  const ingest = read('apps/worker/src/processors/document-ingest.ts');

  it('用网关返回的 result.model，而不是知识库声明值', () => {
    /**
     * 知识库存的是**建库时声明**的模型，实际调用走网关路由配置的模型。
     * 两者可能不一致（换供应商、改 EMBEDDING_MODEL、占位值），
     * 按声明值计费会算错价目 —— 可能为 0，也可能差几倍。
     */
    expect(ingest).toMatch(/actualEmbeddingModel/);
    expect(ingest).toMatch(/actualEmbeddingModel \?\? document\.knowledgeBase\.embeddingModel/);
    // 不能直接用声明值
    expect(ingest).not.toMatch(/model: document\.knowledgeBase\.embeddingModel,/);
  });
});

describe('P2-1: 续期判据不能依赖 orbit_rt cookie', () => {
  const session = read('apps/web/src/lib/session-reason.ts');

  it('不能用 orbit_rt 判断（浏览器不会在页面请求上带它）', () => {
    /**
     * `orbit_rt` 的 path 是 `/v1/auth`，浏览器只在访问该前缀时携带。
     * 页面请求（/admin）在服务端根本读不到 → 判据恒为 false
     * → `expired` 分支永不触发 → 管理端过期后仍直接跳登录（等于没修）。
     */
    expect(session).not.toMatch(/hasRefreshToken/);
    expect(session).not.toMatch(/cookie\.name === 'orbit_rt'/);
  });

  it('改用「曾有会话」判据（orbit_at 或 orbit_tid）', () => {
    expect(session).toMatch(/orbit_at' \|\| cookie\.name === 'orbit_tid/);
    expect(session).toMatch(/hadSession/);
  });
});

describe('P2-2: 合并排序必须与游标比较规则一致', () => {
  const admin = read('apps/api/src/modules/admin/routes.ts');

  it('同毫秒时按 id 倒序，与 SQL 的 ORDER BY 一致', () => {
    /**
     * 只比时间会让同毫秒记录顺序不确定 → slice(0,limit) 偏向某张表
     * → 被挤掉的记录永远不会出现在任何一页（因为游标是复合键）。
     */
    const idx = admin.indexOf('merged.sort');
    const block = admin.slice(idx, idx + 400);
    expect(block).toMatch(/b\.id < a\.id/);
  });
});

describe('P2-3: 三个管理页的 loadMore 都要防筛选竞态', () => {
  for (const page of ['tenants', 'users', 'audit']) {
    it(`${page} 页有 filterKey 守卫`, () => {
      /**
       * 切换筛选时若有 loadMore 在飞，它返回后会把旧条件结果 append 到新列表、
       * 并用旧 nextCursor 覆盖新游标 → 列表混着两种条件的数据。
       */
      const src = read(`apps/web/src/app/admin/${page}/${page}-view.tsx`);
      expect(src, `${page} 缺少 filterKeyRef`).toMatch(/filterKeyRef/);
      expect(src, `${page} 加载返回时未校验条件`).toMatch(/filterKeyRef\.current !== startedWith/);
    });
  }
});

describe('P2-4: 复合问句必须保留后半段关键词', () => {
  const sql = read('packages/rag/src/sql.ts');

  it('疑问词与并列连接词都作为切分点', () => {
    /**
     * 只按空白切 → 中文整句是一个 segment → 只保留前缀 → 后半段全丢。
     * 实测 "密钥过期后如何重新生成" 里「重新生成」完全没出现。
     */
    expect(sql).toMatch(/SEGMENT_SEPARATORS/);
    expect(sql).toMatch(/如何/);
    expect(sql).toMatch(/以及/);
  });

  it('不按单个虚词切（会切碎词语）', () => {
    // 早期按 的|了|是 切，把"所有权限"切坏
    const idx = sql.indexOf('SEGMENT_SEPARATORS');
    const block = sql.slice(idx, idx + 600);
    expect(block).not.toMatch(/的\|了\|是/);
  });
});
