import { Bot, Database, ShieldCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import { LogoLink } from '@/components/logo';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-dvh bg-background text-foreground lg:grid-cols-[0.95fr_1.05fr]">
      {/* 左侧暖亚麻品牌陈述区 */}
      <aside className="hidden flex-col justify-between border-r border-border bg-surface p-10 lg:flex xl:p-14">
        <LogoLink />

        <div className="max-w-md space-y-6">
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-accent">
            Welcome to Orbit
          </p>
          <h1 className="font-serif text-4xl font-medium leading-[1.18] tracking-[-0.02em] text-foreground xl:text-[42px]">
            让企业知识与 Agent，进入秩序井然的运行轨道。
          </h1>
          <p className="text-sm leading-7 text-muted-foreground">
            把多租户隔离、文档检索、流式对话与用量账单放进同一座工作台，每一次智能调用都清晰可见、可控可计量。
          </p>

          <ul className="space-y-3 pt-2">
            {[
              { icon: Database, text: '文档上传自动切片嵌入，对话自带页码溯源' },
              { icon: Bot, text: '不可变版本化 Agent 图编排，支持人工审批挂起' },
              { icon: ShieldCheck, text: '全链路安全审计与行级多租户隔离保护' },
            ].map((item) => (
              <li key={item.text} className="flex items-start gap-3 text-sm text-foreground/85">
                <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border border-border bg-card text-accent">
                  <item.icon className="size-3.5" aria-hidden="true" />
                </span>
                <span className="leading-relaxed">{item.text}</span>
              </li>
            ))}
          </ul>
        </div>

        <p className="text-xs text-muted-foreground">
          © {new Date().getFullYear()} Orbit · 加密传输 · 多租户隔离
        </p>
      </aside>

      {/* 右侧表单区 */}
      <main className="flex min-h-dvh flex-col">
        <header className="flex h-16 items-center px-5 lg:hidden">
          <LogoLink size="sm" />
        </header>

        <div className="flex flex-1 items-center justify-center px-5 py-8 sm:px-8">
          <div className="editorial-enter w-full max-w-[400px]">{children}</div>
        </div>

        <footer className="flex items-center justify-center gap-1.5 px-5 pb-6 text-xs text-muted-foreground lg:hidden">
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          <span>加密传输 · 安全会话 · 多租户隔离</span>
        </footer>
      </main>
    </div>
  );
}
