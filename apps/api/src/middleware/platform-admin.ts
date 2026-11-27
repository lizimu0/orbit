import { prisma } from '@orbit/db';
import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { ForbiddenError, UnauthorizedError } from '../lib/errors.js';
import { authenticate } from './auth.js';

/**
 * 平台管理员鉴权。
 *
 * ── 为什么这是管理端最关键的一段代码 ──
 *
 * 管理端要跨租户读写数据（租户列表、用户、账单、统计），
 * 必须使用 `withBypass()` —— 它会关闭 RLS。
 *
 * 也就是说：**过了这道门，就没有数据库层的保护了。**
 * 一旦鉴权有漏洞，攻击者可以读取全平台所有租户的数据。
 *
 * ── 四条设计约束 ──
 *
 * 1. **每次从数据库读 isPlatformAdmin，不信任 token 里的声明**
 *    JWT 一旦签发就有效到过期。如果管理员权限被撤销，
 *    信任 token 会让被撤销的人继续拥有全平台权限。
 *
 * 2. **必须是真实用户会话（JWT），不接受 API Key**
 *    API Key 是给机器用的、可长期有效的凭据。
 *    让 API Key 获得平台管理权限，等于把最高权限做成了一把长期不过期的钥匙。
 *    运维操作必须由人执行。
 *
 * 3. **不能有「租户上下文」**
 *    如果请求里带了 tenantId，说明它本来是为某个租户服务的。
 *    用它做跨租户操作会让审计记录混乱（分不清是租户操作还是平台操作）。
 *
 * 4. **所有管理端操作必须写审计**
 *    因为绕过了 RLS，事后追责只能靠审计日志。
 */

/** 从数据库读取并校验平台管理员身份 */
async function loadPlatformAdmin(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { isPlatformAdmin: true },
  });
  return user?.isPlatformAdmin === true;
}

/**
 * 平台管理员守卫。
 *
 * 用法：`preHandler: [authenticate, requirePlatformAdmin]`
 * 顺序不能反 —— authenticate 先填充 request.auth。
 */
export const requirePlatformAdmin: preHandlerHookHandler = async (request: FastifyRequest) => {
  const userId = request.auth?.userId;
  if (!userId) {
    throw new UnauthorizedError('需要登录', { reason: 'missing_token' });
  }

  // 先做**不需要查库**的前置检查（API Key / 租户上下文）
  //
  // ⚠️ 这里不能复用 checkPlatformAdmin —— 它同时检查 isPlatformAdmin，
  //    而此刻还没查库，传 undefined 会被判为 not_admin，
  //    导致**所有请求在查验身份之前就被拒**（真实踩过的 bug：管理端全 403）。
  //
  //    所以前置检查只做「形态判断」，管理员身份放到后面单独查。
  //
  // 关于租户上下文：检查的是 `request.tenantId`（resolveTenant 显式解析的值），
  // 不是 JWT 里的 `tid` —— 后者是身份的一部分，登录后必然存在。
  if (request.auth?.apiKeyId) {
    throw new ForbiddenError('平台管理操作必须使用用户会话，不能使用 API Key', {
      reason: 'api_key_not_allowed',
    });
  }

  if (request.tenantId) {
    throw new ForbiddenError('平台管理接口不接受租户上下文', {
      reason: 'tenant_context_not_allowed',
    });
  }

  // 约束 1：每次查库，不信任 token（权限撤销必须立即生效）
  const isAdmin = await loadPlatformAdmin(userId);
  if (!isAdmin) {
    throw new ForbiddenError('需要平台管理员权限', { reason: 'not_platform_admin' });
  }
};

/**
 * 便捷组合：认证 + 平台管理员校验。
 *
 * 用它而不是分开写，避免有人漏掉 authenticate 导致
 * `request.auth` 为 undefined 时被误判。
 */
export const platformAdminGuards: preHandlerHookHandler[] = [authenticate, requirePlatformAdmin];

/**
 * 取当前操作者 id（管理端审计用）。
 *
 * 管理端接口在守卫之后调用，此时 auth 必定存在。
 */
export function requireAdminUserId(request: FastifyRequest): string {
  const userId = request.auth?.userId;
  if (!userId) throw new UnauthorizedError('需要登录');
  return userId;
}
