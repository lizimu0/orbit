'use client';

import {
  Button,
  Card,
  CardContent,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Database,
  FileText,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toErrorMessage } from '@/lib/api-client';
import {
  createKnowledgeBase,
  type DocumentDto,
  deleteDocument,
  deleteKnowledgeBase,
  type KnowledgeBaseDto,
  listDocuments,
  listKnowledgeBases,
  resolveFirstProjectId,
  uploadDocument,
} from '@/lib/knowledge-api';

/**
 * 知识库页面。
 *
 * 闭环：建库 → 上传文档 → 等入库 → 去 Playground 提问。
 *
 * 设计取舍：
 *   - 文档状态需要轮询：入库是异步的（worker 处理），没有推送通道。
 *     只在「有非终态文档」时轮询，且到终态就停——避免空转打接口。
 *   - 上传用原生 file input：拖拽上传留到有真实用户反馈后再说。
 */
export default function KnowledgePage() {
  const toast = useToast();
  const [bases, setBases] = useState<KnowledgeBaseDto[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [documents, setDocuments] = useState<DocumentDto[] | null>(null);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadBases = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const items = await listKnowledgeBases();
      setBases(items);
      setSelectedId((prev) => prev ?? items[0]?.id ?? null);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载知识库失败'));
      setBases([]);
    }
  }, []);

  const loadDocs = useCallback(async (knowledgeBaseId: string): Promise<DocumentDto[]> => {
    const items = await listDocuments(knowledgeBaseId);
    setDocuments(items);
    return items;
  }, []);

  useEffect(() => {
    void loadBases();
  }, [loadBases]);

  // 选中变化时加载文档
  useEffect(() => {
    if (!selectedId) {
      setDocuments(null);
      return;
    }
    setLoadingDocs(true);
    void loadDocs(selectedId)
      .catch((cause: unknown) => setError(toErrorMessage(cause, '加载文档失败')))
      .finally(() => setLoadingDocs(false));
  }, [selectedId, loadDocs]);

  /**
   * 轮询：只在存在 PENDING/PROCESSING 文档时启动。
   * 到终态后自动停止 —— 否则会一直打接口。
   */
  useEffect(() => {
    if (!selectedId) return;
    const pending = documents?.some(
      (doc) => doc.status === 'PENDING' || doc.status === 'PROCESSING',
    );
    if (!pending) return;

    const timer = setInterval(() => {
      void loadDocs(selectedId).catch(() => {
        // 轮询失败静默：下次再试，不要用错误弹窗打断用户
      });
    }, 3_000);

    return () => clearInterval(timer);
  }, [selectedId, documents, loadDocs]);

  const selected = bases?.find((base) => base.id === selectedId) ?? null;

  const handleUpload = async (file: File): Promise<void> => {
    if (!selectedId) return;
    setUploading(true);
    try {
      const result = await uploadDocument({ knowledgeBaseId: selectedId, file });
      toast.toast({
        title: result.deduplicated ? '文档已存在' : '上传成功',
        description: result.deduplicated
          ? '相同内容已在知识库中，未重复入库。'
          : '正在后台解析与嵌入，稍后即可提问。',
      });
      await loadDocs(selectedId);
    } catch (cause) {
      toast.toast({
        title: '上传失败',
        description: toErrorMessage(cause, '请稍后重试'),
        variant: 'error',
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDeleteDoc = async (documentId: string): Promise<void> => {
    try {
      await deleteDocument(documentId);
      if (selectedId) await loadDocs(selectedId);
      toast.toast({ title: '已删除' });
    } catch (cause) {
      toast.toast({
        title: '删除失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    }
  };

  const handleDeleteBase = async (id: string): Promise<void> => {
    try {
      await deleteKnowledgeBase(id);
      setSelectedId(null);
      setDocuments(null);
      await loadBases();
      toast.toast({ title: '知识库已删除' });
    } catch (cause) {
      toast.toast({
        title: '删除失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    }
  };

  if (error && bases?.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
          <AlertCircle className="size-8 text-destructive" />
          <p className="text-sm text-muted-foreground">{error}</p>
          <Button variant="outline" size="sm" onClick={() => void loadBases()}>
            <RefreshCw className="mr-2 size-4" />
            重试
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">知识库</h1>
          <p className="text-sm text-muted-foreground">
            上传文档后，可在「对话」页面选择知识库提问，回答会带引用。
          </p>
        </div>
        <Button size="sm" onClick={() => setShowCreate(true)}>
          <Plus className="mr-2 size-4" />
          新建知识库
        </Button>
      </div>

      <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
        {/* 左：知识库列表 */}
        <Card>
          <CardContent className="p-2">
            {bases === null ? (
              <div className="space-y-2 p-2">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-12 w-full" />
              </div>
            ) : bases.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  icon={<Database className="size-6" />}
                  title="还没有知识库"
                  description="创建一个，然后上传文档。"
                />
              </div>
            ) : (
              <ul className="space-y-1">
                {bases.map((base) => (
                  <li key={base.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(base.id)}
                      className={cn(
                        'w-full rounded-md px-3 py-2 text-left text-sm transition-colors',
                        base.id === selectedId
                          ? 'bg-primary/10 font-medium text-primary'
                          : 'hover:bg-muted',
                      )}
                    >
                      <span className="block truncate">{base.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {base.documentCount ?? 0} 文档 · {base.chunkCount ?? 0} 片段
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {/* 右：文档列表 */}
        <Card>
          <CardContent className="space-y-4 p-4">
            {!selected ? (
              <div className="py-12">
                <EmptyState
                  icon={<FileText className="size-6" />}
                  title="选择一个知识库"
                  description="左侧列表中选择，或新建一个。"
                />
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="font-medium">{selected.name}</h2>
                    {selected.description && (
                      <p className="text-sm text-muted-foreground">{selected.description}</p>
                    )}
                    <p className="mt-1 text-xs text-muted-foreground">
                      {selected.embeddingModel} · {selected.dimensions} 维 · 分块{' '}
                      {selected.chunkSize}/{selected.chunkOverlap}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      className="hidden"
                      accept=".txt,.md,.markdown,.html,.htm,.csv,.json,.pdf"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void handleUpload(file);
                      }}
                    />
                    <Button
                      size="sm"
                      disabled={uploading}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {uploading ? (
                        <Spinner className="mr-2 size-4" />
                      ) : (
                        <Upload className="mr-2 size-4" />
                      )}
                      上传文档
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void handleDeleteBase(selected.id)}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>

                <p className="text-xs text-muted-foreground">
                  支持 txt / md / html / csv / json / PDF。Word（docx）解析尚未实现；扫描件 PDF
                  需先做 OCR。
                </p>

                {loadingDocs && documents === null ? (
                  <div className="space-y-2">
                    <Skeleton className="h-10 w-full" />
                    <Skeleton className="h-10 w-full" />
                  </div>
                ) : documents && documents.length > 0 ? (
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {documents.map((doc) => (
                      <li key={doc.id} className="flex items-center gap-3 px-3 py-2">
                        <FileText className="size-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm">{doc.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {doc.sizeBytes !== null ? formatBytes(doc.sizeBytes) : '—'}
                            {doc.tokenCount !== null && ` · ${doc.tokenCount} tokens`}
                            {doc.errorMessage && (
                              <span className="ml-2 text-destructive">{doc.errorMessage}</span>
                            )}
                          </p>
                        </div>
                        <StatusBadge status={doc.status} />
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => void handleDeleteDoc(doc.id)}
                          title="删除"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="rounded-md border border-dashed border-border py-8">
                    <EmptyState
                      icon={<Upload className="size-6" />}
                      title="还没有文档"
                      description="上传一个文档开始索引。"
                    />
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <CreateDialog
        open={showCreate}
        onOpenChange={setShowCreate}
        onCreated={async (name) => {
          await loadBases();
          toast.toast({ title: `知识库「${name}」已创建` });
        }}
      />
    </div>
  );
}

function StatusBadge({ status }: { status: DocumentDto['status'] }) {
  const config = {
    PENDING: { icon: Clock, label: '排队中', className: 'bg-muted text-muted-foreground' },
    PROCESSING: { icon: Spinner, label: '处理中', className: 'bg-primary/10 text-primary' },
    READY: { icon: CheckCircle2, label: '已索引', className: 'bg-emerald-500/10 text-emerald-600' },
    FAILED: { icon: AlertCircle, label: '失败', className: 'bg-destructive/10 text-destructive' },
  }[status];

  const Icon = config.icon;
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-xs',
        config.className,
      )}
    >
      <Icon className="size-3" />
      {config.label}
    </span>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function CreateDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!name.trim() || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const projectId = await resolveFirstProjectId();
      if (!projectId) {
        setError('当前租户还没有项目。请先在「项目」页面创建一个。');
        return;
      }
      await createKnowledgeBase({
        projectId,
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      await onCreated(name.trim());
      setName('');
      setDescription('');
      onOpenChange(false);
    } catch (cause) {
      setError(toErrorMessage(cause, '创建失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader>
            <DialogTitle>新建知识库</DialogTitle>
            <DialogDescription>
              平台统一使用 1536 维向量，分块大小默认 800 token / 重叠 120。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="kb-name">名称</Label>
              <Input
                id="kb-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="如：产品文档"
                autoFocus
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="kb-desc">描述（可选）</Label>
              <Input
                id="kb-desc"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="这个知识库放什么内容"
              />
            </div>
            {error && (
              <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <AlertCircle className="mt-0.5 size-3 shrink-0" />
                <span>{error}</span>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={!name.trim() || submitting}>
              {submitting && <Spinner className="mr-2 size-4" />}
              创建
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
