import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { DashboardShell } from '@/components/dashboard/dashboard-shell';
import { getMe } from '@/lib/session';

export const metadata: Metadata = {
  title: {
    default: '控制台',
    template: '%s · Orbit',
  },
};

/** 控制台布局：服务端取一次身份用于展示；取不到也不阻断渲染（middleware 已兜住未登录） */
export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const user = await getMe();

  return <DashboardShell user={user}>{children}</DashboardShell>;
}
