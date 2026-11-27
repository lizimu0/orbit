import type { DashboardSession } from './api-types';

export const WORKSPACE_COOKIE = 'orbit_workspace';

export function resolveWorkspace(session: DashboardSession, preference?: string): string | null {
  if (preference) {
    try {
      const saved: unknown = JSON.parse(preference);
      if (Array.isArray(saved) && saved[0] === session.user.id && typeof saved[1] === 'string') {
        const tenantId = saved[1];
        if (session.tenants.some((tenant) => tenant.id === tenantId)) return tenantId;
      }
    } catch {
      // Cookie 可能已损坏，使用后端返回的当前工作区。
    }
  }
  return session.activeTenantId;
}

export function saveWorkspace(userId: string, tenantId: string): void {
  const value = encodeURIComponent(JSON.stringify([userId, tenantId]));
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  // biome-ignore lint/suspicious/noDocumentCookie: 重载前同步保存偏好，兼容现有浏览器。
  document.cookie = `${WORKSPACE_COOKIE}=${value}; Path=/; SameSite=Lax${secure}`;
}
