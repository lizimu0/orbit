import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../lib/errors.js';
import { authenticate, requireScope, resolveApiKeyProject, skipIfApiKey } from './auth.js';
import { requireRole, requireTenantWrite, resolveTenant } from './tenant.js';

const { membershipLookup, apiKeyLookup } = vi.hoisted(() => ({
  membershipLookup: vi.fn(),
  apiKeyLookup: vi.fn(),
}));

vi.mock('@orbit/db', () => ({
  withTenant: async (_tenantId: string, run: (tx: unknown) => unknown) =>
    run({
      apiKey: { updateMany: vi.fn() },
      membership: { findUnique: membershipLookup },
      tenant: {
        findUnique: () => ({ status: 'ACTIVE', slug: 'one', name: 'One', planTier: 'FREE' }),
      },
    }),
  withBypass: async (run: (tx: unknown) => unknown) =>
    run({ apiKey: { findUnique: apiKeyLookup } }),
}));

vi.mock('../lib/env.js', () => ({
  env: { COOKIE_DOMAIN: 'localhost', LOG_LEVEL: 'silent' },
  isProduction: false,
  isDevelopment: false,
}));

vi.mock('../lib/jwt.js', () => ({
  verifyAccessToken: async () => ({ userId: 'user', tenantId: 'tenant' }),
}));

function buildTestServer() {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) return reply.code(error.httpStatus).send({ code: error.code });
    throw error;
  });
  app.post(
    '/documents',
    {
      preHandler: [
        authenticate,
        skipIfApiKey(resolveTenant),
        skipIfApiKey(requireTenantWrite),
        requireScope('documents:write'),
      ],
    },
    (request) => {
      const project = request.headers['x-test-project'];
      return {
        tenantId: request.tenantId,
        projectId: resolveApiKeyProject(request, typeof project === 'string' ? project : undefined),
      };
    },
  );
  app.get(
    '/api-keys',
    { preHandler: [authenticate, resolveTenant, requireRole('OWNER', 'ADMIN')] },
    () => ({ allowed: true }),
  );
  return app;
}

afterEach(() => vi.clearAllMocks());

describe('租户权限中间件', () => {
  it('先解析 JWT 租户角色，再限制写入和管理操作', async () => {
    const app = buildTestServer();
    const headers = { authorization: 'Bearer browser-session' };
    try {
      membershipLookup.mockResolvedValue({ role: 'VIEWER', status: 'ACTIVE' });
      expect((await app.inject({ method: 'POST', url: '/documents', headers })).statusCode).toBe(
        403,
      );

      membershipLookup.mockResolvedValue({ role: 'ADMIN', status: 'ACTIVE' });
      expect((await app.inject({ method: 'GET', url: '/api-keys', headers })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('API Key 只使用其绑定租户、项目和授权范围', async () => {
    const app = buildTestServer();
    const headers = {
      authorization: 'Bearer orb_sk_test',
      'x-tenant-id': 'another-tenant',
    };
    const key = {
      id: 'key-id',
      tenantId: 'tenant',
      projectId: 'project',
      scopes: ['documents:write'],
      status: 'ACTIVE',
      expiresAt: null,
      tenant: { status: 'ACTIVE' },
    };
    try {
      apiKeyLookup.mockResolvedValue(key);
      const response = await app.inject({ method: 'POST', url: '/documents', headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ tenantId: 'tenant', projectId: 'project' });
      const wrongProject = await app.inject({
        method: 'POST',
        url: '/documents',
        headers: { ...headers, 'x-test-project': 'another-project' },
      });
      expect(wrongProject.statusCode).toBe(403);

      apiKeyLookup.mockResolvedValue({ ...key, scopes: ['documents:read'] });
      expect((await app.inject({ method: 'POST', url: '/documents', headers })).statusCode).toBe(
        403,
      );
      expect(membershipLookup).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
