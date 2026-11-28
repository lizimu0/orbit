import { cookies } from 'next/headers';
import type { DashboardSession } from './api-types';
import { normalizeMeResponse } from './api-types';
import { API_BASE_URL } from './env';
import { resolveWorkspace, WORKSPACE_COOKIE } from './workspace';

/**
 * 服务端读取当前登录用户（RSC / layout 用）。
 *
 * - 把浏览器 cookie 原样转发给后端，后端凭 orbit_at / orbit_rt 解析身份
 * - 任何失败（未登录 / 后端未启动 / 响应异常）都返回 null，由 UI 降级展示，
 *   不让一个后端故障把整页打成 500
 */
export async function getMe(): Promise<DashboardSession | null> {
  const result = await getSessionWithReason();
  return result.session;
}

/**
 * getMe 的带原因版本。
 *
 * ── 为什么需要区分原因 ──
 *
 * `getMe()` 把三种完全不同的情况都压成 `null`：
 *   1. **真的没登录**（没有 cookie） → 该跳登录页
 *   2. **access token 过期但 refresh 仍有效**（401，但 orbit_rt 还在）
 *      → **不该跳走**，客户端还能用它换新 token
 *   3. 后端不可达 / 5xx → 既不是登录问题也不是权限问题
 *
 * 早期调用方（如 /admin 布局）一律 `redirect('/login')`，
 * 于是第 2 种情况——**只是访问令牌过期**——会被当成未登录踢出，
 * 用户明明可以静默续期，却被要求重新登录。
 *
 * 返回 `unauthenticated` 时才是真的该跳登录；
 * `expired` 时应交给客户端 api-client 去续期（它会用 refresh cookie 换新 token）。
 */
export type SessionFailureReason = 'unauthorized' | 'expired' | 'unavailable';

export interface SessionResult {
  session: DashboardSession | null;
  reason: SessionFailureReason | null;
}

export async function getSessionWithReason(): Promise<SessionResult> {
  const cookieStore = await cookies();
  const cookieHeader = cookieStore
    .getAll()
    .filter((cookie) => cookie.name !== WORKSPACE_COOKIE)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');

  const hasRefreshToken = cookieStore
    .getAll()
    .some((cookie) => cookie.name === 'orbit_rt' && cookie.value.length > 0);

  if (!cookieHeader) return { session: null, reason: 'unauthorized' };

  try {
    const response = await fetch(`${API_BASE_URL}/v1/auth/me`, {
      headers: { accept: 'application/json', cookie: cookieHeader },
      cache: 'no-store',
    });

    if (response.status === 401) {
      // 401 但还握着 refresh token → 只是 access 过期，可续期
      return {
        session: null,
        reason: hasRefreshToken ? 'expired' : 'unauthorized',
      };
    }

    if (!response.ok) {
      // 5xx 等：不是身份问题，别断言"未登录"
      return { session: null, reason: 'unavailable' };
    }

    const payload: unknown = await response.json();
    const session = normalizeMeResponse(payload);
    if (!session) return { session: null, reason: 'unavailable' };

    const activeTenantId = resolveWorkspace(session, cookieStore.get(WORKSPACE_COOKIE)?.value);
    return { session: { ...session, activeTenantId }, reason: null };
  } catch {
    // 后端不可达：返回 null，页面继续渲染骨架/占位
    return { session: null, reason: 'unavailable' };
  }
}
