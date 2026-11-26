import { Badge, Button, cn } from '@orbit/ui';
import { ArrowRight, BookOpen, Bot, Boxes, Database, Gauge, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { LogoLink } from '@/components/logo';
import { SITE } from '@/lib/env';

const HIGHLIGHTS = [
  {
    icon: Boxes,
    title: '多租户开箱即用',
    description: '租户隔离、成员角色、配额与计费模型一次接入，不用重复造轮子。',
  },
  {
    icon: Bot,
    title: 'Agent 运行时',
    description: '版本化的图编排与可复现执行，每一步输入输出都可回溯。',
  },
  {
    icon: Database,
    title: 'RAG 知识库',
    description: '切分、嵌入、混合检索与引用回链，文档更新自动增量重嵌入。',
  },
  {
    icon: Gauge,
    title: '用量与成本可见',
    description: '按租户与项目维度统计 token、调用与成本，预算超限提前告警。',
  },
  {
    icon: ShieldCheck,
    title: '密钥不出边界',
    description: 'BYO 供应商密钥信封加密存储，明文永不落库、不写日志。',
  },
  {
    icon: BookOpen,
    title: '契约优先',
    description: '前后端共享 Zod 契约，接口变更在编译期就能发现。',
  },
] as const;

export default function HomePage() {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-40 border-b border-border/70 bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between px-6">
          <LogoLink />
          <nav className="flex items-center gap-2">
            <Button variant="ghost" size="sm" asChild>
              <Link href="/login">登录</Link>
            </Button>
            <Button size="sm" asChild>
              <Link href="/register">免费开始</Link>
            </Button>
          </nav>
        </div>
      </header>

      <main className="flex-1">
        <section className="relative overflow-hidden border-b border-border/70">
          {/* 背景光晕：纯 CSS，不引图片资源 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 -top-40 mx-auto h-80 max-w-3xl rounded-full bg-brand-100/60 blur-3xl"
          />
          <div className="relative mx-auto w-full max-w-6xl px-6 py-20 sm:py-28">
            <div className="mx-auto max-w-3xl text-center">
              <Badge variant="default" className="mb-5">
                AI 原生 · 多租户 · 可计量
              </Badge>
              <h1 className="text-4xl font-semibold leading-tight tracking-tight sm:text-5xl">
                把 AI 能力接进你的产品，
                <span className="text-brand-600">而不是从零搭一遍</span>
              </h1>
              <p className="mx-auto mt-5 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
                Orbit 把模型网关、RAG 知识库、Agent 运行时和用量计费收敛成一套 API，
                团队专注业务逻辑，基础设施交给平台。
              </p>
              <div className="mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row">
                <Button size="lg" asChild>
                  <Link href="/register">
                    免费开始
                    <ArrowRight aria-hidden="true" />
                  </Link>
                </Button>
                <Button size="lg" variant="outline" asChild>
                  <a href={SITE.docsUrl} target="_blank" rel="noreferrer">
                    查看文档
                  </a>
                </Button>
              </div>
              <p className="mt-4 text-xs text-muted-foreground">
                无需信用卡 · 5 分钟接入第一个 Agent
              </p>
            </div>
          </div>
        </section>

        <section className="mx-auto w-full max-w-6xl px-6 py-16 sm:py-20">
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {HIGHLIGHTS.map((item) => (
              <div
                key={item.title}
                className="rounded-card border border-border bg-background p-5 transition-colors hover:border-brand-200"
              >
                <span className="grid size-9 place-items-center rounded-lg bg-brand-50 text-brand-600">
                  <item.icon className="size-4" aria-hidden="true" />
                </span>
                <h2 className="mt-3 text-sm font-semibold">{item.title}</h2>
                <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                  {item.description}
                </p>
              </div>
            ))}
          </div>
        </section>
      </main>

      <footer className="border-t border-border/70">
        <div
          className={cn(
            'mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-3',
            'px-6 py-6 text-xs text-muted-foreground sm:flex-row',
          )}
        >
          <p>
            © {new Date().getFullYear()} Orbit · {SITE.tagline}
          </p>
          <div className="flex items-center gap-4">
            <a
              href={SITE.docsUrl}
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground"
            >
              文档
            </a>
            <Link href="/login" className="hover:text-foreground">
              登录
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
