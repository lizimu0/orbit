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
  Calendar,
  CheckCircle2,
  KeyRound,
  Plus,
  RefreshCw,
  Trash2,
  Users,
  Webhook,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { SecretReveal } from '@/components/secret-reveal';
import { MemberSection } from '@/components/settings/member-section';
import { toErrorMessage } from '@/lib/api-client';
import {
  API_KEY_SCOPES,
  type ApiKeySummary,
  createApiKey,
  createWebhook,
  deleteWebhook,
  listApiKeys,
  listWebhooks,
  revokeApiKey,
  setWebhookActive,
  WEBHOOK_EVENTS,
  type WebhookEndpoint,
} from '@/lib/credentials-api';

/**
 * 设置页：API Key 与 Webhook 管理。
 *
 * 这两个功能共享同一个 UX 约束：密钥只显示一次。
 * 所以创建流程统一为「填表 → 展示密钥（强制确认）→ 回到列表」。
 */
export default function SettingsPage() {
  const [tab, setTab] = useState<'members' | 'keys' | 'webhooks'>('members');

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold">设置</h1>
        <p className="text-sm text-muted-foreground">
          管理对外集成凭证。密钥只在创建时显示一次，请务必妥善保存。
        </p>
      </div>

      {/* Tab 切换 */}
      <div className="flex gap-1 border-b border-border">
        <TabButton active={tab === 'members'} onClick={() => setTab('members')} icon={Users}>
          成员
        </TabButton>
        <TabButton active={tab === 'keys'} onClick={() => setTab('keys')} icon={KeyRound}>
          API Key
        </TabButton>
        <TabButton active={tab === 'webhooks'} onClick={() => setTab('webhooks')} icon={Webhook}>
          Webhook
        </TabButton>
      </div>

      {tab === 'members' && <MemberSection />}
      {tab === 'keys' && <ApiKeySection />}
      {tab === 'webhooks' && <WebhookSection />}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  icon: Icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: typeof KeyRound;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm transition-colors',
        active
          ? 'border-primary font-medium text-primary'
          : 'border-transparent text-muted-foreground hover:text-foreground',
      )}
    >
      <Icon className="size-4" />
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// API Key
// ---------------------------------------------------------------------------

function ApiKeySection() {
  const toast = useToast();
  const [keys, setKeys] = useState<ApiKeySummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newSecret, setNewSecret] = useState<{ token: string; key: ApiKeySummary } | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setKeys(await listApiKeys());
    } catch (cause) {
      setError(toErrorMessage(cause, '加载 API Key 失败'));
      setKeys([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRevoke = async (key: ApiKeySummary): Promise<void> => {
    setRevoking(key.id);
    try {
      await revokeApiKey(key.id);
      await load();
      toast.toast({ title: `密钥「${key.name}」已吊销` });
    } catch (cause) {
      toast.toast({
        title: '吊销失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    } finally {
      setRevoking(null);
    }
  };

  // 创建成功后展示密钥（替换整个列表视图）
  if (newSecret) {
    return (
      <Card>
        <CardContent className="p-4">
          <SecretReveal
            title="API Key 已创建"
            description={`名称：${newSecret.key.name}`}
            secret={newSecret.token}
            usage={
              '用法：在请求头中带上 Authorization: Bearer <密钥>。\n' +
              // biome-ignore lint/suspicious/noTemplateCurlyInString: 文档示例，KEY 是占位符
              '示例：curl -H "Authorization: Bearer ${KEY}" https://api.example.com/v1/chat'
            }
            onAcknowledge={() => {
              setNewSecret(null);
              void load();
            }}
          />
        </CardContent>
      </Card>
    );
  }

  if (error && keys?.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
          <AlertCircle className="size-8 text-destructive" />
          <p className="text-sm text-muted-foreground">{error}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="mr-2 size-4" />
            重试
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          用于外部系统调用接口。权限按需授予，遵循最小权限原则。
        </p>
        <Button size="sm" onClick={() => setCreating(true)}>
          <Plus className="mr-2 size-4" />
          新建密钥
        </Button>
      </div>

      {keys === null ? (
        <div className="space-y-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : keys.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={<KeyRound className="size-6" />}
              title="还没有 API Key"
              description="创建一个，让外部系统能调用你的 Agent 与知识库。"
            />
          </CardContent>
        </Card>
      ) : (
        <ul className="space-y-2">
          {keys.map((key) => (
            <li key={key.id}>
              <Card>
                <CardContent className="flex flex-wrap items-center gap-3 p-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{key.name}</span>
                      <KeyStatusBadge status={key.status} />
                    </div>
                    <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                      {key.prefix}…
                      {key.scopes.length > 0 && (
                        <span className="ml-2">权限：{key.scopes.join(', ')}</span>
                      )}
                    </p>
                    <p className="mt-0.5 flex items-center gap-3 text-xs text-muted-foreground">
                      <span>创建于 {formatDate(key.createdAt)}</span>
                      <span>
                        {key.lastUsedAt ? `最近使用 ${formatDate(key.lastUsedAt)}` : '尚未使用'}
                      </span>
                      {key.expiresAt && (
                        <span className="flex items-center gap-0.5">
                          <Calendar className="size-3" />
                          {formatDate(key.expiresAt)} 过期
                        </span>
                      )}
                    </p>
                  </div>

                  {key.status === 'ACTIVE' && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={revoking === key.id}
                      onClick={() => void handleRevoke(key)}
                    >
                      {revoking === key.id ? (
                        <Spinner className="mr-1 size-3" />
                      ) : (
                        <Trash2 className="mr-1 size-3" />
                      )}
                      吊销
                    </Button>
                  )}
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}

      <CreateKeyDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(result) => {
          setCreating(false);
          setNewSecret(result);
        }}
      />
    </div>
  );
}

function KeyStatusBadge({ status }: { status: ApiKeySummary['status'] }) {
  if (status === 'REVOKED') {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
        <XCircle className="size-3" />
        已吊销
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-600">
      <CheckCircle2 className="size-3" />
      生效中
    </span>
  );
}

function CreateKeyDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (result: { token: string; key: ApiKeySummary }) => void;
}) {
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleScope = (value: string): void => {
    setScopes((prev) =>
      prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value],
    );
  };

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!name.trim() || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const result = await createApiKey({
        name: name.trim(),
        ...(scopes.length > 0 ? { scopes } : {}),
      });
      onCreated(result);
      setName('');
      setScopes([]);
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
            <DialogTitle>新建 API Key</DialogTitle>
            <DialogDescription>
              权限留空表示授予全部默认权限。建议只勾选实际需要的。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="key-name">名称</Label>
              <Input
                id="key-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="如：生产环境后端"
                autoFocus
              />
            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">权限</legend>
              <div className="space-y-1.5">
                {API_KEY_SCOPES.map((scope) => (
                  <label
                    key={scope.value}
                    className="flex cursor-pointer items-start gap-2 rounded px-1 py-0.5 hover:bg-muted/50"
                  >
                    <input
                      type="checkbox"
                      checked={scopes.includes(scope.value)}
                      onChange={() => toggleScope(scope.value)}
                      className="mt-0.5 size-3.5 shrink-0"
                    />
                    <span className="text-xs">
                      <span className="font-medium">{scope.label}</span>
                      <span className="ml-1 font-mono text-muted-foreground">{scope.value}</span>
                      <span className="block text-muted-foreground">{scope.description}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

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

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

function WebhookSection() {
  const toast = useToast();
  const [endpoints, setEndpoints] = useState<WebhookEndpoint[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newSecret, setNewSecret] = useState<{ secret: string; endpoint: WebhookEndpoint } | null>(
    null,
  );

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      setEndpoints(await listWebhooks());
    } catch (cause) {
      setError(toErrorMessage(cause, '加载 Webhook 失败'));
      setEndpoints([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (endpoint: WebhookEndpoint): Promise<void> => {
    try {
      await setWebhookActive(endpoint.id, !endpoint.isActive);
      await load();
    } catch (cause) {
      toast.toast({
        title: '操作失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    }
  };

  const handleDelete = async (endpoint: WebhookEndpoint): Promise<void> => {
    try {
      await deleteWebhook(endpoint.id);
      await load();
      toast.toast({ title: '已删除' });
    } catch (cause) {
      toast.toast({
        title: '删除失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    }
  };

  if (newSecret) {
    return (
      <Card>
        <CardContent className="p-4">
          <SecretReveal
            title="Webhook 已创建"
            description={`接收地址：${newSecret.endpoint.url}`}
            secret={newSecret.secret}
            usage={
              '验签方式：\n' +
              '1. 从请求头 X-Orbit-Signature 取出 t 与 v1\n' +
              '2. 检查 |now - t| < 300 秒（防重放）\n' +
              '3. 用本密钥对 `${t}.${rawBody}` 计算 HMAC-SHA256\n' +
              '4. 与 v1 做常量时间比较\n\n' +
              '注意：必须用**原始请求体字节**验签，不要先 JSON.parse 再 stringify（键序会变）。'
            }
            onAcknowledge={() => {
              setNewSecret(null);
              void load();
            }}
          />
        </CardContent>
      </Card>
    );
  }

  if (error && endpoints?.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
          <AlertCircle className="size-8 text-destructive" />
          <p className="text-sm text-muted-foreground">{error}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="mr-2 size-4" />
            重试
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          异步任务完成时主动通知你的服务。失败会自动重试（指数退避）。
        </p>
        <Button size="sm" onClick={() => setCreating(true)}>
          <Plus className="mr-2 size-4" />
          新建 Webhook
        </Button>
      </div>

      {endpoints === null ? (
        <div className="space-y-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : endpoints.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={<Webhook className="size-6" />}
              title="还没有 Webhook"
              description="配置一个，Agent 运行结束后自动通知你的服务。"
            />
          </CardContent>
        </Card>
      ) : (
        <ul className="space-y-2">
          {endpoints.map((endpoint) => (
            <li key={endpoint.id}>
              <Card>
                <CardContent className="flex flex-wrap items-center gap-3 p-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono text-xs">{endpoint.url}</span>
                      {endpoint.isActive ? (
                        <span className="shrink-0 rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-600">
                          启用中
                        </span>
                      ) : (
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          已停用
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {endpoint.events.length > 0
                        ? `订阅：${endpoint.events.join(', ')}`
                        : '订阅全部事件'}
                      {' · '}
                      创建于 {formatDate(endpoint.createdAt)}
                    </p>
                  </div>

                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" onClick={() => void handleToggle(endpoint)}>
                      {endpoint.isActive ? '停用' : '启用'}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void handleDelete(endpoint)}>
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}

      <CreateWebhookDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(result) => {
          setCreating(false);
          setNewSecret(result);
        }}
      />
    </div>
  );
}

function CreateWebhookDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (result: { secret: string; endpoint: WebhookEndpoint }) => void;
}) {
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!url.trim() || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const result = await createWebhook({
        url: url.trim(),
        ...(events.length > 0 ? { events } : {}),
      });
      onCreated(result);
      setUrl('');
      setEvents([]);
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
            <DialogTitle>新建 Webhook</DialogTitle>
            <DialogDescription>
              必须使用 https（localhost 除外）。事件留空表示订阅全部。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="webhook-url">接收地址</Label>
              <Input
                id="webhook-url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://your-service.com/webhooks/orbit"
                autoFocus
              />
            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">订阅事件</legend>
              <div className="space-y-1">
                {WEBHOOK_EVENTS.map((event) => (
                  <label key={event.value} className="flex cursor-pointer items-center gap-2 px-1">
                    <input
                      type="checkbox"
                      checked={events.includes(event.value)}
                      onChange={() =>
                        setEvents((prev) =>
                          prev.includes(event.value)
                            ? prev.filter((item) => item !== event.value)
                            : [...prev, event.value],
                        )
                      }
                      className="size-3.5 shrink-0"
                    />
                    <span className="text-xs">
                      {event.label}
                      <span className="ml-1 font-mono text-muted-foreground">{event.value}</span>
                    </span>
                  </label>
                ))}
              </div>
              {events.length === 0 && (
                <p className="text-xs text-muted-foreground">未勾选 = 订阅全部事件</p>
              )}
            </fieldset>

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
            <Button type="submit" disabled={!url.trim() || submitting}>
              {submitting && <Spinner className="mr-2 size-4" />}
              创建
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('zh-CN');
  } catch {
    return iso;
  }
}
