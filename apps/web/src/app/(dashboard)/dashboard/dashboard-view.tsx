'use client';

import { Badge, Button, Card, CardContent, CardHeader, CardTitle, cn, Skeleton } from '@orbit/ui';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Database,
  FolderKanban,
  ListChecks,
  MessageSquare,
  RefreshCw,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { MiniBarChart } from '@/components/charts/mini-bar-chart';
import { PageHeader } from '@/components/page-header';
import { listAgents, listRuns, type RunSummary } from '@/lib/agent-api';
import { apiClient } from '@/lib/api-client';
import { normalizeProjectList } from '@/lib/api-types';
import { getUsageSummary, type UsageSummary } from '@/lib/billing-api';
import { formatCompact, formatDateTime, formatUsd } from '@/lib/format';
import { listKnowledgeBases } from '@/lib/knowledge-api';

interface OverviewData {
  isDemo: boolean;
  usage: UsageSummary;
  runs: RunSummary[];
  counts: {
    projects: number;
    knowledgeBases: number;
    agents: number;
  };
}

const DEMO_OVERVIEW: OverviewData = {
  isDemo: true,
  usage: {
    periodStart: '2026-11-01T00:00:00.000Z',
    periodEnd: '2026-11-30T23:59:59.000Z',
    tokensUsed: 1_284_600,
    runsUsed: 3_412,
    costUsd: 42.87,
    quota: {
      llmTokensPerMonth: 5_000_000,
      runsPerMonth: 10_000,
      tokensPercent: 26,
      runsPercent: 34,
    },
    series: [
      { day: '2026-11-20', inputTokens: 98000, outputTokens: 24000, costUsd: 4.12 },
      { day: '2026-11-21', inputTokens: 142000, outputTokens: 36000, costUsd: 6.24 },
      { day: '2026-11-22', inputTokens: 112000, outputTokens: 29000, costUsd: 4.88 },
      { day: '2026-11-23', inputTokens: 165000, outputTokens: 41000, costUsd: 7.35 },
      { day: '2026-11-24', inputTokens: 138000, outputTokens: 31000, costUsd: 5.91 },
      { day: '2026-11-25', inputTokens: 184000, outputTokens: 48000, costUsd: 8.15 },
      { day: '2026-11-26', inputTokens: 151000, outputTokens: 39000, costUsd: 6.22 },
    ],
    byModel: [],
  },
  runs: [
    {
      id: 'run_demo_01',
      agentId: 'agent_01',
      agentName: '客服知识问答',
      status: 'SUCCEEDED',
      inputTokens: 6_140,
      outputTokens: 2_100,
      costUsd: 0.031,
      latencyMs: 1_240,
      createdAt: '2026-11-26T09:12:00.000Z',
      endedAt: '2026-11-26T09:12:01.240Z',
      errorMessage: null,
    },
    {
      id: 'run_demo_02',
      agentId: 'agent_02',
      agentName: '合同条款审查',
      status: 'AWAITING_APPROVAL',
      inputTokens: 2_420,
      outputTokens: 700,
      costUsd: 0.012,
      latencyMs: null,
      createdAt: '2026-11-26T08:47:00.000Z',
      endedAt: null,
      errorMessage: null,
    },
    {
      id: 'run_demo_03',
      agentId: 'agent_03',
      agentName: '周报汇总助手',
      status: 'FAILED',
      inputTokens: 540,
      outputTokens: 100,
      costUsd: 0.002,
      latencyMs: 420,
      createdAt: '2026-11-25T22:05:00.000Z',
      endedAt: '2026-11-25T22:05:00.420Z',
      errorMessage: '上游模型连接超时',
    },
    {
      id: 'run_demo_04',
      agentId: 'agent_01',
      agentName: '客服知识问答',
      status: 'SUCCEEDED',
      inputTokens: 9_120,
      outputTokens: 2_860,
      costUsd: 0.045,
      latencyMs: 1_580,
      createdAt: '2026-11-25T18:31:00.000Z',
      endedAt: '2026-11-25T18:31:01.580Z',
      errorMessage: null,
    },
  ],
  counts: {
    projects: 3,
    knowledgeBases: 4,
    agents: 6,
  },
};

const RUN_STATUS_META: Record<
  string,
  { label: string; variant: 'success' | 'warning' | 'destructive' | 'info' | 'secondary' }
> = {
  SUCCEEDED: { label: '已完成', variant: 'success' },
  RUNNING: { label: '执行中', variant: 'info' },
  QUEUED: { label: '排队中', variant: 'secondary' },
  AWAITING_APPROVAL: { label: '待审批', variant: 'warning' },
  FAILED: { label: '失败', variant: 'destructive' },
  CANCELLED: { label: '已取消', variant: 'secondary' },
};

const QUICK_ENTRY = [
  {
    href: '/playground' as const,
    label: '打开对话调试台',
    description: '挂载知识库发起流式 RAG 问答与引用核验',
    icon: MessageSquare,
  },
  {
    href: '/knowledge' as const,
    label: '上传文档到知识库',
    description: '拖入 PDF、Markdown 等资料构建混合检索索引',
    icon: Database,
  },
  {
    href: '/agents' as const,
    label: '发布 Agent 工作流',
    description: '从模板启动编排并发布不可变运行版本',
    icon: Bot,
  },
] as const;

export function DashboardView() {
  const [data, setData] = useState<OverviewData | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const [usageRes, runsRes, projectsRes, kbRes, agentsRes] = await Promise.allSettled([
        getUsageSummary({ days: 14 }),
        listRuns({ limit: 5 }),
        apiClient.get<unknown>('/projects'),
        listKnowledgeBases(),
        listAgents({ limit: 100 }),
      ]);

      // 核心接口（用量 + 运行）均失败时降级到示例视图，确保演示与无后端时页面美观可用
      if (usageRes.status === 'rejected' && runsRes.status === 'rejected') {
        setData(DEMO_OVERVIEW);
        return;
      }

      const usage =
        usageRes.status === 'fulfilled'
          ? usageRes.value
          : {
              ...DEMO_OVERVIEW.usage,
              tokensUsed: 0,
              runsUsed: 0,
              costUsd: 0,
              series: [],
              quota: { llmTokensPerMonth: 0, runsPerMonth: 0, tokensPercent: 0, runsPercent: 0 },
            };
      const runs = runsRes.status === 'fulfilled' ? runsRes.value.items : [];
      const projects =
        projectsRes.status === 'fulfilled' ? normalizeProjectList(projectsRes.value).length : 0;
      const knowledgeBases = kbRes.status === 'fulfilled' ? kbRes.value.length : 0;
      const agents = agentsRes.status === 'fulfilled' ? agentsRes.value.length : 0;

      setData({
        isDemo: false,
        usage,
        runs,
        counts: { projects, knowledgeBases, agents },
      });
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data) {
    return (
      <div className="space-y-6">
        <div className="space-y-2 border-b border-border/80 pb-5">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-7 w-36" />
          <Skeleton className="h-4 w-72" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28 w-full rounded-card" />
          ))}
        </div>
        <div className="grid gap-5 lg:grid-cols-[1.4fr_0.9fr]">
          <Skeleton className="h-72 w-full rounded-card" />
          <Skeleton className="h-72 w-full rounded-card" />
        </div>
      </div>
    );
  }

  const { usage, runs, counts, isDemo } = data;
  const unlimitedTokens = usage.quota.llmTokensPerMonth < 0;
  const tokenPercent = unlimitedTokens ? 0 : Math.min(100, Math.max(0, usage.quota.tokensPercent));

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Workspace Overview"
        title="工作空间概览"
        description="掌握本月 Token 消耗、成本趋势、配额水位与近期 Agent 执行状态。"
        badge={
          isDemo ? (
            <Badge variant="warning">示例视图（未连后端）</Badge>
          ) : (
            <Badge variant="success">实时数据</Badge>
          )
        }
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing}>
              <RefreshCw
                className={cn('size-3.5', refreshing && 'animate-spin')}
                aria-hidden="true"
              />
              刷新
            </Button>
            <Button size="sm" asChild>
              <Link href="/playground">
                <MessageSquare className="size-3.5" aria-hidden="true" />
                发起对话
              </Link>
            </Button>
          </>
        }
      />

      {isDemo ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning-border bg-warning-soft px-4 py-3 text-xs text-warning">
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
            <span>
              当前未能连接到后端 API（或尚未登录），下方展示的是示例概览数据。启动 API
              并登录后点击刷新即可同步真实指标。
            </span>
          </span>
          <Button variant="outline" size="xs" onClick={() => void load()} disabled={refreshing}>
            重试连接
          </Button>
        </div>
      ) : null}

      {/* 四格关键指标 */}
      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-label="关键运行指标">
        <StatCard
          label="本月 Token 用量"
          value={formatCompact(usage.tokensUsed)}
          hint={
            unlimitedTokens
              ? '不限月度配额'
              : `已用 ${tokenPercent}% · 上限 ${formatCompact(usage.quota.llmTokensPerMonth)}`
          }
        />
        <StatCard
          label="本月模型成本"
          value={formatUsd(usage.costUsd)}
          hint="按调用时刻价格表核算"
          accent
        />
        <StatCard
          label="Agent 运行次数"
          value={formatCompact(usage.runsUsed)}
          hint={
            usage.quota.runsPerMonth < 0
              ? '不限运行次数'
              : `配额 ${formatCompact(usage.quota.runsPerMonth)} 次`
          }
        />
        <Card>
          <CardContent className="p-5">
            <p className="text-xs font-medium text-muted-foreground">工作区资产</p>
            <div className="mt-3 grid grid-cols-3 gap-2 text-center">
              <Link
                href="/projects"
                className="rounded-lg bg-surface/80 py-2 transition-colors hover:bg-muted"
              >
                <span className="block font-mono text-lg font-semibold tabular-nums text-foreground">
                  {counts.projects}
                </span>
                <span className="text-[11px] text-muted-foreground">项目</span>
              </Link>
              <Link
                href="/knowledge"
                className="rounded-lg bg-surface/80 py-2 transition-colors hover:bg-muted"
              >
                <span className="block font-mono text-lg font-semibold tabular-nums text-foreground">
                  {counts.knowledgeBases}
                </span>
                <span className="text-[11px] text-muted-foreground">知识库</span>
              </Link>
              <Link
                href="/agents"
                className="rounded-lg bg-surface/80 py-2 transition-colors hover:bg-muted"
              >
                <span className="block font-mono text-lg font-semibold tabular-nums text-foreground">
                  {counts.agents}
                </span>
                <span className="text-[11px] text-muted-foreground">Agent</span>
              </Link>
            </div>
          </CardContent>
        </Card>
      </section>

      {/* 趋势与配额水位 */}
      <section className="grid gap-5 lg:grid-cols-[1.45fr_0.85fr]" aria-label="用量趋势与配额">
        <Card>
          <CardHeader className="flex-row items-center justify-between pb-3">
            <div>
              <CardTitle>近期成本趋势</CardTitle>
              <p className="mt-1 text-xs text-muted-foreground">每日模型及工具调用成本（USD）</p>
            </div>
            <Button variant="ghost" size="xs" asChild>
              <Link href="/usage">
                详细分析
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </CardHeader>
          <CardContent>
            {usage.series.length === 0 ? (
              <div className="flex h-[196px] items-center justify-center rounded-xl border border-dashed border-border bg-surface/50 text-xs text-muted-foreground">
                暂无近期调用数据，发起对话或运行 Agent 后即可看到趋势
              </div>
            ) : (
              <MiniBarChart
                height={176}
                data={usage.series.map((point) => ({
                  label: point.day,
                  value: point.costUsd,
                }))}
                formatValue={(value) => `$${value.toFixed(4)}`}
              />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle>月度配额水位</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">接近 100% 时网关将触发限额保护</p>
          </CardHeader>
          <CardContent className="space-y-5">
            <QuotaMeter
              label="LLM Tokens"
              used={formatCompact(usage.tokensUsed)}
              limit={unlimitedTokens ? '不限' : formatCompact(usage.quota.llmTokensPerMonth)}
              percent={tokenPercent}
              unlimited={unlimitedTokens}
            />
            <QuotaMeter
              label="工作流运行次数"
              used={formatCompact(usage.runsUsed)}
              limit={
                usage.quota.runsPerMonth < 0 ? '不限' : formatCompact(usage.quota.runsPerMonth)
              }
              percent={
                usage.quota.runsPerMonth < 0
                  ? 0
                  : Math.min(100, Math.max(0, usage.quota.runsPercent))
              }
              unlimited={usage.quota.runsPerMonth < 0}
            />

            <div className="rounded-xl border border-border bg-surface/65 p-3.5 text-xs leading-relaxed text-muted-foreground">
              如需扩展并发或升级配额，请前往{' '}
              <Link href="/billing" className="font-medium text-accent hover:underline">
                账单管理
              </Link>{' '}
              查看当月出账明细。
            </div>
          </CardContent>
        </Card>
      </section>

      {/* 最近运行 + 快捷入口 */}
      <section className="grid gap-5 lg:grid-cols-[1.45fr_0.85fr]" aria-label="运行记录与快捷操作">
        <Card>
          <CardHeader className="flex-row items-start justify-between gap-3 pb-3">
            <div className="min-w-0">
              <CardTitle>最近运行记录</CardTitle>
              <p className="mt-1 text-xs text-muted-foreground">点击任意条目查看节点执行详情</p>
            </div>
            <Button variant="ghost" size="xs" className="shrink-0" asChild>
              <Link href="/runs">
                全部记录
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </CardHeader>
          <CardContent>
            {runs.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-surface/40 py-10 text-center">
                <ListChecks className="size-5 text-muted-foreground" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">暂无 Agent 运行记录</p>
                <p className="text-xs text-muted-foreground">
                  在 Agent 页面启动一次工作流后，执行轨迹会出现在这里。
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-border/80">
                {runs.map((run) => {
                  const statusMeta = RUN_STATUS_META[run.status] ?? {
                    label: run.status,
                    variant: 'secondary' as const,
                  };
                  const targetHref = isDemo
                    ? ('/runs' as const)
                    : (`/runs?runId=${encodeURIComponent(run.id)}` as const);
                  return (
                    <li key={run.id}>
                      <Link
                        href={targetHref as Parameters<typeof Link>[0]['href']}
                        className="group flex items-center gap-3 py-3 transition-colors hover:bg-surface/45 sm:px-2 sm:-mx-2 sm:rounded-lg"
                      >
                        <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-surface text-muted-foreground transition-colors group-hover:text-accent">
                          <Bot className="size-4" aria-hidden="true" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-foreground">
                            {run.agentName ?? '未命名 Agent'}
                          </p>
                          <p className="mt-0.5 truncate font-mono text-[11px] tabular-nums text-muted-foreground">
                            {formatDateTime(run.createdAt)} ·{' '}
                            {formatCompact(run.inputTokens + run.outputTokens)} tokens
                          </p>
                        </div>
                        <span className="hidden font-mono text-xs tabular-nums text-muted-foreground sm:inline">
                          {formatUsd(run.costUsd)}
                        </span>
                        <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card className="bg-surface/65">
          <CardHeader className="pb-3">
            <CardTitle>快速开始</CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              按照「项目 → 知识库 → 对话/Agent」路径快速构建应用
            </p>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {QUICK_ENTRY.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="group flex min-w-0 items-center gap-3 rounded-xl border border-border bg-card p-3.5 shadow-[0_1px_2px_rgba(25,24,21,0.03)] transition-all hover:border-border-strong"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-surface text-foreground transition-colors group-hover:bg-brand-50 group-hover:text-accent">
                  <item.icon className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">{item.label}</span>
                  <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                    {item.description}
                  </span>
                </span>
                <ArrowRight
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                  aria-hidden="true"
                />
              </Link>
            ))}

            <Link
              href="/projects"
              className="mt-1 flex items-center justify-between rounded-xl border border-dashed border-border-strong px-3.5 py-2.5 text-xs text-muted-foreground transition-colors hover:bg-card hover:text-foreground"
            >
              <span className="inline-flex items-center gap-2">
                <FolderKanban className="size-3.5" aria-hidden="true" />
                管理项目隔离边界
              </span>
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          </CardContent>
        </Card>
      </section>
    </div>
  );
}

function StatCard({
  label,
  value,
  hint,
  accent = false,
}: {
  label: string;
  value: string;
  hint: string;
  accent?: boolean;
}) {
  return (
    <Card>
      <CardContent className="p-5">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p
          className={cn(
            'mt-2.5 font-mono text-2xl font-semibold tracking-[-0.02em] tabular-nums sm:text-[28px]',
            accent ? 'text-accent' : 'text-foreground',
          )}
        >
          {value}
        </p>
        <p className="mt-1.5 truncate text-xs text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
}

function QuotaMeter({
  label,
  used,
  limit,
  percent,
  unlimited,
}: {
  label: string;
  used: string;
  limit: string;
  percent: number;
  unlimited: boolean;
}) {
  const barTone = percent >= 95 ? 'bg-destructive' : percent >= 80 ? 'bg-[#d97706]' : 'bg-accent';

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-foreground">{label}</span>
        <span className="font-mono tabular-nums text-muted-foreground">
          {used} / {limit}
          {!unlimited ? ` (${percent}%)` : ''}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full transition-all duration-300', barTone)}
          style={{ width: unlimited ? '8%' : `${Math.max(percent, 2)}%` }}
        />
      </div>
    </div>
  );
}
