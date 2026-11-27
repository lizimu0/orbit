/**
 * 平台管理员校验的纯逻辑（无外部依赖）。
 *
 * 为什么单独拆出来：
 *   守卫本身要 import errors / prisma，链路最终会触发 @orbit/config
 *   的环境变量校验，导致这个安全关键的判断逻辑无法独立测试。
 *
 *   把「该不该放行」的判断抽成纯函数后，可以用任意组合穷举测试，
 *   而 I/O 部分（查库、抛错）留在 platform-admin.ts 里。
 */

export type AdminDenyReason =
  | 'missing_user' // 未认证
  | 'api_key' // 用了 API Key
  | 'tenant_context' // 带了租户上下文
  | 'not_admin'; // 不是平台管理员

export interface AdminCheckInput {
  userId?: string | null;
  apiKeyId?: string | null;
  tenantId?: string | null;
  /** 从数据库读到的 isPlatformAdmin；未查库时传 undefined */
  isPlatformAdmin?: boolean;
}

export interface AdminCheckResult {
  allowed: boolean;
  reason?: AdminDenyReason;
}

/**
 * 判断请求是否可以执行平台管理操作。
 *
 * ── 顺序很重要 ──
 *
 * 1. 先看有没有认证（没有就别查库）
 * 2. 再看是不是 API Key（长期凭据不该有全平台权限）
 * 3. 再看有没有租户上下文（平台操作必须是"无租户"的）
 * 4. 最后才看 isPlatformAdmin
 *
 * 前三步都不需要查库，所以能在 I/O 之前短路。
 */
export function checkPlatformAdmin(input: AdminCheckInput): AdminCheckResult {
  if (!input.userId) {
    return { allowed: false, reason: 'missing_user' };
  }
  if (input.apiKeyId) {
    return { allowed: false, reason: 'api_key' };
  }
  if (input.tenantId) {
    return { allowed: false, reason: 'tenant_context' };
  }
  if (input.isPlatformAdmin !== true) {
    return { allowed: false, reason: 'not_admin' };
  }
  return { allowed: true };
}
