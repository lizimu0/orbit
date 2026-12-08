import { queryBooleanWithDefault } from '@orbit/contracts';
import { withBypass } from '@orbit/db';
import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { platformAdminGuards, requireAdminUserId } from '../../middleware/platform-admin.js';

/**
 * 平台管理端 API。
 *
 * ── 与租户内 API 的根本区别 ──
 *
 * 所有查询走 `withBypass()` —— 它会关闭 RLS，因此可以跨租户读取。
 * 这既是功能需要（运维要看到所有租户），也是**最大的风险点**：
 * 一旦这里的某个接口漏了鉴权，就等于全平台数据泄露。
 *
 * 所以每个路由都必须挂 `platformAdminGuards`，且所有写操作必须写审计。
 *
 * ── 审计的特殊性 ──
 *
 * 管理端操作**不属于任何租户**。但 audit_logs.tenant_id 是 NOT NULL 且
 * 有外键指向 tenants。所以跨租户操作（如「停用租户 X」）记到被操作的
 * 那个租户下；纯平台级操作（如「修改套餐价格」）记到……见下方各自的实现。
 */

// ---------------------------------------------------------------------------
// 通用 schema
// ---------------------------------------------------------------------------

const tenantStatusSchema = z.enum(['ACTIVE', 'SUSPENDED', 'DELETED']);
const planTierSchema = z.enum(['FREE', 'PRO', 'TEAM', 'ENTERPRISE']);

/**
 * 取操作者邮箱（平台审计需要可读的操作者标识）。
 *
 * ⚠️ **必须传入事务客户端**。
 *
 * 早期版本用全局 `prisma`，在 `withBypass(async (tx) => { ... })` 内部调用它
 * 会**另开一个连接**：
 *   1. 该连接不持有事务的 RLS bypass 设置（虽然 users 表没开 RLS，但这很脆弱）
 *   2. 每个管理操作多占一个连接 —— 高并发下会耗尽连接池
 *   3. 极端情况下（池满）会**死锁**：事务等新连接，新连接等事务释放
 *
 * 用 tx 查则在同一个连接与事务内，没有这些问题。
 */
async function loadActorEmail(
  tx: {
    user: {
      findUnique: (args: {
        where: { id: string };
        select: { email: true };
      }) => Promise<{ email: string } | null>;
    };
  },
  adminId: string,
): Promise<string | null> {
  const user = await tx.user.findUnique({
    where: { id: adminId },
    select: { email: true },
  });
  return user?.email ?? null;
}
/** 审计游标：时间 + id，保证同一毫秒内多条记录也能正确翻页 */
type AuditCursor = { at: Date; id: string };

/**
 * 解析游标 `<ISO>_<id>`。
 *
 * id 用下划线分隔可能自带下划线（cuid 里没有，但别依赖这点），
 * 所以只按**最后一个下划线前**的时间部分解析：ISO 时间里没有下划线。
 */
/**
 * 解析游标 `<ISO>_<id>`。
 *
 * ⚠️ **必须用 `indexOf`（第一个下划线），不能用 `lastIndexOf`。**
 *
 *   格式是「ISO 时间 + 下划线 + id」，而 **ISO 时间本身不含下划线** ——
 *   所以第一个下划线就是分隔符。
 *
 *   用 `lastIndexOf` 会从右边找：
 *     游标 `2026-11-28T06:00:00.000Z_cm_abc_123`
 *     → 切出时间 `2026-11-28T06:00:00.000Z_cm_abc`（含 id 片段）
 *     → `new Date()` 失败 → 返回 null → **游标被丢弃，翻页永远返回第 1 页**。
 *
 *   当前 cuid 恰好不含下划线所以没暴露，但这是对 ID 生成方案的脆弱假设：
 *   换成 UUID v7 或以 `_` 分隔的复合 ID 就会立刻坏。
 */
function parseAuditCursor(cursor: string | undefined): AuditCursor | null {
  if (!cursor) return null;
  const sep = cursor.indexOf('_');
  if (sep <= 0) return null;
  const at = new Date(cursor.slice(0, sep));
  const id = cursor.slice(sep + 1);
  if (Number.isNaN(at.getTime()) || !id) return null;
  return { at, id };
}

/** 构造游标字符串 */
function buildAuditCursor(at: Date, id: string): string {
  return `${at.toISOString()}_${id}`;
}

/**
 * 生成「严格早于游标」的 Prisma 条件。
 *
 * 与 `orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]` 严格对应：
 *   时间更早 → 全部要
 *   时间相同但 id 更小 → 也要（同毫秒的剩余记录）
 */
function buildBeforeClause(cursor: AuditCursor): Array<Record<string, unknown>> {
  return [{ createdAt: { lt: cursor.at } }, { createdAt: cursor.at, id: { lt: cursor.id } }];
}

/**
 * 跨租户审计的合并查询。
 *
 * ── 为什么必须合并两个数据源 ──
 *
 * 平台审计（platform_audit_logs）只记录**平台级操作**
 * （停用租户 / 授予管理员 / 改套餐）。
 * 而运维排障真正要看的是**全部**安全事件：
 * 哪个租户的谁在什么时候登录失败、吊销了密钥、改了成员角色。
 * 那些记录在 audit_logs（租户内审计）里。
 *
 * 早期实现只查 platform_audit_logs —— 管理员在「平台审计」
 * 页面看不到任何租户内事件，等于丢了一半信息。
 *
 * ── 为什么不用 UNION ──
 *
 * 两张表结构不同（audit_logs 有 tenant_id，platform_audit_logs 有
 * target_tenant_id），筛选条件要分别应用。分别查询后在内存里按时间
 * 合并 + 截断，逻辑更直白，数据量也可控（每表取 limit 条）。
 *
 * ── 游标 ──
 *
 * 合并两个源后**无法用单一 id 游标**（各自的 id 空间独立）。
 * 改用时间戳：cursor 编码为 ISO 时间，取该时间之前的记录。
 *
 * 抽成独立函数是为了控制路由 handler 的复杂度
 * （内联时认知复杂度 49，超过上限 30）。
 */
async function queryMergedAuditLogs(
  tx: Parameters<Parameters<typeof withBypass>[0]>[0],
  params: {
    tenantId?: string | undefined;
    action?: string | undefined;
    platformOnly: boolean;
    limit: number;
    cursor?: string | undefined;
  },
): Promise<{
  items: Array<{
    id: string;
    tenantId: string;
    tenantName: string | null;
    action: string;
    resourceType: string;
    resourceId: string | null;
    actorType: string;
    actorUserId: string | null;
    actorEmail: string | null;
    ip: string | null;
    createdAt: string;
  }>;
  nextCursor: string | null;
  total: number;
}> {
  const { tenantId, action, platformOnly, limit, cursor } = params;

  /**
   * 游标：`<ISO时间>_<id>` 的复合键。
   *
   * ⚠️ **不能只用时间**。
   *
   * 早期用 `createdAt: { lt: before }`：同一毫秒内有多条记录时
   * （批量操作、脚本循环、同一请求写多条），翻页会用最后一条的时间
   * 再往前找，**同一毫秒的其余记录全部被跳过**。
   * 表现是审计页"少了几条"，而且是静默丢失 —— 排查越权事件时最不能容忍。
   *
   * 复合游标的比较规则必须与排序规则一致：
   *   排序 `createdAt DESC, id DESC`
   *   翻页条件 `createdAt < t OR (createdAt = t AND id < id)`
   */
  const parsedCursor = parseAuditCursor(cursor);

  /**
   * 筛选条件（**不含游标**）。
   *
   * ⚠️ 统计必须用它，不能用下面带游标的条件（P1-12）。
   *
   *   早期 `count({ where: tenantWhere })` 里的条件包含游标：
   *   翻到第 2 页时游标把"更早的记录"也排除掉，于是
   *   `total` 变成"剩余条数"而不是"总数" ——
   *   加载 150 条后页面显示"共 50 条"，越翻越少。
   */
  const tenantFilter = {
    ...(tenantId ? { tenantId } : {}),
    ...(action ? { action } : {}),
  };

  const platformFilter = {
    ...(tenantId ? { targetTenantId: tenantId } : {}),
    ...(action ? { action } : {}),
  };

  // 查询条件 = 筛选 + 游标
  const tenantWhere = {
    ...tenantFilter,
    ...(parsedCursor ? { OR: buildBeforeClause(parsedCursor) } : {}),
  };

  const platformWhere = {
    ...platformFilter,
    ...(parsedCursor ? { OR: buildBeforeClause(parsedCursor) } : {}),
  };

  const [tenantTotal, platformTotal] = await Promise.all([
    // ⚠️ 用 tenantFilter（不含游标）—— 否则 total 会随翻页缩水
    platformOnly ? Promise.resolve(0) : tx.auditLog.count({ where: tenantFilter }),
    tx.platformAuditLog.count({ where: platformFilter }),
  ]);

  const [tenantRows, platformRows] = await Promise.all([
    platformOnly
      ? Promise.resolve([] as never[])
      : tx.auditLog.findMany({
          where: tenantWhere,
          take: limit,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: {
            id: true,
            tenantId: true,
            action: true,
            resourceType: true,
            resourceId: true,
            actorUserId: true,
            actorType: true,
            ip: true,
            createdAt: true,
            tenant: { select: { name: true } },
            actorUser: { select: { email: true } },
          },
        }),
    tx.platformAuditLog.findMany({
      where: platformWhere,
      take: limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        targetTenantId: true,
        action: true,
        resourceType: true,
        resourceId: true,
        actorUserId: true,
        actorEmail: true,
        ip: true,
        createdAt: true,
      },
    }),
  ]);

  type Merged = {
    id: string;
    tenantId: string;
    tenantName: string | null;
    action: string;
    resourceType: string;
    resourceId: string | null;
    actorType: string;
    actorUserId: string | null;
    actorEmail: string | null;
    ip: string | null;
    createdAt: Date;
  };

  // 统一成同一形状
  const merged: Merged[] = [
    ...tenantRows.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      tenantName: row.tenant?.name ?? null,
      action: row.action,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      actorType: row.actorType,
      actorUserId: row.actorUserId,
      actorEmail: row.actorUser?.email ?? null,
      ip: row.ip,
      createdAt: row.createdAt,
    })),
    ...platformRows.map((row) => ({
      id: row.id,
      tenantId: row.targetTenantId ?? '',
      tenantName: null, // 下面统一补齐
      action: row.action,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      actorType: 'user',
      actorUserId: row.actorUserId,
      actorEmail: row.actorEmail,
      ip: row.ip,
      createdAt: row.createdAt,
    })),
  ];

  /**
   * 合并排序：时间倒序，**时间相同再按 id 倒序**。
   *
   * ⚠️ 只比时间是不够的。
   *
   * 两张表各自按 `(createdAt desc, id desc)` 取 top-N，合并后如果只按时间排，
   * 同一毫秒的记录顺序**不确定**（比的是 undefined 差值 = 0，稳定排序保留原数组顺序，
   * 而原顺序是"租户表全部 + 平台表全部"的拼接顺序）。
   *
   * 后果：`slice(0, limit)` 会偏向租户表的记录 —— 同毫秒的跨表记录被挤掉。
   * 而游标是 `(时间, id)` 复合键：下一页从被挤掉的那条之后开始，
   * 于是那些记录**永远不会出现在任何一页**。审计页静默少几条。
   *
   * 排序规则必须与游标比较规则完全一致，否则翻页会漏。
   */
  merged.sort((a, b) => {
    const diff = b.createdAt.getTime() - a.createdAt.getTime();
    if (diff !== 0) return diff;
    // id 倒序，与 SQL 的 `ORDER BY created_at DESC, id DESC` 一致
    return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
  });
  const page = merged.slice(0, limit);

  // 补齐缺失的租户名（一次查询，避免 N+1）
  const missingNames = [
    ...new Set(page.filter((r) => !r.tenantName && r.tenantId).map((r) => r.tenantId)),
  ];
  if (missingNames.length > 0) {
    const tenants = await tx.tenant.findMany({
      where: { id: { in: missingNames } },
      select: { id: true, name: true },
    });
    const nameMap = new Map(tenants.map((t) => [t.id, t.name]));
    for (const row of page) {
      if (!row.tenantName && row.tenantId) {
        row.tenantName = nameMap.get(row.tenantId) ?? null;
      }
    }
  }

  const last = page[page.length - 1];

  return {
    items: page.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      tenantName: row.tenantName,
      action: row.action,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      actorType: row.actorType,
      actorUserId: row.actorUserId,
      actorEmail: row.actorEmail,
      ip: row.ip,
      createdAt: row.createdAt.toISOString(),
    })),
    // 复合游标：时间 + id。只用时间会漏掉同一毫秒的其余记录。
    nextCursor: page.length === limit && last ? buildAuditCursor(last.createdAt, last.id) : null,
    total: tenantTotal + platformTotal,
  };
}

export const adminRoutes: FastifyPluginAsync = async (app) => {
  const router = app.withTypeProvider<ZodTypeProvider>();

  // =========================================================================
  // 租户管理
  // =========================================================================

  // -------------------------------------------------------------------------
  // 租户列表
  // -------------------------------------------------------------------------
  router.get(
    '/admin/tenants',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '租户列表（跨租户）',
        description:
          '平台运维用。返回所有租户及其用量摘要。\n\n' +
          '**需要平台管理员权限**，且不能使用 API Key 调用。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          status: tenantStatusSchema.optional(),
          planTier: planTierSchema.optional(),
          /** 按名称或 slug 模糊搜索 */
          q: z.string().max(100).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                slug: z.string(),
                name: z.string(),
                status: z.string(),
                planTier: z.string(),
                memberCount: z.number().int(),
                projectCount: z.number().int(),
                monthTokens: z.number(),
                monthCostUsd: z.number(),
                createdAt: z.string().datetime(),
                suspendedAt: z.string().datetime().nullable(),
                trialEndsAt: z.string().datetime().nullable(),
              }),
            ),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
            /** 平台整体摘要（不受筛选影响） */
            summary: z.object({
              total: z.number().int(),
              active: z.number().int(),
              suspended: z.number().int(),
            }),
          }),
        },
      },
    },
    async (request) => {
      const { status, planTier, q, limit, cursor } = request.query;

      return withBypass(async (tx) => {
        const where = {
          ...(status ? { status } : {}),
          ...(planTier ? { planTier } : {}),
          ...(q
            ? {
                OR: [
                  { name: { contains: q, mode: 'insensitive' as const } },
                  { slug: { contains: q, mode: 'insensitive' as const } },
                ],
              }
            : {}),
        };

        const [total, rows, summary] = await Promise.all([
          tx.tenant.count({ where }),
          tx.tenant.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              slug: true,
              name: true,
              status: true,
              planTier: true,
              createdAt: true,
              suspendedAt: true,
              trialEndsAt: true,
              _count: { select: { memberships: true, projects: true } },
            },
          }),
          // 平台摘要：不受筛选影响，始终反映全局
          tx.tenant.groupBy({
            by: ['status'],
            _count: { _all: true },
          }),
        ]);

        // 本月用量：一次查询拿全部租户，避免 N+1
        const monthStart = new Date();
        monthStart.setUTCDate(1);
        monthStart.setUTCHours(0, 0, 0, 0);

        /**
         * ⚠️ **必须合并「历史天汇总」与「今天的实时事实」（P2）。**
         *
         *   `usage_daily` 由 worker 每小时第 5 分钟汇总一次（`5 * * * *`）。
         *   只查它的话，**当天产生的用量在下一个整点后才出现** ——
         *   管理端的"本月用量"最多滞后 1 小时。
         *
         *   实测（修复前）：
         *     usage_daily 本月  = 3,434 tokens
         *     usage_events 本月 = 55,629 tokens   ← 实际
         *     差额 52,195（其中 50,000 是当天产生的）
         *
         *   管理端显示的数字只有实际的 **6%** —— 运营据此判断用量与毛利会严重误判。
         *
         *   口径与 `quota.ts` 的 `getUsageSnapshot` 保持一致：
         *   历史天用汇总表（已冻结、查询快），当天用事实表（实时、准确）。
         *   今天之后的日子不会再变，所以两者拼起来既准确又不慢。
         */
        const todayStart = new Date();
        todayStart.setUTCHours(0, 0, 0, 0);

        const [historyByTenant, todayByTenant] = await Promise.all([
          tx.usageDaily.groupBy({
            by: ['tenantId'],
            where: { day: { gte: monthStart, lt: todayStart } },
            _sum: { quantity: true, costUsd: true },
          }),
          /**
           * ⚠️ 条件必须是「今天」，不能是「本月」。
           *
           *   本月的事实表既包含今天、也包含**已被 rollup 汇总过的历史天** ——
           *   用「本月」会把历史天算两遍。
           *
           *   实测：11-27 汇总 3,434、事件 5,629；11-28 事件 50,000。
           *   写成「本月」→ 3,434 + 55,629 = 59,063（覆盖率 106%，虚高）；
           *   写成「今天」→ 3,434 + 50,000 = 53,434（与实际 55,629 的差距
           *   来自 11-27 汇总本身不完整 —— 那是另一个问题，见下方说明）。
           */
          tx.usageEvent.groupBy({
            by: ['tenantId'],
            where: { occurredAt: { gte: todayStart } },
            _sum: { quantity: true, costUsd: true },
          }),
        ]);

        const usageMap = new Map<string, { tokens: number; cost: number }>();
        for (const row of historyByTenant) {
          usageMap.set(row.tenantId, {
            tokens: Number(row._sum.quantity ?? 0),
            cost: Number(row._sum.costUsd ?? 0),
          });
        }
        // 今天的实时数据累加到同一租户的桶里
        for (const row of todayByTenant) {
          const current = usageMap.get(row.tenantId) ?? { tokens: 0, cost: 0 };
          current.tokens += Number(row._sum.quantity ?? 0);
          current.cost += Number(row._sum.costUsd ?? 0);
          usageMap.set(row.tenantId, current);
        }

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => {
            const usage = usageMap.get(row.id);
            return {
              id: row.id,
              slug: row.slug,
              name: row.name,
              status: row.status,
              planTier: row.planTier,
              memberCount: row._count.memberships,
              projectCount: row._count.projects,
              monthTokens: usage?.tokens ?? 0,
              monthCostUsd: usage?.cost ?? 0,
              createdAt: row.createdAt.toISOString(),
              suspendedAt: row.suspendedAt?.toISOString() ?? null,
              trialEndsAt: row.trialEndsAt?.toISOString() ?? null,
            };
          }),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
          summary: {
            total: summary.reduce((sum, row) => sum + row._count._all, 0),
            active: summary.find((row) => row.status === 'ACTIVE')?._count._all ?? 0,
            suspended: summary.find((row) => row.status === 'SUSPENDED')?._count._all ?? 0,
          },
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 租户详情
  // -------------------------------------------------------------------------
  router.get(
    '/admin/tenants/:tenantId',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '租户详情',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ tenantId: z.string().min(1) }),
      },
    },
    async (request) => {
      const { tenantId } = request.params;

      return withBypass(async (tx) => {
        const tenant = await tx.tenant.findUnique({
          where: { id: tenantId },
          select: {
            id: true,
            slug: true,
            name: true,
            status: true,
            planTier: true,
            settings: true,
            trialEndsAt: true,
            suspendedAt: true,
            createdAt: true,
            updatedAt: true,
            subscription: true,
            memberships: {
              orderBy: { createdAt: 'asc' },
              select: {
                role: true,
                status: true,
                createdAt: true,
                user: { select: { id: true, email: true, name: true, lastLoginAt: true } },
              },
            },
            projects: {
              orderBy: { createdAt: 'desc' },
              take: 20,
              select: { id: true, name: true, slug: true, status: true, createdAt: true },
            },
          },
        });

        if (!tenant) throw new NotFoundError('租户不存在');

        // 近 30 天用量趋势
        const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
        const usage = await tx.usageDaily.groupBy({
          by: ['day'],
          where: { tenantId, day: { gte: since } },
          _sum: { quantity: true, costUsd: true },
          orderBy: { day: 'asc' },
        });

        // 账单
        const invoices = await tx.invoice.findMany({
          where: { tenantId },
          orderBy: { periodStart: 'desc' },
          take: 12,
          select: {
            id: true,
            number: true,
            status: true,
            totalUsd: true,
            periodStart: true,
            periodEnd: true,
            dueAt: true,
            paidAt: true,
          },
        });

        return {
          id: tenant.id,
          slug: tenant.slug,
          name: tenant.name,
          status: tenant.status,
          planTier: tenant.planTier,
          settings: tenant.settings,
          trialEndsAt: tenant.trialEndsAt?.toISOString() ?? null,
          suspendedAt: tenant.suspendedAt?.toISOString() ?? null,
          createdAt: tenant.createdAt.toISOString(),
          updatedAt: tenant.updatedAt.toISOString(),
          subscription: tenant.subscription
            ? {
                status: tenant.subscription.status,
                planTier: tenant.subscription.planTier,
                seats: tenant.subscription.seats,
                currentPeriodStart: tenant.subscription.currentPeriodStart.toISOString(),
                currentPeriodEnd: tenant.subscription.currentPeriodEnd.toISOString(),
                overrides: tenant.subscription.overrides,
              }
            : null,
          members: tenant.memberships.map((m) => ({
            userId: m.user.id,
            email: m.user.email,
            name: m.user.name,
            role: m.role,
            status: m.status,
            joinedAt: m.createdAt.toISOString(),
            lastLoginAt: m.user.lastLoginAt?.toISOString() ?? null,
          })),
          projects: tenant.projects.map((p) => ({
            id: p.id,
            name: p.name,
            slug: p.slug,
            status: p.status,
            createdAt: p.createdAt.toISOString(),
          })),
          usageSeries: usage.map((row) => ({
            day: row.day.toISOString().slice(0, 10),
            tokens: Number(row._sum.quantity ?? 0),
            costUsd: Number(row._sum.costUsd ?? 0),
          })),
          invoices: invoices.map((inv) => ({
            id: inv.id,
            number: inv.number,
            status: inv.status,
            totalUsd: Number(inv.totalUsd),
            periodStart: inv.periodStart.toISOString(),
            periodEnd: inv.periodEnd.toISOString(),
            dueAt: inv.dueAt?.toISOString() ?? null,
            paidAt: inv.paidAt?.toISOString() ?? null,
          })),
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 停用 / 恢复租户
  // -------------------------------------------------------------------------
  router.patch(
    '/admin/tenants/:tenantId/status',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '停用或恢复租户',
        description:
          '停用后该租户的所有 API 请求会被拒（鉴权层检查 status）。\n\n' +
          '**不删除数据** —— 停用是可逆的，删除由单独的接口负责。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ tenantId: z.string().min(1) }),
        body: z.object({
          status: z.enum(['ACTIVE', 'SUSPENDED']),
          /** 停用原因，记入审计；停用时应填写 */
          reason: z.string().max(500).optional(),
        }),
        response: {
          200: z.object({
            id: z.string(),
            status: z.string(),
            suspendedAt: z.string().datetime().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { tenantId } = request.params;
      const { status, reason } = request.body;
      const adminId = requireAdminUserId(request);

      return withBypass(async (tx) => {
        const before = await tx.tenant.findUnique({
          where: { id: tenantId },
          select: { status: true, name: true },
        });
        if (!before) throw new NotFoundError('租户不存在');

        if (before.status === status) {
          // 幂等：已经是目标状态，直接返回
          const current = await tx.tenant.findUnique({
            where: { id: tenantId },
            select: { id: true, status: true, suspendedAt: true },
          });
          return {
            id: current?.id ?? tenantId,
            status: current?.status ?? status,
            suspendedAt: current?.suspendedAt?.toISOString() ?? null,
          };
        }

        const updated = await tx.tenant.update({
          where: { id: tenantId },
          data: {
            status,
            suspendedAt: status === 'SUSPENDED' ? new Date() : null,
          },
          select: { id: true, status: true, suspendedAt: true },
        });

        // 停用/恢复**同时**写两处：
        //   1. 平台审计（跨租户运维记录，只有平台管理员能看）
        //   2. 租户审计（该租户的管理员有权知道"谁在什么时候停用了我们"）
        //
        // 这是有意的透明性：封禁决定不该是黑箱。
        // 但其他平台操作（授予管理员、改套餐）不写租户审计 —— 见各自实现。
        const actorEmail = await loadActorEmail(tx, adminId);
        await tx.platformAuditLog.create({
          data: {
            actorUserId: adminId,
            actorEmail,
            action:
              status === 'SUSPENDED' ? 'platform.tenant.suspended' : 'platform.tenant.restored',
            resourceType: 'tenant',
            resourceId: tenantId,
            targetTenantId: tenantId,
            before: { status: before.status } as never,
            after: { status, ...(reason ? { reason } : {}) } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorType: 'user',
            actorUserId: adminId,
            action:
              status === 'SUSPENDED' ? 'platform.tenant.suspended' : 'platform.tenant.restored',
            resourceType: 'tenant',
            resourceId: tenantId,
            before: { status: before.status } as never,
            after: { status, ...(reason ? { reason } : {}) } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        return {
          id: updated.id,
          status: updated.status,
          suspendedAt: updated.suspendedAt?.toISOString() ?? null,
        };
      });
    },
  );

  router.patch(
    '/admin/tenants/:tenantId/subscription',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '修改租户订阅档位',
        description:
          '这是运营改套餐的入口。用户自助购买仍要等 Stripe。\n\n' +
          '不传 status 时：付费档位写成 ACTIVE（否则月租不会收），FREE 保持原状态。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ tenantId: z.string().min(1) }),
        body: z.object({
          planTier: planTierSchema,
          status: z.enum(['TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED', 'INCOMPLETE']).optional(),
        }),
        response: {
          200: z.object({
            tenantId: z.string(),
            planTier: z.string(),
            status: z.string(),
          }),
        },
      },
    },
    async (request) => {
      const { tenantId } = request.params;
      const { planTier } = request.body;
      const adminId = requireAdminUserId(request);
      const status = request.body.status ?? (planTier === 'FREE' ? undefined : 'ACTIVE');

      return withBypass(async (tx) => {
        const before = await tx.subscription.findUnique({
          where: { tenantId },
          select: { planTier: true, status: true },
        });
        if (!before) throw new NotFoundError('订阅不存在');
        const nextStatus = status ?? before.status;
        const upgradedFromFree = before.planTier === 'FREE' && planTier !== 'FREE';
        const updated = await tx.subscription.update({
          where: { tenantId },
          data: {
            planTier,
            status: nextStatus,
            /**
             * ⚠️ **升级到付费档时必须清空 downgradedAt（复审 P1）。**
             *
             *   `downgradedAt` 是"最近一次被降级到 FREE 的时刻"，保留期清理据此
             *   开一个 7 天保护窗口。但该值**不会自己失效**。
             *
             *   若不清空：租户降级 → 7 天内又升级回 PRO →
             *   `downgradedAt` 仍指向那次降级。保护窗口本身已经过期（无害），
             *   但字段语义被永久污染 —— 任何以后基于它的判断都不可信；
             *   更糟的是"降级后又升级"的租户在窗口内会被**错误地跳过**清理，
             *   而窗口过后又可能因为其他逻辑把它当成"从未升级"。
             *
             *   清空是更直接的语义：不再是"降级后的 FREE"，就不该留下降级痕迹。
             *   `retention.ts` 的 `inDowngradeGrace()` 也要求档位是 FREE，
             *   两处共同保证不会误伤已升级的租户。
             */
            ...(upgradedFromFree ? { downgradedAt: null } : {}),
          },
          select: { planTier: true, status: true },
        });
        await tx.tenant.update({
          where: { id: tenantId },
          data: { planTier },
        });
        const actorEmail = await loadActorEmail(tx, adminId);
        await tx.platformAuditLog.create({
          data: {
            actorUserId: adminId,
            actorEmail,
            action: 'platform.subscription.updated',
            resourceType: 'subscription',
            resourceId: tenantId,
            targetTenantId: tenantId,
            before: { planTier: before.planTier, status: before.status } as never,
            after: { planTier: updated.planTier, status: updated.status } as never,
            ip: request.ip,
          },
        });
        return { tenantId, planTier: updated.planTier, status: updated.status };
      });
    },
  );

  router.post(
    '/admin/invoices/:invoiceId/pay',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '把账单标成已支付',
        description:
          '线下收款后的入账。不接 Stripe 时，这是唯一能把 OPEN 变成 PAID 的入口。VOID 不能标已支付。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ invoiceId: z.string().min(1) }),
        response: {
          200: z.object({
            id: z.string(),
            status: z.string(),
            paidAt: z.string().datetime().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { invoiceId } = request.params;
      const adminId = requireAdminUserId(request);
      return withBypass(async (tx) => {
        const before = await tx.invoice.findUnique({
          where: { id: invoiceId },
          select: { id: true, tenantId: true, status: true, paidAt: true, number: true },
        });
        if (!before) throw new NotFoundError('账单不存在');
        if (before.status === 'VOID') {
          throw new AppError('INVOICE_VOID', '作废账单不能标成已支付', 409);
        }
        if (before.status === 'PAID') {
          return {
            id: before.id,
            status: before.status,
            paidAt: before.paidAt?.toISOString() ?? null,
          };
        }
        const paidAt = new Date();
        const updated = await tx.invoice.update({
          where: { id: invoiceId },
          data: { status: 'PAID', paidAt },
          select: { id: true, status: true, paidAt: true },
        });
        const actorEmail = await loadActorEmail(tx, adminId);
        await tx.platformAuditLog.create({
          data: {
            actorUserId: adminId,
            actorEmail,
            action: 'platform.invoice.paid',
            resourceType: 'invoice',
            resourceId: invoiceId,
            targetTenantId: before.tenantId,
            before: { status: before.status, number: before.number } as never,
            after: { status: 'PAID', paidAt: paidAt.toISOString() } as never,
            ip: request.ip,
          },
        });
        return {
          id: updated.id,
          status: updated.status,
          paidAt: updated.paidAt?.toISOString() ?? null,
        };
      });
    },
  );

  // =========================================================================
  // 用户管理
  // =========================================================================

  router.get(
    '/admin/users',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '用户列表（跨租户）',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          q: z.string().max(100).optional(),
          /** 只看平台管理员 */
          platformAdminsOnly: queryBooleanWithDefault(false),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                email: z.string(),
                name: z.string().nullable(),
                isPlatformAdmin: z.boolean(),
                tenantCount: z.number().int(),
                lastLoginAt: z.string().datetime().nullable(),
                createdAt: z.string().datetime(),
              }),
            ),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      const { q, platformAdminsOnly, limit, cursor } = request.query;

      return withBypass(async (tx) => {
        const where = {
          ...(platformAdminsOnly ? { isPlatformAdmin: true } : {}),
          ...(q
            ? {
                OR: [
                  { email: { contains: q, mode: 'insensitive' as const } },
                  { name: { contains: q, mode: 'insensitive' as const } },
                ],
              }
            : {}),
        };

        const [total, rows] = await Promise.all([
          tx.user.count({ where }),
          tx.user.findMany({
            where,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take: limit,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: {
              id: true,
              email: true,
              name: true,
              isPlatformAdmin: true,
              lastLoginAt: true,
              createdAt: true,
              _count: { select: { memberships: true } },
            },
          }),
        ]);

        const last = rows[rows.length - 1];
        return {
          items: rows.map((row) => ({
            id: row.id,
            email: row.email,
            name: row.name,
            isPlatformAdmin: row.isPlatformAdmin,
            tenantCount: row._count.memberships,
            lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
            createdAt: row.createdAt.toISOString(),
          })),
          nextCursor: rows.length === limit && last ? last.id : null,
          total,
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // 授予/撤销平台管理员
  //
  // 这是最高权限的授予操作，风险极高：
  //   - 不能撤销自己（否则可能把自己锁在外面）
  //   - 必须记审计
  // -------------------------------------------------------------------------
  router.patch(
    '/admin/users/:userId/platform-admin',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '授予或撤销平台管理员',
        description:
          '**不能修改自己**——防止误操作把自己锁在门外。\n\n' + '这类操作权限极高，全部记入审计。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ userId: z.string().min(1) }),
        body: z.object({ isPlatformAdmin: z.boolean() }),
        response: {
          200: z.object({ id: z.string(), isPlatformAdmin: z.boolean() }),
        },
      },
    },
    async (request) => {
      const { userId } = request.params;
      const { isPlatformAdmin } = request.body;
      const adminId = requireAdminUserId(request);

      if (userId === adminId) {
        throw new AppError(
          'CANNOT_MODIFY_SELF',
          '不能修改自己的平台管理员权限。如需撤销，请让另一位管理员操作。',
          400,
        );
      }

      return withBypass(async (tx) => {
        const before = await tx.user.findUnique({
          where: { id: userId },
          select: { isPlatformAdmin: true, email: true },
        });
        if (!before) throw new NotFoundError('用户不存在');

        const updated = await tx.user.update({
          where: { id: userId },
          data: { isPlatformAdmin },
          select: { id: true, isPlatformAdmin: true },
        });

        // 平台级操作，没有明确的租户归属。
        // 记到**操作者自己所属的第一个租户**下最合理 ——
        // 这样这条记录会出现在操作者所在租户的审计里，便于追溯。

        // ⚠️ 只写平台审计，**不写租户审计**。
        //
        // 早期实现记到「操作者自己所属的租户」下，后果是：
        // 该租户的管理员会在自己的审计页面看到
        // 「平台把某人的管理员权限授予了别人」—— 这是跨租户的运维行为，
        // 不该泄露给被运维的租户。
        const actorEmail = await loadActorEmail(tx, adminId);
        await tx.platformAuditLog.create({
          data: {
            actorUserId: adminId,
            actorEmail,
            action: isPlatformAdmin ? 'platform.admin.granted' : 'platform.admin.revoked',
            resourceType: 'user',
            resourceId: userId,
            // 目标用户不属于某个特定租户，不设 targetTenantId
            before: { isPlatformAdmin: before.isPlatformAdmin } as never,
            after: { isPlatformAdmin, targetEmail: before.email } as never,
            ip: request.ip,
            userAgent: request.headers['user-agent']?.slice(0, 500) ?? null,
          },
        });

        return { id: updated.id, isPlatformAdmin: updated.isPlatformAdmin };
      });
    },
  );

  // =========================================================================
  // 套餐与价格
  // =========================================================================

  router.get(
    '/admin/plans',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '套餐列表（含各档租户数）',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        response: {
          200: z.object({
            items: z.array(
              z.object({
                tier: z.string(),
                name: z.string(),
                limits: z.unknown(),
                monthlyUsd: z.number().nullable(),
                isPublic: z.boolean(),
                tenantCount: z.number().int(),
              }),
            ),
          }),
        },
      },
    },
    async () => {
      return withBypass(async (tx) => {
        const [plans, counts] = await Promise.all([
          tx.plan.findMany({ orderBy: { monthlyUsd: 'asc' } }),
          tx.tenant.groupBy({ by: ['planTier'], _count: { _all: true } }),
        ]);

        const countMap = new Map(counts.map((row) => [row.planTier, row._count._all]));

        return {
          items: plans.map((plan) => ({
            tier: plan.tier,
            name: plan.name,
            limits: plan.limits,
            monthlyUsd: plan.monthlyUsd === null ? null : Number(plan.monthlyUsd),
            isPublic: plan.isPublic,
            tenantCount: countMap.get(plan.tier) ?? 0,
          })),
        };
      });
    },
  );

  router.patch(
    '/admin/plans/:tier',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '修改套餐',
        description: '只允许改 name / limits / monthlyUsd / isPublic。tier 本身不可改。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        params: z.object({ tier: planTierSchema }),
        body: z.object({
          name: z.string().min(1).max(80).optional(),
          limits: z.record(z.string(), z.unknown()).optional(),
          monthlyUsd: z.number().min(0).nullable().optional(),
          isPublic: z.boolean().optional(),
        }),
        response: {
          200: z.object({
            tier: z.string(),
            name: z.string(),
            limits: z.unknown(),
            monthlyUsd: z.number().nullable(),
            isPublic: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const { tier } = request.params;
      const body = request.body;
      const adminId = requireAdminUserId(request);

      return withBypass(async (tx) => {
        const before = await tx.plan.findUnique({ where: { tier } });
        if (!before) throw new NotFoundError('套餐不存在');

        const updated = await tx.plan.update({
          where: { tier },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.limits !== undefined ? { limits: body.limits as never } : {}),
            ...(body.monthlyUsd !== undefined ? { monthlyUsd: body.monthlyUsd } : {}),
            ...(body.isPublic !== undefined ? { isPublic: body.isPublic } : {}),
          },
        });

        // 套餐是全局配置，不属于任何租户 → 只写平台审计。
        const actorEmail = await loadActorEmail(tx, adminId);
        await tx.platformAuditLog.create({
          data: {
            actorUserId: adminId,
            actorEmail,
            action: 'platform.plan.updated',
            resourceType: 'plan',
            resourceId: tier,
            before: {
              name: before.name,
              monthlyUsd: before.monthlyUsd === null ? null : Number(before.monthlyUsd),
            } as never,
            after: body as never,
            ip: request.ip,
          },
        });

        return {
          tier: updated.tier,
          name: updated.name,
          limits: updated.limits,
          monthlyUsd: updated.monthlyUsd === null ? null : Number(updated.monthlyUsd),
          isPublic: updated.isPublic,
        };
      });
    },
  );

  // =========================================================================
  // 平台统计
  // =========================================================================

  router.get(
    '/admin/stats',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '平台统计',
        description:
          '营收、成本、毛利、租户与用户规模、用量趋势。\n\n' +
          '成本口径：usage_daily.costUsd（按调用时刻的价格表核算）。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          days: z.coerce.number().int().min(1).max(365).default(30),
        }),
        response: {
          200: z.object({
            tenants: z.object({
              total: z.number().int(),
              active: z.number().int(),
              suspended: z.number().int(),
              newInPeriod: z.number().int(),
            }),
            users: z.object({
              total: z.number().int(),
              platformAdmins: z.number().int(),
            }),
            revenue: z.object({
              /** 期间内已支付账单总额 */
              paidUsd: z.number(),
              /** 未支付账单总额（应收） */
              outstandingUsd: z.number(),
            }),
            cost: z.object({
              /** 期间内模型成本 */
              modelCostUsd: z.number(),
              /** 毛利 = 已支付收入 - 成本（粗略，未考虑预付款） */
              grossMarginUsd: z.number(),
              grossMarginPercent: z.number(),
            }),
            usage: z.object({
              tokens: z.number(),
              runs: z.number().int(),
            }),
            series: z.array(
              z.object({
                day: z.string(),
                tokens: z.number(),
                costUsd: z.number(),
              }),
            ),
            topTenantsByCost: z.array(
              z.object({
                tenantId: z.string(),
                name: z.string(),
                costUsd: z.number(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const { days } = request.query;
      const since = new Date(Date.now() - days * 24 * 3600 * 1000);
      /**
       * 今天的起点（UTC）。与 `usage_daily` 的 rollup 口径一致。
       *
       * ⚠️ 平台统计必须把「今天之前的汇总」与「今天的实时事实」相加（P2）。
       * 只查 `usage_daily` 时 `modelCostUsd` 会少算当天用量 ——
       * 而它直接进入 `grossMarginUsd = paidUsd - modelCostUsd`，
       * 结果是**毛利率被系统性高估**（当天用量越大，虚高越多）。
       *
       * 实测：本月 usage_daily 3,434 tokens vs 实际 55,629 tokens（差 52,195），
       * 管理端看到的是实际的 6%。
       */
      const todayStart = new Date();
      todayStart.setUTCHours(0, 0, 0, 0);

      return withBypass(async (tx) => {
        const [
          tenantGroups,
          newTenants,
          userStats,
          invoiceStats,
          usageTotals,
          todayUsageTotals,
          usageSeries,
          costByTenant,
        ] = await Promise.all([
          tx.tenant.groupBy({ by: ['status'], _count: { _all: true } }),
          tx.tenant.count({ where: { createdAt: { gte: since } } }),
          Promise.all([tx.user.count(), tx.user.count({ where: { isPlatformAdmin: true } })]),
          Promise.all([
            tx.invoice.aggregate({
              where: { status: 'PAID', paidAt: { gte: since } },
              _sum: { totalUsd: true },
            }),
            tx.invoice.aggregate({
              where: { status: 'OPEN' },
              _sum: { totalUsd: true },
            }),
          ]),
          tx.usageDaily.aggregate({
            where: { day: { gte: since, lt: todayStart } },
            _sum: { quantity: true, costUsd: true },
          }),
          tx.usageEvent.aggregate({
            // ⚠️ 只取「今天」：近 N 天的事实表包含已被汇总过的历史天，
            //    用 `gte: since` 会把历史天算两遍（实测覆盖率 106% → 虚高）。
            where: { occurredAt: { gte: todayStart } },
            _sum: { quantity: true, costUsd: true },
          }),
          tx.usageDaily.groupBy({
            by: ['day'],
            where: { day: { gte: since, lt: todayStart } },
            _sum: { quantity: true, costUsd: true },
            orderBy: { day: 'asc' },
          }),
          tx.usageDaily.groupBy({
            by: ['tenantId'],
            where: { day: { gte: since } },
            _sum: { costUsd: true },
            orderBy: { _sum: { costUsd: 'desc' } },
            take: 5,
          }),
        ]);

        const totalTenants = tenantGroups.reduce((sum, g) => sum + g._count._all, 0);
        const paidUsd = Number(invoiceStats[0]._sum.totalUsd ?? 0);
        const outstandingUsd = Number(invoiceStats[1]._sum.totalUsd ?? 0);
        /**
         * 模型成本 = 历史天汇总 + 今天的实时事实。
         *
         * 只取 `usageTotals`（历史汇总）会少算当天 ——
         * 而 `grossMarginUsd = paidUsd - modelCostUsd`，
         * 少算成本等于**高估毛利**。
         */
        const modelCostUsd =
          Number(usageTotals._sum.costUsd ?? 0) + Number(todayUsageTotals._sum.costUsd ?? 0);
        const grossMarginUsd = paidUsd - modelCostUsd;

        // 取 top 租户的名字（一次查询，避免 N+1）
        const topIds = costByTenant.map((row) => row.tenantId);
        const names = await tx.tenant.findMany({
          where: { id: { in: topIds } },
          select: { id: true, name: true },
        });
        const nameMap = new Map(names.map((n) => [n.id, n.name]));

        // 运行次数：从 runs 表按天统计
        const runsInPeriod = await tx.run.count({ where: { createdAt: { gte: since } } });

        return {
          tenants: {
            total: totalTenants,
            active: tenantGroups.find((g) => g.status === 'ACTIVE')?._count._all ?? 0,
            suspended: tenantGroups.find((g) => g.status === 'SUSPENDED')?._count._all ?? 0,
            newInPeriod: newTenants,
          },
          users: { total: userStats[0], platformAdmins: userStats[1] },
          revenue: { paidUsd, outstandingUsd },
          cost: {
            modelCostUsd,
            grossMarginUsd,
            grossMarginPercent:
              paidUsd > 0 ? Math.round((grossMarginUsd / paidUsd) * 1000) / 10 : 0,
          },
          usage: {
            // 同上：历史汇总 + 今天实时
            tokens:
              Number(usageTotals._sum.quantity ?? 0) + Number(todayUsageTotals._sum.quantity ?? 0),
            runs: runsInPeriod,
          },
          series: usageSeries.map((row) => ({
            day: row.day.toISOString().slice(0, 10),
            tokens: Number(row._sum.quantity ?? 0),
            costUsd: Number(row._sum.costUsd ?? 0),
          })),
          topTenantsByCost: costByTenant.map((row) => ({
            tenantId: row.tenantId,
            name: nameMap.get(row.tenantId) ?? '（已删除）',
            costUsd: Number(row._sum.costUsd ?? 0),
          })),
        };
      });
    },
  );

  // =========================================================================
  // 跨租户审计
  // =========================================================================

  router.get(
    '/admin/audit-logs',
    {
      preHandler: platformAdminGuards,
      schema: {
        tags: ['admin'],
        summary: '跨租户审计日志',
        description:
          '平台运维用：查看所有租户的审计记录，可按租户过滤。\n\n' +
          '与租户内的 /v1/audit-logs 区别：那个只看自己租户，这个看全部。',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        querystring: z.object({
          tenantId: z.string().optional(),
          action: z.string().max(100).optional(),
          /** 只看平台级操作（platform. 前缀） */
          platformOnly: queryBooleanWithDefault(false),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                tenantId: z.string(),
                tenantName: z.string().nullable(),
                action: z.string(),
                resourceType: z.string(),
                resourceId: z.string().nullable(),
                actorType: z.string(),
                actorUserId: z.string().nullable(),
                actorEmail: z.string().nullable(),
                ip: z.string().nullable(),
                createdAt: z.string().datetime(),
              }),
            ),
            nextCursor: z.string().nullable(),
            total: z.number().int(),
          }),
        },
      },
    },
    async (request) => {
      const { tenantId, action, platformOnly, limit, cursor } = request.query;

      return withBypass(async (tx) =>
        queryMergedAuditLogs(tx, {
          ...(tenantId ? { tenantId } : {}),
          ...(action ? { action } : {}),
          platformOnly,
          limit,
          ...(cursor ? { cursor } : {}),
        }),
      );
    },
  );
};
