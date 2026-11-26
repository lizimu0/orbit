import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Providers } from '@/components/providers';
import './globals.css';

export const metadata: Metadata = {
  title: {
    default: 'Orbit — AI 原生 SaaS 平台',
    template: '%s · Orbit',
  },
  description: '多租户、模型网关、RAG 知识库与 Agent 运行时一体化，把 AI 能力接到你的业务里。',
  applicationName: 'Orbit',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="min-h-dvh bg-background font-sans text-foreground antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
