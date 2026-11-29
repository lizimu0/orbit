'use client';

import {
  Badge,
  Button,
  Card,
  CardContent,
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
import { Calendar, KeyRound, Plus, Trash2, Users, Webhook } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { PageHeader } from '@/components/page-header';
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

export function SettingsView() {
  const [tab, setTab] = useState<'members' | 'keys' | 'webhooks'>('members');

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Workspace Settings"
        title="工作区设置"
        description="管理团队成员权限、API 集成密钥与 Webhook 事件通知。密钥仅在创建时显示一次。"
      />

      <div className="inline-flex flex-wrap gap-1 rounded-xl border border-border bg-surface p-1">
        <TabButton active={tab === 'members'} onClick={() => setTab('members')} icon={Users}>
          成员与角色
        </TabButton>
        <TabButton active={tab === 'keys'} onClick={() => setTab('keys')} icon={KeyRound}>
          API Key
        </TabButton>
        <TabButton active={tab === 'webhooks'} onClick={() => setTab('webhooks')} icon={Webhook}>
          Webhook
        </TabButton>
      </div>

      {tab === 'members' ? <MemberSection /> : null}
      {tab === 'keys' ? <ApiKeySection /> : null}
      {tab === 'webhooks' ? <WebhookSection /> : null}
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
      className={
        active
          ? 'inline-flex items-center gap-2 rounded-lg bg-card px-3.5 py-1.5 text-sm font-medium text-foreground shadow-[0_1px_2px_rgba(25,24,21,0.06)]'
          : 'inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground'
      }
    >
      <Icon className={active ? 'size-4 text-accent' : 'size-4'} aria-hidden="true" />
      {children}
    </button>
  );
}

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
      toast.toast({ variant: 'success', title: `密钥「${key.name}」已吊销` });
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

  if (newSecret) {
    return (
      <Card>
        <CardContent className="p-5 sm:p-6">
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
      <ErrorState
        variant="card"
        title="加载 API Key 失败"
        message={error}
        onRetry={() => void load()}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          用于外部系统调用 Orbit API 与 SDK，建议按最小权限原则勾选作用域。
        </p>
        <Button size="sm" onClick={() => setCreating(true)}>
          <Plus className="size-4" aria-hidden="true" />
          新建密钥
        </Button>
      </div>

      {keys === null ? (
        <div className="space-y-2.5">
          <Skeleton className="h-20 w-full rounded-card" />
          <Skeleton className="h-20 w-full rounded-card" />
        </div>
      ) : keys.length === 0 ? (
        <Card className="border-dashed bg-surface/35 shadow-none">
          <EmptyState
            className="py-14"
            icon={<KeyRound className="size-5" aria-hidden="true" />}
            title="还没有 API Key"
            description="创建一个集成密钥，供业务后端安全调用你的知识库与 Agent。"
          />
        </Card>
      ) : (
        <ul className="space-y-2.5">
          {keys.map((key) => (
            <li key={key.id}>
              <Card>
                <CardContent className="flex flex-wrap items-center gap-4 p-4 sm:p-5">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold text-foreground">
                        {key.name}
                      </span>
                      <Badge variant={key.status === 'REVOKED' ? 'secondary' : 'success'}>
                        {key.status === 'REVOKED' ? '已吊销' : '生效中'}
                      </Badge>
                      <code className="rounded-md border border-border bg-surface px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                        {key.prefix}…
                      </code>
                    </div>

                    {key.scopes.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {key.scopes.map((scope) => (
                          <Badge key={scope} variant="outline" className="font-mono text-[10px]">
                            {scope}
                          </Badge>
                        ))}
                      </div>
                    ) : null}

                    <p className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                      <span>创建于 {formatDate(key.createdAt)}</span>
                      <span>
                        {key.lastUsedAt ? `最近使用 ${formatDate(key.lastUsedAt)}` : '尚未使用'}
                      </span>
                      {key.expiresAt ? (
                        <span className="inline-flex items-center gap-1">
                          <Calendar className="size-3" aria-hidden="true" />
                          {formatDate(key.expiresAt)} 过期
                        </span>
                      ) : null}
                    </p>
                  </div>

                  {key.status === 'ACTIVE' ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={revoking === key.id}
                      onClick={() => void handleRevoke(key)}
                      className="text-destructive hover:border-destructive-border hover:bg-destructive-soft"
                    >
                      {revoking === key.id ? (
                        <Spinner size="sm" />
                      ) : (
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      )}
                      吊销
                    </Button>
                  ) : null}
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
              权限留空表示授予全部默认权限；生产环境建议仅勾选必需的作用域。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {error ? <ErrorState title="创建失败" message={error} /> : null}

            <div className="space-y-1.5">
              <Label htmlFor="key-name">密钥名称</Label>
              <Input
                id="key-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：生产环境后端服务"
                autoFocus
              />
            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">访问权限</legend>
              <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1 soft-scrollbar">
                {API_KEY_SCOPES.map((scope) => (
                  <label
                    key={scope.value}
                    className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-surface/40 p-2.5 transition-colors hover:bg-surface"
                  >
                    <input
                      type="checkbox"
                      checked={scopes.includes(scope.value)}
                      onChange={() => toggleScope(scope.value)}
                      className="mt-0.5 size-3.5 shrink-0 accent-accent"
                    />
                    <span className="text-xs">
                      <span className="font-medium text-foreground">{scope.label}</span>
                      <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                        {scope.value}
                      </span>
                      <span className="mt-0.5 block text-muted-foreground">
                        {scope.description}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={!name.trim() || submitting}>
              {submitting ? <Spinner size="sm" /> : null}
              创建密钥
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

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
      toast.toast({ variant: 'success', title: 'Webhook 已删除' });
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
        <CardContent className="p-5 sm:p-6">
          <SecretReveal
            title="Webhook 已创建"
            description={`接收地址：${newSecret.endpoint.url}`}
            secret={newSecret.secret}
            usage={
              '验签方式：\n' +
              '1. 从请求头 X-Orbit-Signature 取出 t 与 v1\n' +
              '2. 检查 |now - t| < 300 秒（防重放）\n' +
              '3. 用本密钥对 `<t>.<rawBody>` 计算 HMAC-SHA256\n' +
              '4. 与 v1 做常量时间比较（务必基于原始请求体字节验签）'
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
      <ErrorState
        variant="card"
        title="加载 Webhook 失败"
        message={error}
        onRetry={() => void load()}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          异步任务完成或到达配额阈值时主动推送签名通知，投递失败自动指数退避重试。
        </p>
        <Button size="sm" onClick={() => setCreating(true)}>
          <Plus className="size-4" aria-hidden="true" />
          新建 Webhook
        </Button>
      </div>

      {endpoints === null ? (
        <div className="space-y-2.5">
          <Skeleton className="h-20 w-full rounded-card" />
          <Skeleton className="h-20 w-full rounded-card" />
        </div>
      ) : endpoints.length === 0 ? (
        <Card className="border-dashed bg-surface/35 shadow-none">
          <EmptyState
            className="py-14"
            icon={<Webhook className="size-5" aria-hidden="true" />}
            title="还没有 Webhook 端点"
            description="配置接收地址后，Agent 运行完成或文档完成索引时会自动触发通知。"
          />
        </Card>
      ) : (
        <ul className="space-y-2.5">
          {endpoints.map((endpoint) => (
            <li key={endpoint.id}>
              <Card>
                <CardContent className="flex flex-wrap items-center gap-4 p-4 sm:p-5">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-mono text-xs font-medium text-foreground">
                        {endpoint.url}
                      </span>
                      <Badge variant={endpoint.isActive ? 'success' : 'secondary'}>
                        {endpoint.isActive ? '启用中' : '已停用'}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {endpoint.events.length > 0 ? (
                        endpoint.events.map((ev) => (
                          <Badge key={ev} variant="outline" className="font-mono text-[10px]">
                            {ev}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-xs text-muted-foreground">订阅全部事件</span>
                      )}
                      <span className="text-xs text-muted-foreground">
                        · 创建于 {formatDate(endpoint.createdAt)}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="outline" onClick={() => void handleToggle(endpoint)}>
                      {endpoint.isActive ? '停用' : '启用'}
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label="删除 Webhook"
                      onClick={() => void handleDelete(endpoint)}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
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
              接收端必须使用 HTTPS（localhost 开发环境除外）。未勾选事件时默认订阅全部。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {error ? <ErrorState title="创建失败" message={error} /> : null}

            <div className="space-y-1.5">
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
              <legend className="text-sm font-medium text-foreground">订阅事件</legend>
              <div className="space-y-1.5">
                {WEBHOOK_EVENTS.map((event) => (
                  <label
                    key={event.value}
                    className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-border bg-surface/40 px-3 py-2 text-xs transition-colors hover:bg-surface"
                  >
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
                      className="size-3.5 shrink-0 accent-accent"
                    />
                    <span className="font-medium text-foreground">{event.label}</span>
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                      {event.value}
                    </span>
                  </label>
                ))}
              </div>
              {events.length === 0 ? (
                <p className="text-xs text-muted-foreground">未勾选任何事件 = 订阅全部事件</p>
              ) : null}
            </fieldset>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={!url.trim() || submitting}>
              {submitting ? <Spinner size="sm" /> : null}
              创建端点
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
