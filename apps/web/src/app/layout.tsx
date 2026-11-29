import { ToastProvider } from '@orbit/ui';
import type { Metadata } from 'next';
import { Inter, JetBrains_Mono, Newsreader } from 'next/font/google';
import type { ReactNode } from 'react';
import './globals.css';

/**
 * 设计系统的字体栈声明了 Inter / Newsreader / JetBrains Mono，
 * 但此前没有任何地方真正加载它们 —— 实际渲染完全落到系统字体，
 * 数字（font-mono 统计）与 serif 标题在各设备上形态不一。
 *
 * 只取 latin 子集：中文刻意留给 PingFang SC / Noto Serif SC 等本地字体，
 * 不为 CJK 字体付出数 MB 的下载成本。
 */
const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' });
const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});
const newsreader = Newsreader({
  subsets: ['latin'],
  variable: '--font-newsreader',
  display: 'swap',
});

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
    <html
      lang="zh-CN"
      className={`${inter.variable} ${jetbrainsMono.variable} ${newsreader.variable}`}
    >
      <body className="min-h-dvh bg-background font-sans text-foreground antialiased">
        <ToastProvider>{children}</ToastProvider>
      </body>
    </html>
  );
}
