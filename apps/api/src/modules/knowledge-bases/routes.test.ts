import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { expect, it, vi } from 'vitest';
import { knowledgeBaseRoutes } from './routes.js';

const { count, findMany } = vi.hoisted(() => ({ count: vi.fn(), findMany: vi.fn() }));

vi.mock('@orbit/db', () => ({
  withTenant: async (_tenantId: string, run: (tx: unknown) => unknown) =>
    run({ knowledgeBase: { count, findMany }, apiKey: { updateMany: vi.fn() } }),
  withBypass: async (run: (tx: unknown) => unknown) =>
    run({
      apiKey: {
        findUnique: async () => ({
          id: 'key',
          tenantId: 'tenant',
          projectId: 'project',
          status: 'ACTIVE',
          scopes: ['knowledge-bases:read'],
          expiresAt: null,
          tenant: { status: 'ACTIVE' },
        }),
      },
    }),
}));

vi.mock('../../lib/env.js', () => ({
  env: { COOKIE_DOMAIN: 'localhost', LOG_LEVEL: 'silent' },
  isProduction: false,
  isDevelopment: false,
}));

vi.mock('../../lib/tenant-rate-limit.js', () => ({ assertTenantRateLimit: async () => undefined }));

it('知识库列表使用项目范围和稳定排序，最后一页恰好满时结束分页', async () => {
  const fixtures = ['kb-b', 'kb-a'].map((id) => ({
    id,
    name: id,
    description: null,
    embeddingModel: 'openai:text-embedding-3-small',
    dimensions: 1536,
    chunkSize: 256,
    chunkOverlap: 32,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    _count: { documents: 0, chunks: 0 },
  }));
  count.mockResolvedValue(fixtures.length);
  findMany.mockImplementation(({ take, cursor, skip = 0 }) => {
    const start = cursor ? fixtures.findIndex((kb) => kb.id === cursor.id) + skip : 0;
    return fixtures.slice(start, start + take);
  });
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.register(knowledgeBaseRoutes);
  const headers = { authorization: 'Bearer orb_sk_test' };
  try {
    const first = await app.inject({ url: '/knowledge-bases?limit=1', headers });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
      items: [expect.objectContaining({ id: 'kb-b' })],
      nextCursor: 'kb-b',
      total: 2,
    });
    const last = await app.inject({
      url: `/knowledge-bases?limit=1&cursor=${first.json().nextCursor}`,
      headers,
    });
    expect(last.statusCode).toBe(200);
    expect(last.json()).toEqual({
      items: [expect.objectContaining({ id: 'kb-a' })],
      nextCursor: null,
      total: 2,
    });
    const where = { tenantId: 'tenant', projectId: 'project' };
    expect(count).toHaveBeenCalledWith({ where });
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 2,
        cursor: { id: 'kb-b' },
        skip: 1,
      }),
    );
  } finally {
    await app.close();
  }
});
