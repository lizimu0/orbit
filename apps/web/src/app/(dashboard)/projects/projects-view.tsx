'use client';

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  Skeleton,
  useToast,
} from '@orbit/ui';
import { FolderKanban, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { toErrorMessage } from '@/lib/api-client';
import { useDeleteProject, useProjects } from '@/lib/hooks/use-projects';
import { formatDate } from '@/lib/format';
import { NewProjectDialog } from './new-project-dialog';

/** 项目列表：GET /v1/projects，含新建弹窗与删除 */
export function ProjectsView() {
  const toast = useToast();
  const { data, error, isPending, isError, isFetching, refetch } = useProjects();
  const deleteProject = useDeleteProject();
  const [createOpen, setCreateOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const projects = data ?? [];

  function handleDelete(id: string, name: string) {
    setDeletingId(id);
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
      onSettled: () => setDeletingId(null),
    });
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">项目</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            每个项目拥有独立的知识库、Agent 与运行记录。
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus aria-hidden="true" />
          新建项目
        </Button>
      </div>

      {isPending ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map((index) => (
            <Card key={index}>
              <CardHeader>
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-3 w-40" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-3 w-32" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : isError ? (
        <ErrorState
          title="项目列表加载失败"
          message={toErrorMessage(error, '无法获取项目列表')}
          onRetry={() => void refetch()}
          retrying={isFetching}
        />
      ) : projects.length === 0 ? (
        <Card>
          <EmptyState
            icon={<FolderKanban className="size-5" aria-hidden="true" />}
            title="还没有项目"
            description="创建第一个项目，然后为它添加知识库或 Agent。"
            action={
              <Button onClick={() => setCreateOpen(true)}>
                <Plus aria-hidden="true" />
                新建项目
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {projects.map((project) => {
            const optimistic = project.id.startsWith('optimistic-');
            const deleting = deletingId === project.id;
            return (
              <Card
                key={project.id}
                className={deleting ? 'opacity-60 transition-opacity' : 'transition-opacity'}
              >
                <CardHeader className="flex-row items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <CardTitle className="truncate">{project.name}</CardTitle>
                    <CardDescription className="line-clamp-2">
                      {project.description ?? '暂无描述'}
                    </CardDescription>
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`${project.name} 更多操作`}
                        disabled={optimistic || deleting}
                      >
                        <MoreHorizontal aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        destructive
                        disabled={deleting}
                        onSelect={() => handleDelete(project.id, project.name)}
                      >
                        <Trash2 aria-hidden="true" />
                        删除项目
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </CardHeader>
                <CardContent className="flex items-center justify-between pt-0">
                  <span className="text-xs text-muted-foreground">
                    创建于 {formatDate(project.createdAt)}
                  </span>
                  <Badge variant={project.status === 'ARCHIVED' ? 'secondary' : 'success'}>
                    {project.status === 'ARCHIVED' ? '已归档' : '活跃'}
                  </Badge>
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
