import type { Project } from '@orbit/contracts';
import { type TenantTx, withTenant } from '@orbit/db';
import { ConflictError, isPrismaNotFound, NotFoundError } from '../../lib/errors.js';
import { slugify, withRandomSuffix } from '../../lib/slug.js';
import type { ListProjectsQuery } from './schemas.js';

/**
 * 项目服务。
 *
 * 所有查询都必须在 `withTenant()` 里：projects 表启用了 FORCE RLS，
 * 脱离租户上下文连一条都读不到（这是设计意图）。
 * 额外的好处是：越权访问别人的项目 id 会得到 404 而不是 403——不泄露存在性。
 */

interface ProjectRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

function toDto(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    status: row.status === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** slug 冲突时重试：最多 3 次，每次追加随机后缀 */
async function createWithUniqueSlug(
  tx: TenantTx,
  tenantId: string,
  name: string,
  description: string | undefined,
): Promise<ProjectRow> {
  let candidate = slugify(name, 'project');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const exists = await tx.project.findFirst({
      where: { tenantId, slug: candidate },
      select: { id: true },
    });
    if (!exists) {
      try {
        return await tx.project.create({
          data: {
            tenantId,
            name,
            slug: candidate,
            ...(description !== undefined ? { description } : {}),
          },
          select: {
            id: true,
            name: true,
            slug: true,
            description: true,
            status: true,
            createdAt: true,
            updatedAt: true,
          },
        });
      } catch (error) {
        // 并发下 findFirst 与 create 之间有竞态，唯一约束会兜住
        if (!isPrismaNotFound(error) && attempt < 2) {
          candidate = withRandomSuffix(slugify(name, 'project'));
          continue;
        }
        throw new ConflictError('项目创建失败，请重试', { slug: candidate });
      }
    }
    candidate = withRandomSuffix(candidate);
  }

  throw new ConflictError('无法生成唯一项目标识，请换一个名称');
}

export async function listProjects(
  tenantId: string,
  query: ListProjectsQuery,
  scopedProjectId?: string,
): Promise<{ items: Project[]; nextCursor: string | null; total: number }> {
  return withTenant(tenantId, async (tx) => {
    // 在数据库里收窄项目范围，确保总数和分页都基于调用方能访问的项目。
    const where = {
      tenantId,
      ...(scopedProjectId !== undefined ? { id: scopedProjectId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.q
        ? {
            OR: [
              { name: { contains: query.q, mode: 'insensitive' as const } },
              { description: { contains: query.q, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [total, rows] = await Promise.all([
      tx.project.count({ where }),
      // 项目级列表只有一页。请求继续翻页时，无需拿传入的游标查询其他项目。
      scopedProjectId !== undefined && query.cursor
        ? []
        : tx.project.findMany({
            where,
            // 按 (createdAt, id) 倒序并多查一条，只有确实存在下一页时才发游标。
            ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
            take: query.limit + 1,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              name: true,
              slug: true,
              description: true,
              status: true,
              createdAt: true,
              updatedAt: true,
            },
          }),
    ]);

    const page = rows.slice(0, query.limit);
    return {
      items: page.map(toDto),
      nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
      total,
    };
  });
}

export async function getProject(tenantId: string, projectId: string): Promise<Project> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.project.findFirst({
      where: { id: projectId, tenantId },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!row) throw new NotFoundError('项目不存在');
    return toDto(row);
  });
}

export async function createProject(
  tenantId: string,
  input: { name: string; description?: string | undefined },
): Promise<Project> {
  return withTenant(tenantId, async (tx) => {
    const row = await createWithUniqueSlug(tx, tenantId, input.name, input.description);
    return toDto(row);
  });
}

export async function updateProject(
  tenantId: string,
  projectId: string,
  input: {
    name?: string | undefined;
    description?: string | null | undefined;
    status?: 'ACTIVE' | 'ARCHIVED' | undefined;
  },
): Promise<Project> {
  return withTenant(tenantId, async (tx) => {
    // 先确认归属，避免 updateMany 静默影响 0 行
    const exists = await tx.project.findFirst({
      where: { id: projectId, tenantId },
      select: { id: true },
    });
    if (!exists) throw new NotFoundError('项目不存在');

    const row = await tx.project.update({
      where: { id: projectId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return toDto(row);
  });
}

/**
 * 归档而非物理删除：项目下挂着知识库/Agent/运行记录，
 * 硬删会级联掉审计需要的证据。物理清理走后台保留期任务。
 */
export async function archiveProject(tenantId: string, projectId: string): Promise<Project> {
  return withTenant(tenantId, async (tx) => {
    const exists = await tx.project.findFirst({
      where: { id: projectId, tenantId },
      select: { id: true },
    });
    if (!exists) throw new NotFoundError('项目不存在');

    const row = await tx.project.update({
      where: { id: projectId },
      data: { status: 'ARCHIVED', updatedAt: new Date() },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    return toDto(row);
  });
}
