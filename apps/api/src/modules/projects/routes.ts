import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { ForbiddenError } from '../../lib/errors.js';
import { assertResourceQuota } from '../../lib/quota.js';
import { authenticate, requireScope, skipIfApiKey } from '../../middleware/auth.js';
import { requireTenantId, requireTenantWrite, resolveTenant } from '../../middleware/tenant.js';
import {
  createProjectInputSchema,
  listProjectsQuerySchema,
  listProjectsResponseSchema,
  projectIdParamSchema,
  projectSchema,
  updateProjectInputSchema,
} from './schemas.js';
import * as projects from './service.js';

/**
 * 项目路由。
 *
 * 所有路由都挂 [authenticate, resolveTenant]：
 * - authenticate 解析出「你是谁」
 * - resolveTenant 校验 membership 并确定「在哪个租户里操作」
 * handler 里只用 requireTenantId(request) 拿租户，绝不从 body/query 里读 tenantId。
 */
export const projectRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  router.get(
    '/projects',
    {
      /**
       * API Key 也允许：SDK 的 `projects.list()` 走这条。
       *
       * `resolveTenant` 会主动拒绝 API Key（要求用户会话），
       * 而 API Key 认证时已把 `request.tenantId` 设好 ——
       * 所以用 `skipIfApiKey` 跳过它，再用 scope 做权限判断。
       *
       * 范围限定：项目级 Key 只能看自己那个项目（见 handler）。
       */
      preHandler: [authenticate, skipIfApiKey(resolveTenant), requireScope('projects:read')],
      schema: {
        tags: ['projects'],
        summary: '项目列表',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: listProjectsQuerySchema,
        response: { 200: listProjectsResponseSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      const result = await projects.listProjects(tenantId, request.query);

      /**
       * 项目级 API Key 只能看自己授权的那个项目。
       *
       * 这是 scope 之外的**行级**限制：一个 Key 属于项目 A，
       * 即使它有 projects:read，也不该看到项目 B。
       */
      const scopedProjectId = request.apiKeyProjectId;
      if (scopedProjectId) {
        return {
          ...result,
          items: result.items.filter((p) => p.id === scopedProjectId),
        };
      }
      return result;
    },
  );

  router.post(
    '/projects',
    {
      preHandler: [authenticate, skipIfApiKey(resolveTenant), requireScope('projects:write')],
      schema: {
        tags: ['projects'],
        summary: '创建项目',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        body: createProjectInputSchema,
        response: { 201: projectSchema },
      },
    },
    async (request, reply) => {
      const tenantId = requireTenantId(request);

      /**
       * 项目级 Key 不能创建新项目 —— 它的权限被限定在既有项目内。
       *
       * 允许的话，一个项目级 Key 就能在租户下不断建项目，
       * 绕过「这个 Key 只属于项目 A」的授权意图。
       */
      if (request.apiKeyProjectId) {
        throw new ForbiddenError('项目级 API Key 不能创建新项目', {
          reason: 'project_scoped_key',
        });
      }

      /**
       * ⚠️ 项目数校验（P0-3）。
       *
       * `Plan.limits.projects`（FREE 1 个 / PRO 10 个）此前从未被执行 ——
       * 免费版可以建无限项目。这里在创建前拦。
       */
      await assertResourceQuota(tenantId, 'projects', 1);

      const project = await projects.createProject(tenantId, request.body);
      return reply.status(201).send(project);
    },
  );

  router.get(
    '/projects/:id',
    {
      preHandler: [authenticate, resolveTenant],
      schema: {
        tags: ['projects'],
        summary: '项目详情',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: projectIdParamSchema,
        response: { 200: projectSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      return projects.getProject(tenantId, request.params.id);
    },
  );

  router.patch(
    '/projects/:id',
    {
      preHandler: [authenticate, resolveTenant, requireTenantWrite],
      schema: {
        tags: ['projects'],
        summary: '更新项目',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: projectIdParamSchema,
        body: updateProjectInputSchema,
        response: { 200: projectSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      return projects.updateProject(tenantId, request.params.id, request.body);
    },
  );

  router.delete(
    '/projects/:id',
    {
      preHandler: [authenticate, resolveTenant, requireTenantWrite],
      schema: {
        tags: ['projects'],
        summary: '归档项目',
        description: '软删除（status=ARCHIVED），物理清理由后台保留期任务负责。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: projectIdParamSchema,
        response: { 200: projectSchema },
      },
    },
    async (request) => {
      const tenantId = requireTenantId(request);
      return projects.archiveProject(tenantId, request.params.id);
    },
  );
};
