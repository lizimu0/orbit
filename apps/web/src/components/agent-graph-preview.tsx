import { Badge, cn } from '@orbit/ui';
import { ArrowDown, Bot, Database, GitBranch, ShieldCheck, Wrench } from 'lucide-react';
import type { AgentGraph } from '@/lib/agent-api';

const NODE_META: Record<
  string,
  { label: string; icon: typeof Bot; badgeVariant: 'default' | 'info' | 'warning' | 'secondary' }
> = {
  retrieve: { label: '知识检索', icon: Database, badgeVariant: 'info' },
  condition: { label: '条件分支', icon: GitBranch, badgeVariant: 'warning' },
  llm: { label: '模型推理', icon: Bot, badgeVariant: 'default' },
  tool: { label: '工具调用', icon: Wrench, badgeVariant: 'secondary' },
  approval: { label: '人工审批', icon: ShieldCheck, badgeVariant: 'warning' },
};

/** 极简温润的 Agent 编排拓扑预览组件 */
export function AgentGraphPreview({ graph, className }: { graph: AgentGraph; className?: string }) {
  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, AgentGraph['edges']>();
  for (const edge of graph.edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }

  return (
    <div className={cn('rounded-xl border border-border bg-surface/65 p-3.5', className)}>
      <div className="mb-2.5 flex items-center justify-between">
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
          Workflow Topology
        </span>
        <span className="text-[11px] text-muted-foreground">{graph.nodes.length} 个节点</span>
      </div>

      <div className="space-y-2">
        {graph.nodes.map((node, index) => {
          const meta = NODE_META[node.type] ?? {
            label: node.type,
            icon: Bot,
            badgeVariant: 'secondary' as const,
          };
          const Icon = meta.icon;
          const edges = outgoing.get(node.id) ?? [];
          const isEntry = graph.entry === node.id;

          return (
            <div key={node.id} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 shadow-[0_1px_2px_rgba(25,24,21,0.03)]">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="grid size-7 shrink-0 place-items-center rounded-md bg-surface text-foreground">
                    <Icon className="size-3.5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-xs font-medium text-foreground">
                        {node.id}
                      </span>
                      {isEntry ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          入口
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
                <Badge variant={meta.badgeVariant}>{meta.label}</Badge>
              </div>

              {edges.length > 0 && index < graph.nodes.length - 1 ? (
                <div className="flex flex-wrap items-center gap-2 pl-4 text-[11px] text-muted-foreground">
                  <ArrowDown className="size-3 text-border-strong" aria-hidden="true" />
                  {edges.map((edge) => {
                    const target = nodeMap.get(edge.to);
                    return (
                      <span
                        key={`${edge.from}-${edge.to}-${edge.when ?? 'next'}`}
                        className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-card px-1.5 py-0.5 font-mono text-[10px]"
                      >
                        {edge.when ? (
                          <span className={edge.when === 'true' ? 'text-[#1e6b45]' : 'text-accent'}>
                            {edge.when}
                          </span>
                        ) : null}
                        <span>→ {target?.id ?? edge.to}</span>
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
