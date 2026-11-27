import { withTenant } from '@orbit/db';
import type { FastifyRequest } from 'fastify';

/**
 * 惰性引入 logger。
 *
 * 顶层 import 会在模块加载时触发 @orbit/config 的 getEnv() 校验，
 * 使得纯函数 sanitizeForAudit 无法在无 env 的测试环境使用。
 * 脱敏逻辑是安全关键，必须能被独立测试。
 */
async function getLogger(): Promise<typeof import('./logger.js').logger> {
  const { logger } = await import('./logger.js');
  return logger;
}

/**
 * 审计日志写入。
 *
 * ── 为什么需要这一层 ──
 *
 * audit_logs 表建了很久，但此前**只有账单生成在写**。
 * 登录、密钥创建/吊销、Webhook 变更、租户设置 —— 这些合规审计最需要
 * 记录的操作全部没写。表是空的，审计功能形同虚设。
 *
 * ── 三条设计原则 ──
 *
 * 1. **审计失败不能影响业务**
 *    记录审计是旁路。如果因为审计写失败就让用户的登录/创建密钥失败，
 *    那是本末倒置。所以这里吞掉异常，只记日志。
 *
 *    ⚠️ 代价：极端情况下（DB 整体故障）可能丢失审计记录。
 *    这是有意识的取舍——可用性优先。若要强一致，应改为
 *    「业务事务内写审计」，但那会让审计失败阻断业务。
 *
 * 2. **在业务事务内写**
 *    对于「操作成功后必须留下痕迹」的场景（如创建密钥），
 *    传入 tx 让审计与业务同生共死。见 recordAuditInTx。
 *
 * 3. **不记录敏感值**
 *    before/after 里绝不能出现明文密钥、密码、token。
 *    调用方负责脱敏；这里提供 sanitize 辅助。
 */

/** 已定义的审计动作名。新增时加到这里，便于统一检索与文档化。 */
export const AUDIT_ACTIONS = {
  // 认证
  AUTH_LOGIN_SUCCEEDED: 'auth.login.succeeded',
  AUTH_LOGIN_FAILED: 'auth.login.failed',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_REGISTERED: 'auth.registered',
  AUTH_REFRESH_REUSED: 'auth.refresh.reused',

  // 凭证
  API_KEY_CREATED: 'api_key.created',
  API_KEY_REVOKED: 'api_key.revoked',

  // Webhook
  WEBHOOK_CREATED: 'webhook.created',
  WEBHOOK_UPDATED: 'webhook.updated',
  WEBHOOK_DELETED: 'webhook.deleted',

  // 租户与成员
  TENANT_CREATED: 'tenant.created',
  TENANT_UPDATED: 'tenant.updated',
  MEMBER_INVITED: 'member.invited',
  MEMBER_JOINED: 'member.joined',
  MEMBER_ROLE_CHANGED: 'member.role_changed',
  MEMBER_REMOVED: 'member.removed',

  // 计费
  INVOICE_GENERATED: 'invoice.generated',
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

/**
 * 需要脱敏的字段名。
 *
 * ⚠️ 比较前会先去掉下划线与连字符，所以 `access_token` / `access-token`
 * 都会归一化成 `accesstoken` 再匹配。早期版本只做小写比较，
 * 导致 `access_token` 这类 snake_case 字段漏网——这是真实的安全缺口。
 */
const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'passwordconfirmation',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'secret',
  'secretcipher',
  'keyhash',
  'apikey',
  'authorization',
  'masterencryptionkey',
  'privatekey',
  'clientsecret',
]);

/**
 * 递归脱敏：把对象里的敏感字段替换成占位符。
 *
 * 为什么必须做：审计日志会被长期保留且常被导出给第三方审计。
 * 一处疏忽（比如把整个 request.body 记进去）就会把明文密钥永久留在库里。
 */
export function sanitizeForAudit(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[深度超限]';
  if (value === null || value === undefined) return value;

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeForAudit(item, depth + 1));
  }

  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // 归一化：小写 + 去下划线/连字符，让 snake_case 与 camelCase 都能匹配
      const normalized = key.toLowerCase().replace(/[_-]/g, '');
      output[key] = SENSITIVE_KEYS.has(normalized) ? '[已脱敏]' : sanitizeForAudit(item, depth + 1);
    }
    return output;
  }

  // 避免超长字符串撑爆审计表
  if (typeof value === 'string' && value.length > 500) {
    return `${value.slice(0, 500)}…（截断）`;
  }

  return value;
}

export interface AuditContext {
  tenantId: string;
  action: AuditAction | string;
  resourceType: string;
  resourceId?: string | null;
  actorType?: 'user' | 'system' | 'api_key';
  actorUserId?: string | null;
  before?: unknown;
  after?: unknown;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * 写审计（独立事务，失败不影响业务）。
 *
 * 适用于「操作已完成，补记一笔」的场景。
 */
export async function recordAudit(context: AuditContext): Promise<void> {
  try {
    await withTenant(context.tenantId, async (tx) => {
      await tx.auditLog.create({
        data: {
          tenantId: context.tenantId,
          actorType: context.actorType ?? 'user',
          ...(context.actorUserId ? { actorUserId: context.actorUserId } : {}),
          action: context.action,
          resourceType: context.resourceType,
          ...(context.resourceId ? { resourceId: context.resourceId } : {}),
          ...(context.before !== undefined
            ? { before: sanitizeForAudit(context.before) as never }
            : {}),
          ...(context.after !== undefined
            ? { after: sanitizeForAudit(context.after) as never }
            : {}),
          ...(context.ip ? { ip: context.ip } : {}),
          ...(context.userAgent ? { userAgent: context.userAgent.slice(0, 500) } : {}),
        },
      });
    });
  } catch (error) {
    // 旁路失败不阻断业务。
    // 这里用动态 import：logger 依赖 env 校验，不能让审计模块在加载期就要求完整环境。
    try {
      const logger = await getLogger();
      logger.error(
        {
          err: error instanceof Error ? error.message : String(error),
          action: context.action,
          tenantId: context.tenantId,
        },
        '写审计日志失败（已忽略，不影响业务）',
      );
    } catch {
      // 连 logger 都拿不到时静默——不能在错误处理里再抛错
    }
  }
}

/**
 * 写「登录失败」这类**尚不确定租户**的审计。
 *
 * ── 一个必须遵守的约束 ──
 *
 *   audit_logs.tenant_id 是 NOT NULL 且有外键指向 tenants。
 *   所以**不能**用空字符串或伪造 id 表示「系统事件」——那会直接外键违约。
 *   （初版就是这么写的，属于想当然。）
 *
 * ── 实际做法 ──
 *
 *   1. 如果知道用户 id（邮箱存在但密码错），查该用户所属租户，记到那个租户下。
 *   2. 如果邮箱根本不存在，**不写审计**——没有归属，写不了。
 *      这类事件的检测应依赖 IP 维度的限流与监控，不是审计表。
 *
 *   这个限制是 schema 决定的，诚实记录在文档里。
 */
export async function recordLoginFailureAudit(params: {
  userId: string | null;
  tenantId: string | null;
  email: string;
  ip: string | null;
  userAgent: string | null;
}): Promise<void> {
  // 无租户归属 → 无法写（外键约束）。交由限流与监控覆盖。
  if (!params.tenantId) return;

  await recordAudit({
    tenantId: params.tenantId,
    actorType: 'user',
    ...(params.userId ? { actorUserId: params.userId } : {}),
    action: AUDIT_ACTIONS.AUTH_LOGIN_FAILED,
    resourceType: 'session',
    // 只记邮箱，**绝不记密码**
    after: { email: params.email, reason: 'invalid_credentials' },
    ip: params.ip,
    userAgent: params.userAgent,
  });
}

/**
 * 从请求构造审计上下文（自动带上 IP 与 UA）。
 *
 * 为什么不直接用 request.ip：反代后面需要信任 X-Forwarded-For，
 * Fastify 已按 trustProxy 配置处理，这里直接用 request.ip 即可。
 */
export function auditContextFromRequest(
  request: FastifyRequest,
  params: Omit<AuditContext, 'tenantId' | 'ip' | 'userAgent' | 'actorUserId'> & {
    tenantId: string;
    actorUserId?: string | null;
  },
): AuditContext {
  return {
    ...params,
    ip: request.ip,
    userAgent: request.headers['user-agent'] ?? null,
    actorUserId: params.actorUserId ?? request.auth?.userId ?? null,
  };
}
