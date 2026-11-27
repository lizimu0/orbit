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
  const cookieStore = await cookies();
  const cookieHeader = cookieStore
    .getAll()
    .filter((cookie) => cookie.name !== WORKSPACE_COOKIE)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');

  if (!cookieHeader) return null;

  try {
    const response = await fetch(`${API_BASE_URL}/v1/auth/me`, {
      headers: { accept: 'application/json', cookie: cookieHeader },
      cache: 'no-store',
    });
    if (!response.ok) return null;

    const payload: unknown = await response.json();
    const session = normalizeMeResponse(payload);
    if (!session) return null;
    const activeTenantId = resolveWorkspace(session, cookieStore.get(WORKSPACE_COOKIE)?.value);
    return { ...session, activeTenantId };
  } catch {
    // 后端不可达：返回 null，页面继续渲染骨架/占位
    return null;
  }
}
