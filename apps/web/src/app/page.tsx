import { Badge, Button } from '@orbit/ui';
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Bot,
  Boxes,
  CheckCircle2,
  Database,
  FileText,
  Gauge,
  KeyRound,
  Lock,
  MessageSquare,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import Link from 'next/link';
import { Logo, LogoLink } from '@/components/logo';
import { SITE } from '@/lib/env';

const CAPABILITIES = [
  {
    icon: Boxes,
    index: '01',
    title: '原生多租户隔离',
    description: '行级安全（RLS）强制隔离租户数据，四级角色权限与邀请流程开箱即用。',
    tag: 'TENANCY / RLS',
  },
  {
    icon: Database,
    index: '02',
    title: '混合检索 RAG 管线',
    description: '文档自动解析、分块与向量嵌入，向量与关键词混合召回并精确回溯引用页码。',
    tag: 'RAG / RETRIEVAL',
  },
  {
    icon: Bot,
    index: '03',
    title: '可回溯的 Agent 图引擎',
    description: '版本化不可变图定义、条件分支与人工审批挂起恢复，每一步执行都有完整轨迹。',
    tag: 'AGENT / RUNTIME',
  },
  {
    icon: Gauge,
    index: '04',
    title: '按调用时刻精准计费',
    description: '实时核算 token 与工具成本，支持月度配额预警、账单预演及自动出账。',
    tag: 'USAGE / BILLING',
  },
  {
    icon: KeyRound,
    index: '05',
    title: '密钥信封加密边界',
    description: 'BYOK 供应商密钥与对外 API Key 全程信封加密及单次揭示，明文永不落库。',
    tag: 'SECURITY / BYOK',
  },
  {
    icon: BookOpen,
    index: '06',
    title: '前后端统一 Zod 契约',
    description: 'API、Worker、SDK 与控制台共享类型契约，减少联调摩擦与运行时漂移。',
    tag: 'CONTRACTS / SDK',
  },
] as const;

const WORKFLOW_STEPS = [
  {
    step: '01',
    title: '沉淀企业知识',
    description: '按项目划分业务边界，拖入 PDF、Markdown 或业务文档，后台异步完成切分与混合索引。',
  },
  {
    step: '02',
    title: '调试并编排智能',
    description: '在对话台验证知识召回与引用质量，随后一键发布带条件判断和人工审批的 Agent 版本。',
  },
  {
    step: '03',
    title: '透明观测与计量',
    description:
      '查看每一次运行的节点耗时、token 消耗与成本明细，通过 API Key 与 Webhook 接入业务系统。',
  },
] as const;

function ProductPreview() {
  return (
    <div className="mx-auto w-full max-w-[1040px] overflow-hidden rounded-[20px] border border-border bg-card shadow-[0_24px_70px_-24px_rgba(25,24,21,0.14)]">
      {/* 窗口顶栏 */}
      <div className="flex items-center justify-between border-b border-border bg-surface/80 px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2">
          <span className="size-2.5 rounded-full bg-border-strong" />
          <span className="size-2.5 rounded-full bg-border-strong" />
          <span className="size-2.5 rounded-full bg-border-strong" />
          <span className="ml-2 rounded-md border border-border bg-card px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            console.orbit / playground
          </span>
        </div>
        <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
          <span className="size-1.5 rounded-full bg-[#1e6b45]" />
          <span>多租户运行时就绪</span>
        </div>
      </div>

      {/* 控制台双栏预览 */}
      <div className="grid text-left md:grid-cols-[200px_1fr_250px]">
        {/* 左栏：导航 */}
        <div className="hidden border-r border-border bg-surface/65 p-3.5 md:block">
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground">
            <span className="size-2 rounded-full bg-accent" />
            <span className="truncate">星尘企业工作区</span>
          </div>
          <div className="space-y-1 text-xs">
            {[
              { label: '概览', active: false },
              { label: '对话调试', active: true },
              { label: '项目', active: false },
              { label: '知识库', active: false },
              { label: 'Agent', active: false },
              { label: '运行记录', active: false },
            ].map((item) => (
              <div
                key={item.label}
                className={
                  item.active
                    ? 'rounded-lg border border-border/80 bg-card px-2.5 py-1.5 font-medium text-foreground shadow-[0_1px_2px_rgba(25,24,21,0.05)]'
                    : 'px-2.5 py-1.5 text-muted-foreground'
                }
              >
                {item.label}
              </div>
            ))}
          </div>
        </div>

        {/* 中栏：带引用的对话 */}
        <div className="flex flex-col justify-between p-5 sm:p-6">
          <div className="space-y-4">
            <div className="flex justify-end">
              <div className="max-w-[85%] rounded-2xl bg-surface px-4 py-2.5 text-xs leading-relaxed text-foreground sm:text-sm">
                企业版客户超过月度 Token 配额后，API 请求会怎么处理？
              </div>
            </div>

            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <span className="grid size-6 place-items-center rounded-md bg-ink text-[#faf9f5]">
                  <Sparkles className="size-3.5 text-accent" aria-hidden="true" />
                </span>
                <span className="text-xs font-medium text-foreground">Orbit 助手</span>
                <Badge variant="outline">smart 路由</Badge>
              </div>
              <p className="text-xs leading-6 text-foreground sm:text-sm">
                当月度用量达到 80% 时系统会发出预警，并可通过 Webhook 推送至业务端。若达到 100%
                硬配额限制，后续模型请求将返回 HTTP 402
                状态码；若为企业自定义密钥（BYOK），则按独立配额策略计费。
              </p>

              {/* 引用溯源卡片 */}
              <div className="rounded-xl border border-border bg-surface/65 p-3">
                <div className="mb-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <FileText className="size-3 text-accent" aria-hidden="true" />
                    计费与配额规范.pdf · 第 4 页
                  </span>
                  <span className="font-mono text-[10px]">相关度 0.94</span>
                </div>
                <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                  “配额拦截在网关层前置校验，防止超额产生不可控账单，同时保留已有 SSE
                  连接的优雅收尾…”
                </p>
              </div>
            </div>
          </div>

          <div className="mt-5 flex items-center justify-between rounded-xl border border-border bg-background px-3.5 py-2.5 text-xs text-muted-foreground">
            <span>输入问题，结合已选知识库进行问答…</span>
            <span className="rounded-md bg-ink px-2 py-0.5 text-[11px] font-medium text-[#faf9f5]">
              发送
            </span>
          </div>
        </div>

        {/* 右栏：运行轨迹与计量 */}
        <div className="hidden border-l border-border bg-surface/40 p-4 lg:block">
          <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            Execution Trace
          </p>
          <div className="mt-3 space-y-2.5">
            {[
              { name: 'retrieve', detail: '召回 4 片段', time: '64ms' },
              { name: 'condition', detail: '命中置信阈值', time: '2ms' },
              { name: 'llm.smart', detail: '输出 186 tokens', time: '840ms' },
            ].map((step) => (
              <div
                key={step.name}
                className="rounded-lg border border-border bg-card p-2.5 shadow-[0_1px_2px_rgba(25,24,21,0.02)]"
              >
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-foreground">
                    <CheckCircle2 className="size-3 text-[#1e6b45]" aria-hidden="true" />
                    {step.name}
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">{step.time}</span>
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">{step.detail}</p>
              </div>
            ))}
          </div>
          <div className="mt-4 border-t border-border pt-3 text-xs">
            <div className="flex items-center justify-between text-muted-foreground">
              <span>本次成本</span>
              <span className="font-mono tabular-nums text-foreground">$0.0014</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function HomePage() {
  return (
    <div className="min-h-dvh bg-background text-foreground">
      {/* 顶部导航 */}
      <header className="sticky top-0 z-40 border-b border-border/80 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-16 w-full max-w-[1200px] items-center justify-between px-5 sm:px-8">
          <LogoLink />

          <nav
            className="hidden items-center gap-7 text-sm text-muted-foreground md:flex"
            aria-label="首页导航"
          >
            <a href="#platform" className="transition-colors hover:text-foreground">
              平台能力
            </a>
            <a href="#workflow" className="transition-colors hover:text-foreground">
              工作方式
            </a>
            <a href="#security" className="transition-colors hover:text-foreground">
              安全治理
            </a>
            <a
              href={SITE.docsUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
            >
              文档
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" asChild>
              <Link href="/login">登录</Link>
            </Button>
            <Button size="sm" asChild>
              <Link href="/register">
                免费开始
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </div>
      </header>

      <main>
        {/* Hero */}
        <section className="px-5 pb-16 pt-14 sm:px-8 sm:pb-24 sm:pt-20">
          <div className="mx-auto max-w-[1200px] text-center">
            <div className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3.5 py-1 text-xs text-muted-foreground shadow-[0_1px_2px_rgba(25,24,21,0.03)]">
              <span className="size-1.5 rounded-full bg-accent" />
              <span>多租户 · 模型网关 · RAG 检索 · Agent 运行时</span>
            </div>

            <h1 className="mx-auto mt-7 max-w-4xl font-serif text-[clamp(2.35rem,5.2vw,4.25rem)] font-medium leading-[1.12] tracking-[-0.025em] text-foreground">
              把知识、模型与 Agent，
              <span className="block text-accent">收进同一个清醒的控制台。</span>
            </h1>

            <p className="mx-auto mt-6 max-w-2xl text-base leading-8 text-muted-foreground sm:text-lg">
              Orbit 为企业级 AI 应用提供完整的多租户底座。从文档入库检索、Agent
              版本化编排到每笔调用成本核算，开箱即用，无需重复搭建基础设施。
            </p>

            <div className="mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Button size="lg" className="w-full sm:w-auto" asChild>
                <Link href="/register">
                  创建团队空间
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              </Button>
              <Button variant="outline" size="lg" className="w-full sm:w-auto" asChild>
                <Link href="/playground">
                  <MessageSquare className="size-4 text-accent" aria-hidden="true" />
                  进入对话调试台
                </Link>
              </Button>
            </div>

            <div className="mt-14 sm:mt-16">
              <ProductPreview />
            </div>
          </div>
        </section>

        {/* 平台能力 */}
        <section id="platform" className="border-y border-border bg-surface py-20 sm:py-24">
          <div className="mx-auto max-w-[1200px] px-5 sm:px-8">
            <div className="max-w-2xl">
              <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-accent">
                Platform Architecture
              </p>
              <h2 className="mt-3 font-serif text-3xl font-medium leading-tight tracking-[-0.02em] sm:text-4xl">
                少一点脚手架拼装，多一点业务创造。
              </h2>
              <p className="mt-4 text-sm leading-7 text-muted-foreground sm:text-base">
                从第一份文档进入知识库，到最后一次模型调用计入月度账单，所有关键环节在同一套租户权限边界内自然协作。
              </p>
            </div>

            <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {CAPABILITIES.map((item) => (
                <article
                  key={item.title}
                  className="flex flex-col justify-between rounded-card border border-border bg-card p-6 shadow-[0_1px_2px_rgba(25,24,21,0.03)] transition-all duration-150 hover:border-border-strong hover:shadow-[0_8px_24px_-12px_rgba(25,24,21,0.1)]"
                >
                  <div>
                    <div className="flex items-center justify-between">
                      <span className="grid size-10 place-items-center rounded-xl border border-border bg-surface text-foreground">
                        <item.icon className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />
                      </span>
                      <span className="font-mono text-[11px] text-muted-foreground/70">
                        {item.index}
                      </span>
                    </div>
                    <h3 className="mt-5 text-base font-semibold tracking-[-0.015em] text-foreground">
                      {item.title}
                    </h3>
                    <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                      {item.description}
                    </p>
                  </div>
                  <p className="mt-6 font-mono text-[10px] tracking-[0.12em] text-muted-foreground/75">
                    {item.tag}
                  </p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* 工作方式 */}
        <section id="workflow" className="py-20 sm:py-24">
          <div className="mx-auto max-w-[1200px] px-5 sm:px-8">
            <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
              <div className="max-w-xl">
                <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                  Workflow
                </p>
                <h2 className="mt-3 font-serif text-3xl font-medium leading-tight tracking-[-0.02em] sm:text-4xl">
                  从文档到生产级 Agent，三步走完。
                </h2>
              </div>
              <p className="max-w-md text-sm leading-relaxed text-muted-foreground">
                每个项目拥有独立的知识库与流程版本，清晰可测，随时向团队成员或外部 API 开放。
              </p>
            </div>

            <ol className="mt-12 grid gap-4 md:grid-cols-3">
              {WORKFLOW_STEPS.map((item) => (
                <li
                  key={item.step}
                  className="rounded-card border border-border bg-card p-6 shadow-[0_1px_2px_rgba(25,24,21,0.03)]"
                >
                  <span className="inline-flex rounded-full bg-brand-50 px-2.5 py-0.5 font-mono text-xs font-medium text-brand-700">
                    Step {item.step}
                  </span>
                  <h3 className="mt-4 text-lg font-semibold tracking-[-0.015em]">{item.title}</h3>
                  <p className="mt-2.5 text-sm leading-7 text-muted-foreground">
                    {item.description}
                  </p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* 安全治理与 CTA */}
        <section id="security" className="px-5 pb-20 sm:px-8 sm:pb-24">
          <div className="mx-auto max-w-[1200px] overflow-hidden rounded-[22px] bg-ink px-7 py-12 text-[#faf9f5] sm:px-12 sm:py-14">
            <div className="flex flex-col justify-between gap-8 lg:flex-row lg:items-center">
              <div className="max-w-2xl">
                <div className="inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.14em] text-brand-300">
                  <ShieldCheck className="size-4" aria-hidden="true" />
                  <span>Security & Compliance</span>
                </div>
                <h2 className="mt-4 font-serif text-3xl font-medium leading-tight tracking-[-0.02em] sm:text-4xl">
                  给业务加上智能，不必给数据风险留后门。
                </h2>
                <p className="mt-4 text-sm leading-7 text-[#faf9f5]/75">
                  全表 FORCE RLS 多租户强隔离、Argon2id 密码与 JWT 轮换会话、不可变合规审计日志及
                  CSV 安全导出，从第一天起作为系统底座内建其中。
                </p>
                <div className="mt-6 flex flex-wrap gap-x-6 gap-y-2 text-xs text-[#faf9f5]/70">
                  <span className="inline-flex items-center gap-1.5">
                    <Lock className="size-3.5 text-brand-300" aria-hidden="true" />
                    信封加密 BYOK
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="size-3.5 text-brand-300" aria-hidden="true" />
                    不可变审计日志
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="size-3.5 text-brand-300" aria-hidden="true" />
                    SSRF 防护与配额熔断
                  </span>
                </div>
              </div>

              <div className="flex shrink-0 flex-col gap-3 sm:flex-row lg:flex-col">
                <Button variant="accent" size="lg" asChild>
                  <Link href="/register">
                    立即创建工作空间
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Link>
                </Button>
                <Button
                  variant="ghost"
                  size="lg"
                  className="text-[#faf9f5]/85 hover:bg-white/10 hover:text-[#faf9f5]"
                  asChild
                >
                  <Link href="/login">已有账号，前往登录</Link>
                </Button>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-border bg-surface/60 px-5 py-8 sm:px-8">
        <div className="mx-auto flex max-w-[1200px] flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <Logo size="sm" />
            <span className="h-3.5 w-px bg-border-strong" />
            <p className="text-xs text-muted-foreground">AI 原生 SaaS 平台</p>
          </div>
          <div className="flex items-center gap-6 text-xs text-muted-foreground">
            <span>© {new Date().getFullYear()} Orbit</span>
            <a
              href={SITE.docsUrl}
              target="_blank"
              rel="noreferrer"
              className="transition-colors hover:text-foreground"
            >
              开发文档
            </a>
            <Link href="/login" className="transition-colors hover:text-foreground">
              登录
            </Link>
            <Link href="/register" className="transition-colors hover:text-foreground">
              注册
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
