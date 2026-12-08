import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { describe, expect, it, vi } from 'vitest';
import { projectRoutes } from './routes.js';

const { apiKeyLookup, count, findMany } = vi.hoisted(() => ({
  apiKeyLookup: vi.fn(),
  count: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock('@orbit/db', () => ({
  withTenant: async (_tenantId: string, run: (tx: unknown) => unknown) =>
    run({
      apiKey: { updateMany: vi.fn() },
      project: { count, findMany },
    }),
  withBypass: async (run: (tx: unknown) => unknown) =>
    run({ apiKey: { findUnique: apiKeyLookup } }),
}));

vi.mock('../../lib/env.js', () => ({
  env: { COOKIE_DOMAIN: 'localhost', LOG_LEVEL: 'silent' },
  isProduction: false,
  isDevelopment: false,
}));

vi.mock('../../lib/tenant-rate-limit.js', () => ({
  assertTenantRateLimit: async () => undefined,
}));

function buildTestServer(projectId: string | null) {
  apiKeyLookup.mockResolvedValue({
    id: 'key',
    tenantId: 'tenant',
    projectId,
    scopes: ['projects:read'],
    status: 'ACTIVE',
    expiresAt: null,
    tenant: { status: 'ACTIVE' },
  });
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.register(projectRoutes);
  return app;
}

const headers = { authorization: 'Bearer orb_sk_test' };

function project(id: string) {
  return {
    id,
    name: id,
    slug: id,
    description: null,
    status: 'ACTIVE',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

describe('项目列表分页', () => {
  it('项目级密钥按授权项目统计和分页，limit=1 时返回唯一可见项目', async () => {
    const app = buildTestServer('older-project');
    count.mockImplementation(({ where }) => (where.id === 'older-project' ? 1 : 2));
    findMany.mockImplementation(({ where, take }) =>
      (where.id === 'older-project'
        ? [project('older-project')]
        : [project('newer-project'), project('older-project')]
      ).slice(0, take),
    );

    try {
      const response = await app.inject({ url: '/projects?limit=1', headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        items: [expect.objectContaining({ id: 'older-project' })],
        nextCursor: null,
        total: 1,
      });
      const where = { tenantId: 'tenant', id: 'older-project' };
      expect(count).toHaveBeenCalledWith({ where });
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
    } finally {
      await app.close();
    }
  });

  it('项目级密钥仍按状态筛选总数，继续翻页时返回空页', async () => {
    const app = buildTestServer('only-project');
    count.mockImplementation(({ where }) => (where.status === 'ARCHIVED' ? 0 : 1));
    findMany.mockResolvedValue([]);

    try {
      const filtered = await app.inject({ url: '/projects?status=ARCHIVED', headers });
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json()).toEqual({ items: [], nextCursor: null, total: 0 });
      expect(count).toHaveBeenCalledWith({
        where: { tenantId: 'tenant', id: 'only-project', status: 'ARCHIVED' },
      });

      findMany.mockClear();
      const next = await app.inject({ url: '/projects?cursor=only-project', headers });
      expect(next.statusCode).toBe(200);
      expect(next.json()).toEqual({ items: [], nextCursor: null, total: 1 });
      expect(findMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('租户级列表仅在确有下一页时返回游标', async () => {
    const app = buildTestServer(null);
    count.mockResolvedValue(2);
    findMany
      .mockResolvedValueOnce([project('newer-project'), project('older-project')])
      .mockResolvedValueOnce([project('older-project')]);

    try {
      const first = await app.inject({ url: '/projects?limit=1', headers });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({
        items: [expect.objectContaining({ id: 'newer-project' })],
        nextCursor: 'newer-project',
        total: 2,
      });
      const second = await app.inject({ url: '/projects?limit=1&cursor=newer-project', headers });
      expect(second.statusCode).toBe(200);
      expect(second.json()).toEqual({
        items: [expect.objectContaining({ id: 'older-project' })],
        nextCursor: null,
        total: 2,
      });
      expect(findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { tenantId: 'tenant' },
          cursor: { id: 'newer-project' },
          skip: 1,
          take: 2,
        }),
      );
    } finally {
      await app.close();
    }
  });
});
