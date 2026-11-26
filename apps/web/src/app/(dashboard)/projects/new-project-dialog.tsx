'use client';

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Spinner,
  useToast,
} from '@orbit/ui';
import type { FormEvent } from 'react';
import { useEffect, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { toErrorMessage } from '@/lib/api-client';
import { useCreateProject } from '@/lib/hooks/use-projects';
import { createProjectSchema, toFieldErrors } from '@/lib/validation';

export interface NewProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** 新建项目弹窗：调 POST /v1/projects，成功后由 query 缓存驱动列表刷新 */
export function NewProjectDialog({ open, onOpenChange }: NewProjectDialogProps) {
  const toast = useToast();
  const createProject = useCreateProject();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // 关闭时重置表单，避免下次打开残留上次输入
  useEffect(() => {
    if (!open) {
      setName('');
      setDescription('');
      setFieldErrors({});
      setErrorMessage(null);
    }
  }, [open]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);

    const parsed = createProjectSchema.safeParse({ name, description });
    if (!parsed.success) {
      setFieldErrors(toFieldErrors(parsed.error));
      return;
    }
    setFieldErrors({});

    createProject.mutate(
      {
        name: parsed.data.name,
        ...(parsed.data.description ? { description: parsed.data.description } : {}),
      },
      {
        onSuccess: (project) => {
          toast.toast({ variant: 'success', title: '项目已创建', description: project.name });
          onOpenChange(false);
        },
        onError: (error) => {
          setErrorMessage(toErrorMessage(error, '创建失败，请稍后重试'));
        },
      },
    );
  }

  const pending = createProject.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>新建项目</DialogTitle>
          <DialogDescription>
            项目是知识库、Agent 与运行记录的隔离单元，可随时改名或归档。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          {errorMessage ? <ErrorState title="创建失败" message={errorMessage} /> : null}

          <div className="space-y-1.5">
            <Label htmlFor="project-name">项目名称</Label>
            <Input
              id="project-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：客服助手"
              aria-invalid={Boolean(fieldErrors.name)}
              disabled={pending}
              autoFocus
            />
            {fieldErrors.name ? <p className="text-xs text-red-600">{fieldErrors.name}</p> : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="project-description">描述（选填）</Label>
            <Input
              id="project-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="一句话说明这个项目做什么"
              aria-invalid={Boolean(fieldErrors.description)}
              disabled={pending}
            />
            {fieldErrors.description ? (
              <p className="text-xs text-red-600">{fieldErrors.description}</p>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={pending}
            >
              取消
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? <Spinner size="sm" /> : null}
              {pending ? '创建中…' : '创建项目'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
