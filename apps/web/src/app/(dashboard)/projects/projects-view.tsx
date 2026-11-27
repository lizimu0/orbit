'use client';

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  Skeleton,
  useToast,
} from '@orbit/ui';
import {
  Archive,
  ArchiveRestore,
  CalendarDays,
  FolderKanban,
  MoreHorizontal,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { PageHeader } from '@/components/page-header';
import { toErrorMessage } from '@/lib/api-client';
import type { ApiProject } from '@/lib/api-types';
import { formatDate } from '@/lib/format';
import { useDeleteProject, useProjects, useUpdateProject } from '@/lib/hooks/use-projects';
import { NewProjectDialog } from './new-project-dialog';

type StatusFilter = 'ALL' | 'ACTIVE' | 'ARCHIVED';

export function ProjectsView() {
  const toast = useToast();
  const { data, error, isPending, isError, isFetching, refetch } = useProjects();
  const deleteProject = useDeleteProject();
  const updateProject = useUpdateProject();

  const [createOpen, setCreateOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');

  const projects = data ?? [];

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return projects.filter((project) => {
      if (statusFilter !== 'ALL' && project.status !== statusFilter) return false;
      if (!keyword) return true;
      return (
        project.name.toLowerCase().includes(keyword) ||
        (project.description?.toLowerCase().includes(keyword) ?? false)
      );
    });
  }, [projects, search, statusFilter]);

  function handleToggleArchive(project: ApiProject) {
    const nextStatus = project.status === 'ARCHIVED' ? 'ACTIVE' : 'ARCHIVED';
    setBusyId(project.id);
    updateProject.mutate(
      { id: project.id, input: { status: nextStatus } },
      {
        onSuccess: () => {
          toast.toast({
            variant: 'success',
            title: nextStatus === 'ARCHIVED' ? '项目已归档' : '项目已恢复活跃',
            description: project.name,
          });
        },
        onError: (mutationError) => {
          toast.toast({
            variant: 'error',
            title: '状态更新失败',
            description: toErrorMessage(mutationError),
          });
        },
        onSettled: () => setBusyId(null),
      },
    );
  }

  function handleDelete(id: string, name: string) {
    setBusyId(id);
    deleteProject.mutate(id, {
      onSuccess: () => {
        toast.toast({ variant: 'success', title: '项目已删除', description: name });
      },
      onError: (mutationError) => {
        toast.toast({
          variant: 'error',
          title: '删除失败',
          description: toErrorMessage(mutationError),
        });
      },
      onSettled: () => setBusyId(null),
    });
  }

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Projects"
        title="项目管理"
        description="每个项目都是独立的知识库、Agent 编排与运行日志边界。"
        badge={
          !isPending && !isError ? (
            <Badge variant="secondary" className="font-mono tabular-nums">
              {projects.length} 个项目
            </Badge>
          ) : null
        }
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" aria-hidden="true" />
            新建项目
          </Button>
        }
      />

      {!isPending && !isError && projects.length > 0 ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative max-w-xs flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索项目名称或描述…"
              className="h-9 pl-9 text-xs"
            />
          </div>

          <div className="inline-flex rounded-xl border border-border bg-surface p-1">
            {(
              [
                { value: 'ALL', label: '全部' },
                { value: 'ACTIVE', label: '活跃' },
                { value: 'ARCHIVED', label: '已归档' },
              ] as const
            ).map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setStatusFilter(option.value)}
                className={cn(
                  'rounded-lg px-3 py-1 text-xs font-medium transition-all',
                  statusFilter === option.value
                    ? 'bg-card text-foreground shadow-[0_1px_2px_rgba(25,24,21,0.06)]'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {isPending ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((index) => (
            <Card key={index} className="p-6">
              <div className="flex items-center justify-between">
                <Skeleton className="size-10 rounded-xl" />
                <Skeleton className="h-5 w-14 rounded-full" />
              </div>
              <Skeleton className="mt-6 h-5 w-32" />
              <Skeleton className="mt-2.5 h-3.5 w-full" />
              <Skeleton className="mt-2 h-3.5 w-2/3" />
              <Skeleton className="mt-6 h-3 w-24" />
            </Card>
          ))}
        </div>
      ) : isError ? (
        <ErrorState
          variant="card"
          title="项目列表加载失败"
          message={toErrorMessage(error, '无法获取项目列表')}
          onRetry={() => void refetch()}
          retrying={isFetching}
        />
      ) : projects.length === 0 ? (
        <Card className="border-dashed bg-surface/35 shadow-none">
          <EmptyState
            className="py-16"
            icon={<FolderKanban className="size-5" aria-hidden="true" />}
            title="创建你的第一个业务项目"
            description="项目用于隔离不同业务线的知识库与 Agent 运行上下文。"
            action={
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                <Plus className="size-4" aria-hidden="true" />
                新建项目
              </Button>
            }
          />
        </Card>
      ) : filtered.length === 0 ? (
        <Card className="border-dashed bg-surface/35 shadow-none">
          <EmptyState
            icon={<Search className="size-5" aria-hidden="true" />}
            title="没有匹配的项目"
            description="尝试调整搜索关键词或状态筛选。"
          />
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((project) => {
            const optimistic = project.id.startsWith('optimistic-');
            const busy = busyId === project.id;
            const archived = project.status === 'ARCHIVED';
            return (
              <Card
                key={project.id}
                className={cn(
                  'group flex flex-col transition-all duration-150 hover:border-border-strong hover:shadow-[0_8px_24px_-14px_rgba(25,24,21,0.12)]',
                  busy && 'opacity-55',
                )}
              >
                <CardHeader className="pb-4">
                  <div className="flex items-start justify-between gap-2">
                    <span className="grid size-10 place-items-center rounded-xl border border-border bg-surface text-foreground transition-colors group-hover:text-accent">
                      <FolderKanban className="size-[18px]" strokeWidth={1.7} aria-hidden="true" />
                    </span>

                    <div className="flex items-center gap-1.5">
                      <Badge variant={archived ? 'secondary' : 'success'}>
                        {archived ? '已归档' : '活跃'}
                      </Badge>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`${project.name} 更多操作`}
                            disabled={optimistic || busy}
                          >
                            <MoreHorizontal className="size-4" aria-hidden="true" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => handleToggleArchive(project)}>
                            {archived ? (
                              <>
                                <ArchiveRestore className="size-4" aria-hidden="true" />
                                恢复活跃
                              </>
                            ) : (
                              <>
                                <Archive className="size-4" aria-hidden="true" />
                                归档项目
                              </>
                            )}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            destructive
                            onSelect={() => handleDelete(project.id, project.name)}
                          >
                            <Trash2 className="size-4" aria-hidden="true" />
                            删除项目
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>

                  <div className="pt-4">
                    <CardTitle className="truncate">{project.name}</CardTitle>
                    <CardDescription className="mt-1.5 min-h-10 line-clamp-2 text-xs">
                      {project.description ?? '暂无描述'}
                    </CardDescription>
                  </div>
                </CardHeader>

                <CardContent className="mt-auto flex items-center justify-between border-t border-border/70 py-3.5 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <CalendarDays className="size-3.5" aria-hidden="true" />
                    创建于 {formatDate(project.createdAt)}
                  </span>
                  {optimistic ? <span className="text-accent">正在创建…</span> : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <NewProjectDialog open={createOpen} onOpenChange={setCreateOpen} />
    </div>
  );
}
