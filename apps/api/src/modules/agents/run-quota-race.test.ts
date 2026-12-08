import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import errorHandlerPlugin from '../../plugins/error-handler.js';
import { agentRoutes } from './routes.js';

vi.mock('../../lib/logger.js', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

/**
 * 回归测试（docs/10 §6 #1）：POST /v1/runs 的 runsPerMonth 并发超卖防护。
 *
 * 1. 验证在真实 PostgreSQL 引擎（PGlite）里 `lockTenantRunQuota` 的 SQL 语法可执行且不返回 void；
 * 2. 验证并发 25 个请求竞争 5 个名额时，事务内咨询锁串行化创建流程：
 *    恰好接受 5 个（202），其余 20 个返回 402 QUOTA_EXCEEDED（dimension=runsPerMonth），
 *    且被拒请求的 Redis token 预扣全部释放。
 */

const state = vi.hoisted(() => ({
  runsLimit: 5,
  runs: [] as Array<{ id: string; idempotencyKey?: string }>,
  lockTail: Promise.resolve(),
  lockCalls: 0,
  holdReleases: 0,
  queueAdds: 0,
}));

vi.mock('@orbit/db', () => ({
  withTenant: async (_tenantId: string, fn: (tx: unknown) => Promise<unknown>) => {
    const lockHolder: { release?: () => void } = {};
    const tx = {
      agent: {
        findFirst: async () => ({
          id: 'agent_1',
          projectId: 'proj_1',
          activeVersionId: 'ver_1',
          status: 'ACTIVE',
        }),
      },
      agentVersion: {
        findFirst: async () => ({ id: 'ver_1' }),
      },
      subscription: {
        findUnique: async () => ({
          planTier: 'FREE',
          status: 'ACTIVE',
          overrides: { runsPerMonth: state.runsLimit, llmTokensPerMonth: -1 },
        }),
      },
      plan: {
        findUnique: async () => ({
          limits: {
            llmTokensPerMonth: 200_000,
            runsPerMonth: 500,
            projects: 1,
            kbBytes: 52_428_800,
          },
        }),
      },
      tenant: {
        findUnique: async () => ({ planTier: 'FREE' }),
      },
      run: {
        findFirst: async ({ where }: { where: { idempotencyKey?: string } }) => {
          if (!where.idempotencyKey) return null;
          const found = state.runs.find((r) => r.idempotencyKey === where.idempotencyKey);
          return found ? { id: found.id, status: 'QUEUED' } : null;
        },
        count: async () => {
          // 刻意让出微任务：如果没有租户锁，25 个并发请求会同时看到 count=0 而全部超卖
          await Promise.resolve();
          return state.runs.length;
        },
        create: async ({ data }: { data: { idempotencyKey?: string } }) => {
          await Promise.resolve();
          const id = `run_${state.runs.length + 1}`;
          state.runs.push({ id, idempotencyKey: data.idempotencyKey });
          return { id };
        },
      },
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('pg_advisory_xact_lock')) {
          state.lockCalls += 1;
          // 模拟 PostgreSQL pg_advisory_xact_lock：同事务内可重入，跨事务互斥直到事务结束
          if (!lockHolder.release) {
            const prev = state.lockTail;
            let nextRelease = () => {};
            state.lockTail = new Promise<void>((resolve) => {
              nextRelease = resolve;
            });
            await prev;
            lockHolder.release = nextRelease;
          }
          return [{ '?column?': 1 }];
        }
        return [];
      },
    };

    try {
      return await fn(tx);
    } finally {
      lockHolder.release?.();
    }
  },
}));

vi.mock('../../lib/queue.js', () => ({
  getQueue: () => ({
    add: async () => {
      state.queueAdds += 1;
    },
  }),
}));

vi.mock('../../lib/quota-hold.js', () => ({
  holdQuota: async () => ({
    tokens: 2000,
    key: 'orbit:quota:hold:t1:202612',
    release: async () => {
      state.holdReleases += 1;
    },
  }),
}));

vi.mock('../../middleware/auth.js', () => ({
  authenticate: async (request: { user?: { id: string } }) => {
    request.user = { id: 'u1' };
  },
  requireScope: () => async () => undefined,
  resolveApiKeyProject: () => undefined,
  skipIfApiKey: () => async () => undefined,
}));

vi.mock('../../middleware/tenant.js', () => ({
  requireTenantId: () => 't1',
  requireTenantWrite: async () => undefined,
  resolveTenant: async () => undefined,
}));

describe('POST /v1/runs：runsPerMonth 并发防超卖（docs/10 §6 #1）', () => {
  let pg: PGlite;

  beforeAll(async () => {
    pg = new PGlite();
  });

  afterAll(async () => {
    await pg.close();
  });

  beforeEach(() => {
    state.runsLimit = 5;
    state.runs = [];
    state.lockTail = Promise.resolve();
    state.lockCalls = 0;
    state.holdReleases = 0;
    state.queueAdds = 0;
  });

  it('咨询锁 SQL 在真实 PostgreSQL 引擎（PGlite）中可执行且返回非 void 标量', async () => {
    const res = await pg.query<{ ok: number }>(
      "SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext('orbit:run_quota'), hashtext($1))) AS _run_quota_lock",
      ['tenant_1'],
    );
    expect(res.rows).toEqual([{ ok: 1 }]);
  });

  it('名额 5、并发 25 → 恰好接受 5 个，其余 20 个返回 402 并释放预扣', async () => {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(errorHandlerPlugin);
    await app.register(agentRoutes);

    try {
      const responses = await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          app.inject({
            method: 'POST',
            url: '/runs',
            payload: { agentId: 'agent_1', input: { q: `burst-${i}` } },
          }),
        ),
      );

      const accepted = responses.filter((r) => r.statusCode === 202);
      const rejected = responses.filter((r) => r.statusCode === 402);

      expect(accepted).toHaveLength(5);
      expect(rejected).toHaveLength(20);
      expect(state.runs).toHaveLength(5);
      expect(state.queueAdds).toBe(5);
      expect(state.holdReleases).toBe(20);
      expect(state.lockCalls).toBeGreaterThanOrEqual(25);

      const sample402 = rejected[0]?.json() as {
        error: { code: string; details?: { dimension?: string; used?: number; limit?: number } };
      };
      expect(sample402.error.code).toBe('QUOTA_EXCEEDED');
      expect(sample402.error.details?.dimension).toBe('runsPerMonth');
      expect(sample402.error.details?.used).toBe(5);
      expect(sample402.error.details?.limit).toBe(5);
    } finally {
      await app.close();
    }
  });

  it('并发相同 idempotencyKey 只创建一个 run，其余去重返回 200', async () => {
    state.runsLimit = 1;
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(errorHandlerPlugin);
    await app.register(agentRoutes);

    try {
      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          app.inject({
            method: 'POST',
            url: '/runs',
            payload: { agentId: 'agent_1', input: { q: 'same' }, idempotencyKey: 'idem_key_1' },
          }),
        ),
      );

      const created = responses.filter((r) => r.statusCode === 202);
      const deduped = responses.filter((r) => r.statusCode === 200);
      expect(created).toHaveLength(1);
      expect(deduped).toHaveLength(4);
      expect(state.runs).toHaveLength(1);
      expect(state.holdReleases).toBe(4);
    } finally {
      await app.close();
    }
  });
});
