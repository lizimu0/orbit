'use client';

import {
  Badge,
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
  Textarea,
  useToast,
} from '@orbit/ui';
import {
  Check,
  Copy,
  Database,
  FileText,
  MessageSquare,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { PageHeader } from '@/components/page-header';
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

const ACCEPTED_EXT = '.txt,.md,.markdown,.html,.htm,.csv,.json,.pdf';
const SUPPORTED_TYPES = ['TXT', 'MD', 'HTML', 'CSV', 'JSON', 'PDF'] as const;

export default function KnowledgePage() {
  const toast = useToast();
  const [bases, setBases] = useState<KnowledgeBaseDto[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [documents, setDocuments] = useState<DocumentDto[] | null>(null);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [confirmDeleteBase, setConfirmDeleteBase] = useState<KnowledgeBaseDto | null>(null);
  const [deletingBase, setDeletingBase] = useState(false);
  const [search, setSearch] = useState('');

  const loadBases = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const items = await listKnowledgeBases();
      setBases(items);
      setSelectedId((prev) =>
        prev && items.some((i) => i.id === prev) ? prev : (items[0]?.id ?? null),
      );
    } catch (cause) {
      setError(toErrorMessage(cause, '加载知识库失败'));
      setBases([]);
    }
  }, []);

  /**
   * 当前应该显示哪个知识库的文档。
   *
   * ⚠️ 用 ref 而不是 state：这个值只用于**丢弃过时响应**，
   *   不参与渲染，用 state 会多一次无谓的重渲染。
   *
   *   竞态场景：用户在知识库 A / B 之间快速切换时，
   *   `loadDocs(A)` 若比 `loadDocs(B)` 晚返回，会把 A 的文档列表
   *   写到正在显示 B 的界面上 —— 用户看到的是另一个库的文档，
   *   而且没有任何提示。这类"看起来正常但内容错位"的缺陷最难发现。
   */
  const currentBaseRef = useRef<string | null>(null);

  const loadDocs = useCallback(async (knowledgeBaseId: string): Promise<DocumentDto[]> => {
    currentBaseRef.current = knowledgeBaseId;
    const items = await listDocuments(knowledgeBaseId);
    /**
     * 只有「这次请求的库」仍是当前选中的库时才写入。
     * 轮询定时器也会调这个函数（同一个 id），所以不影响它。
     */
    if (currentBaseRef.current === knowledgeBaseId) {
      setDocuments(items);
    }
    return items;
  }, []);

  useEffect(() => {
    void loadBases();
  }, [loadBases]);

  useEffect(() => {
    if (!selectedId) {
      /**
       * 切到"未选中"状态时把 ref 置空 —— 否则此时若有在途请求返回，
       * 它的 id 仍等于 ref，会把文档列表写进"未选中"的空视图。
       */
      currentBaseRef.current = null;
      setDocuments(null);
      return;
    }
    setLoadingDocs(true);
    void loadDocs(selectedId)
      .catch((cause: unknown) => {
        toast.toast({
          title: '加载文档失败',
          description: toErrorMessage(cause),
          variant: 'error',
        });
      })
      .finally(() => setLoadingDocs(false));
  }, [selectedId, loadDocs, toast]);

  useEffect(() => {
    const pending = documents?.some((d) => d.status === 'PENDING' || d.status === 'PROCESSING');
    if (!selectedId || !pending) return;

    const timer = setInterval(() => {
      void loadDocs(selectedId).catch(() => undefined);
    }, 3_000);
    return () => clearInterval(timer);
  }, [selectedId, documents, loadDocs]);

  const filteredBases = useMemo(() => {
    if (!bases) return [];
    const keyword = search.trim().toLowerCase();
    return keyword ? bases.filter((item) => item.name.toLowerCase().includes(keyword)) : bases;
  }, [bases, search]);

  const selected = bases?.find((base) => base.id === selectedId) ?? null;

  const handleUploadFiles = async (files: FileList | File[]): Promise<void> => {
    if (!selectedId || files.length === 0) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const result = await uploadDocument({ knowledgeBaseId: selectedId, file });
        toast.toast({
          variant: result.deduplicated ? 'default' : 'success',
          title: result.deduplicated ? `已存在：${file.name}` : `已上传：${file.name}`,
          description: result.deduplicated
            ? '相同内容已在知识库中，未重复入库。'
            : '正在后台解析与向量嵌入，稍后即可用于对话检索。',
        });
      }
      await Promise.all([loadDocs(selectedId), loadBases()]);
    } catch (cause) {
      toast.toast({
        title: '上传失败',
        description: toErrorMessage(cause, '请稍后重试'),
        variant: 'error',
      });
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteDoc = async (documentId: string): Promise<void> => {
    try {
      await deleteDocument(documentId);
      if (selectedId) await Promise.all([loadDocs(selectedId), loadBases()]);
      toast.toast({ variant: 'success', title: '文档已删除' });
    } catch (cause) {
      toast.toast({
        title: '删除失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    }
  };

  const handleDeleteBase = async (): Promise<void> => {
    if (!confirmDeleteBase) return;
    setDeletingBase(true);
    try {
      await deleteKnowledgeBase(confirmDeleteBase.id);
      setConfirmDeleteBase(null);
      setSelectedId(null);
      setDocuments(null);
      await loadBases();
      toast.toast({ variant: 'success', title: '知识库已删除' });
    } catch (cause) {
      toast.toast({
        title: '删除失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    } finally {
      setDeletingBase(false);
    }
  };

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Knowledge Bases"
        title="知识库"
        description="上传并切分业务文档建立混合检索索引，在对话调试台或 Agent 中直接引用。"
        badge={
          bases && !error ? (
            <Badge variant="secondary" className="font-mono tabular-nums">
              {bases.length} 个知识库
            </Badge>
          ) : null
        }
        actions={
          <Button size="sm" onClick={() => setShowCreate(true)}>
            <Plus className="size-4" aria-hidden="true" />
            新建知识库
          </Button>
        }
      />

      {error && bases?.length === 0 ? (
        <ErrorState
          variant="card"
          title="加载知识库失败"
          message={error}
          onRetry={() => void loadBases()}
        />
      ) : (
        <div className="grid gap-5 lg:grid-cols-[296px_1fr]">
          <KnowledgeSidebar
            bases={bases}
            filteredBases={filteredBases}
            selectedId={selectedId}
            search={search}
            onSearchChange={setSearch}
            onSelect={setSelectedId}
          />

          <KnowledgeDetailPanel
            selected={selected}
            documents={documents}
            loadingDocs={loadingDocs}
            uploading={uploading}
            onUploadFiles={handleUploadFiles}
            onDeleteDoc={handleDeleteDoc}
            onRequestDeleteBase={() => selected && setConfirmDeleteBase(selected)}
          />
        </div>
      )}

      <CreateDialog
        open={showCreate}
        onOpenChange={setShowCreate}
        onCreated={async (name) => {
          await loadBases();
          toast.toast({ variant: 'success', title: `知识库「${name}」已创建` });
        }}
      />

      <Dialog
        open={confirmDeleteBase !== null}
        onOpenChange={(open) => !open && setConfirmDeleteBase(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认删除知识库</DialogTitle>
            <DialogDescription>
              将永久移除「{confirmDeleteBase?.name}」及其所有文档片段与向量索引，此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setConfirmDeleteBase(null)}
              disabled={deletingBase}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              onClick={() => void handleDeleteBase()}
              disabled={deletingBase}
            >
              {deletingBase ? <Spinner size="sm" /> : null}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function KnowledgeSidebar({
  bases,
  filteredBases,
  selectedId,
  search,
  onSearchChange,
  onSelect,
}: {
  bases: KnowledgeBaseDto[] | null;
  filteredBases: KnowledgeBaseDto[];
  selectedId: string | null;
  search: string;
  onSearchChange: (value: string) => void;
  onSelect: (id: string) => void;
}) {
  return (
    <Card className="h-fit">
      <CardContent className="space-y-3 p-3.5">
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="筛选知识库…"
            className="h-8 pl-8 text-xs"
          />
        </div>

        {bases === null ? (
          <div className="space-y-2">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
        ) : bases.length === 0 ? (
          <EmptyState
            className="py-10"
            icon={<Database className="size-5" aria-hidden="true" />}
            title="还没有知识库"
            description="新建知识库后即可上传文档。"
          />
        ) : filteredBases.length === 0 ? (
          <p className="py-8 text-center text-xs text-muted-foreground">没有匹配的知识库</p>
        ) : (
          <ul className="space-y-1">
            {filteredBases.map((base) => {
              const active = base.id === selectedId;
              return (
                <li key={base.id}>
                  <button
                    type="button"
                    onClick={() => onSelect(base.id)}
                    className={cn(
                      'w-full rounded-xl border px-3 py-2.5 text-left transition-all',
                      active
                        ? 'border-accent/55 bg-brand-50/75 shadow-[0_1px_2px_rgba(201,100,66,0.08)]'
                        : 'border-transparent hover:bg-surface/80',
                    )}
                  >
                    <span className="block truncate text-sm font-medium text-foreground">
                      {base.name}
                    </span>
                    <span className="mt-0.5 block font-mono text-[11px] tabular-nums text-muted-foreground">
                      {base.documentCount ?? 0} 文档 · {base.chunkCount ?? 0} 片段
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function KnowledgeDetailPanel({
  selected,
  documents,
  loadingDocs,
  uploading,
  onUploadFiles,
  onDeleteDoc,
  onRequestDeleteBase,
}: {
  selected: KnowledgeBaseDto | null;
  documents: DocumentDto[] | null;
  loadingDocs: boolean;
  uploading: boolean;
  onUploadFiles: (files: FileList | File[]) => Promise<void>;
  onDeleteDoc: (id: string) => Promise<void>;
  onRequestDeleteBase: () => void;
}) {
  const [copiedId, setCopiedId] = useState(false);

  const handleCopyId = async (id: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 2000);
    } catch {
      // 忽略剪贴板权限受限
    }
  };

  return (
    <Card>
      <CardContent className="space-y-5 p-5 sm:p-6">
        {!selected ? (
          <EmptyState
            className="py-16"
            icon={<FileText className="size-5" aria-hidden="true" />}
            title="选择一个知识库"
            description="从左侧列表选择已有知识库，或点击右上角新建。"
          />
        ) : (
          <>
            <div className="flex flex-col gap-4 border-b border-border/80 pb-5 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-semibold tracking-[-0.02em] text-foreground">
                    {selected.name}
                  </h2>
                  <button
                    type="button"
                    onClick={() => void handleCopyId(selected.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                    title="复制知识库 ID"
                  >
                    {copiedId ? (
                      <Check className="size-3 text-[#1e6b45]" aria-hidden="true" />
                    ) : (
                      <Copy className="size-3" aria-hidden="true" />
                    )}
                    {copiedId ? '已复制 ID' : `${selected.id.slice(0, 12)}…`}
                  </button>
                </div>
                {selected.description ? (
                  <p className="text-sm text-muted-foreground">{selected.description}</p>
                ) : null}
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  <Badge variant="outline" className="font-mono">
                    {selected.embeddingModel}
                  </Badge>
                  <Badge variant="secondary" className="font-mono">
                    {selected.dimensions} 维
                  </Badge>
                  <Badge variant="secondary" className="font-mono">
                    分块 {selected.chunkSize} / 重叠 {selected.chunkOverlap}
                  </Badge>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" asChild>
                  <Link href="/playground">
                    <MessageSquare className="size-3.5 text-accent" aria-hidden="true" />
                    去对话提问
                  </Link>
                </Button>
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label="删除知识库"
                  onClick={onRequestDeleteBase}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <DocumentDropZone uploading={uploading} onUploadFiles={onUploadFiles} />

            <div className="space-y-2.5">
              <h3 className="text-sm font-medium text-foreground">
                文档列表{documents ? `（${documents.length}）` : ''}
              </h3>

              {loadingDocs && documents === null ? (
                <div className="space-y-2">
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : documents && documents.length > 0 ? (
                <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                  {documents.map((doc) => (
                    <li
                      key={doc.id}
                      className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface/40"
                    >
                      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface text-muted-foreground">
                        <FileText className="size-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-foreground">{doc.name}</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          <span className="font-mono tabular-nums">
                            {doc.sizeBytes !== null ? formatBytes(doc.sizeBytes) : '—'}
                            {doc.tokenCount !== null ? ` · ${doc.tokenCount} tokens` : ''}
                          </span>
                          {doc.errorMessage ? (
                            <span className="ml-2 text-destructive">{doc.errorMessage}</span>
                          ) : null}
                        </p>
                      </div>
                      <DocStatusBadge status={doc.status} />
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={`删除 ${doc.name}`}
                        onClick={() => void onDeleteDoc(doc.id)}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="rounded-xl border border-dashed border-border bg-surface/30 py-8 text-center text-xs text-muted-foreground">
                  该知识库还没有文档，通过上方区域上传第一份资料。
                </div>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function DocumentDropZone({
  uploading,
  onUploadFiles,
}: {
  uploading: boolean;
  onUploadFiles: (files: FileList | File[]) => Promise<void>;
}) {
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    await onUploadFiles(files);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  return (
    <section
      aria-label="文档拖拽上传区域"
      onDragOver={(event) => {
        event.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setIsDragging(false);
        void handleFiles(event.dataTransfer.files);
      }}
      className={cn(
        'flex flex-col items-center justify-center gap-2.5 rounded-2xl border-2 border-dashed p-6 text-center transition-colors',
        isDragging
          ? 'border-accent bg-brand-50/70'
          : 'border-border bg-surface/45 hover:border-border-strong',
      )}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        accept={ACCEPTED_EXT}
        onChange={(event) => void handleFiles(event.target.files)}
      />

      <span className="grid size-10 place-items-center rounded-xl border border-border bg-card text-accent">
        {uploading ? <Spinner size="sm" /> : <Upload className="size-4" aria-hidden="true" />}
      </span>

      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">
          {uploading ? '正在上传并提交索引队列…' : '拖放文档到这里，或点击选择文件'}
        </p>
        <p className="text-xs text-muted-foreground">
          扫描件 PDF 需先完成 OCR；Word（docx）暂未支持
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-1.5">
        {SUPPORTED_TYPES.map((ext) => (
          <span
            key={ext}
            className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
          >
            {ext}
          </span>
        ))}
      </div>

      <Button
        size="sm"
        variant="outline"
        disabled={uploading}
        onClick={() => fileInputRef.current?.click()}
        className="mt-1"
      >
        <Upload className="size-3.5" aria-hidden="true" />
        选择文件上传
      </Button>
    </section>
  );
}

function DocStatusBadge({ status }: { status: DocumentDto['status'] }) {
  switch (status) {
    case 'READY':
      return <Badge variant="success">已索引</Badge>;
    case 'PROCESSING':
      return (
        <Badge variant="info">
          <Spinner size="sm" />
          处理中
        </Badge>
      );
    case 'FAILED':
      return <Badge variant="destructive">失败</Badge>;
    default:
      return <Badge variant="secondary">排队中</Badge>;
  }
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
        setError('当前工作区还没有活跃项目，请先在「项目」页面创建一个。');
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
              默认采用 1536 维嵌入向量，分块 800 token / 重叠 120 token。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {error ? <ErrorState title="创建失败" message={error} /> : null}

            <div className="space-y-1.5">
              <Label htmlFor="kb-name">知识库名称</Label>
              <Input
                id="kb-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：产品操作手册"
                autoFocus
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="kb-desc">描述（选填）</Label>
              <Textarea
                id="kb-desc"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="说明这个知识库包含哪些文档及适用场景"
                rows={3}
              />
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={!name.trim() || submitting}>
              {submitting ? <Spinner size="sm" /> : null}
              创建知识库
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
