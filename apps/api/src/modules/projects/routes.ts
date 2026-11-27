import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { authenticate } from '../../middleware/auth.js';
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
      preHandler: [authenticate, resolveTenant],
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
      return projects.listProjects(tenantId, request.query);
    },
  );

  router.post(
    '/projects',
    {
      preHandler: [authenticate, resolveTenant, requireTenantWrite],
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
