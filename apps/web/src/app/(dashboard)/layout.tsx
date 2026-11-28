import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { SessionRefreshing } from '@/components/admin/session-refreshing';
import { DashboardShell } from '@/components/dashboard/dashboard-shell';
import { WorkspaceQueryProvider } from '@/components/providers';
import { getSessionWithReason } from '@/lib/session-reason';

export const metadata: Metadata = {
  title: {
    default: '控制台',
    template: '%s · Orbit',
  },
};

/**
 * 服务端核对身份与可用工作区，查询缓存以用户和选中工作区为范围。
 *
 * ⚠️ **必须区分「未登录」与「access 过期」（P1-11）。**
 *
 *   早期用 `getMe()`（失败一律返回 null）：
 *   access token 15 分钟过期后刷新页面 → session = null
 *   → `activeTenantId` 也丢了 → 客户端续期后请求**不带 X-Tenant-Id**
 *   → 多租户用户从工作区 B 静默读写到默认工作区 A。
 *
 *   这是最危险的一类缺陷：**没有报错、数据看起来正常，但作用在了错误的租户上**。
 *
 *   现在 `expired` 时渲染 SessionRefreshing（客户端用 refresh cookie 换新 token
 *   再 reload），会话恢复后服务端重新拿到完整 session 与 activeTenantId。
 */
export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const { session, reason } = await getSessionWithReason();

  if (!session && reason === 'expired') {
    return <SessionRefreshing />;
  }

  const cacheKey = JSON.stringify([session?.user.id, session?.activeTenantId]);

  return (
    <WorkspaceQueryProvider key={cacheKey}>
      <DashboardShell session={session}>{children}</DashboardShell>
    </WorkspaceQueryProvider>
  );
}
