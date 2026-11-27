import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { DashboardShell } from '@/components/dashboard/dashboard-shell';
import { WorkspaceQueryProvider } from '@/components/providers';
import { getMe } from '@/lib/session';

export const metadata: Metadata = {
  title: {
    default: '控制台',
    template: '%s · Orbit',
  },
};

/** 服务端核对身份与可用工作区，查询缓存以用户和选中工作区为范围。 */
export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const session = await getMe();
  const cacheKey = JSON.stringify([session?.user.id, session?.activeTenantId]);

  return (
    <WorkspaceQueryProvider key={cacheKey}>
      <DashboardShell session={session}>{children}</DashboardShell>
    </WorkspaceQueryProvider>
  );
}
