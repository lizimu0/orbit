import type { ReactNode } from 'react';
import { LogoLink } from '@/components/logo';

/** 认证页外壳：居中卡片 + 顶部品牌，登录/注册共用 */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-surface">
      <header className="flex h-16 items-center px-6">
        <LogoLink />
      </header>
      <main className="flex flex-1 items-center justify-center px-4 pb-16">
        <div className="w-full max-w-sm">{children}</div>
      </main>
    </div>
  );
}
