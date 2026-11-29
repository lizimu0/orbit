'use client';

import { Badge, Button, Card, CardContent, Spinner } from '@orbit/ui';
import { AlertCircle, CheckCircle2, Mail } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { ErrorState } from '@/components/error-state';
import { LogoLink } from '@/components/logo';
import { apiClient, toErrorMessage } from '@/lib/api-client';
import {
  acceptInvitation,
  type InvitationPreview,
  previewInvitation,
  ROLE_LABEL,
} from '@/lib/members-api';

/**
 * 接受邀请页面：支持预览、未登录回跳、已登录一键加入。
 */
export function AcceptInviteView() {
  const router = useRouter();
  const [token, setToken] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    /**
     * ⚠️ `get()` 在没有该参数时返回 **null**，不是空串。
     *
     *   而 `token` 的初值也是 `null`，于是下面的
     *   `if (token === null) return;` 无法区分两种状态：
     *     - 还没读 URL（真正的初始态）
     *     - 读了但 URL 里没有 token
     *
     *   结果是**永远停在"加载中"，且不给出任何提示** ——
     *   用户打开一个缺 token 的链接，页面会一直转圈。
     *   （代码里 `if (token === '')` 那个分支永远不会被执行到。）
     *
     *   用空串明确表达"读过了，但没有值"。
     */
    setToken(params.get('token') ?? '');
  }, []);
  const [preview, setPreview] = useState<InvitationPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [accepted, setAccepted] = useState<{
    tenantName: string;
    role: string;
    alreadyMember: boolean;
  } | null>(null);
  const [isLoggedIn, setIsLoggedIn] = useState<boolean | null>(null);

  const load = useCallback(async (inviteToken: string): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const info = await previewInvitation(inviteToken);
      setPreview(info);
    } catch (cause) {
      setError(toErrorMessage(cause, '邀请链接无效'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void apiClient
      .get<{ user?: { id: string } }>('/auth/me')
      .then((result) => setIsLoggedIn(Boolean(result?.user)))
      .catch(() => setIsLoggedIn(false));
  }, []);

  useEffect(() => {
    if (token === null) return;
    if (token === '') {
      setError('链接缺少邀请凭据，请检查是否复制完整。');
      setLoading(false);
      return;
    }
    void load(token);
  }, [token, load]);

  const handleAccept = async (): Promise<void> => {
    if (!token || accepting) return;
    setAccepting(true);
    setError(null);
    try {
      const result = await acceptInvitation(token);
      setAccepted({
        tenantName: result.tenantName,
        role: result.role,
        alreadyMember: result.alreadyMember,
      });
    } catch (cause) {
      setError(toErrorMessage(cause, '接受邀请失败'));
    } finally {
      setAccepting(false);
    }
  };

  if (loading) {
    return (
      <InviteShell>
        <div className="flex items-center justify-center gap-2.5 py-6 text-sm text-muted-foreground">
          <Spinner size="sm" />
          <span>正在核验邀请信息…</span>
        </div>
      </InviteShell>
    );
  }

  if (error && !preview) {
    return (
      <InviteShell>
        <div className="text-center">
          <span className="mx-auto grid size-11 place-items-center rounded-2xl border border-destructive-border bg-destructive-soft text-destructive">
            <AlertCircle className="size-5" aria-hidden="true" />
          </span>
          <h1 className="mt-4 font-serif text-xl font-medium">无法打开邀请</h1>
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{error}</p>
          <div className="mt-6 flex justify-center gap-2">
            <Button variant="outline" asChild>
              <Link href="/login">返回登录</Link>
            </Button>
          </div>
        </div>
      </InviteShell>
    );
  }

  if (accepted) {
    return (
      <InviteShell>
        <div className="text-center">
          <span className="mx-auto grid size-11 place-items-center rounded-2xl border border-success-border bg-success-soft text-success">
            <CheckCircle2 className="size-5" aria-hidden="true" />
          </span>
          <h1 className="mt-4 font-serif text-xl font-medium">
            {accepted.alreadyMember ? '你已在该工作区' : '欢迎加入工作区'}
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            {accepted.tenantName} ·{' '}
            {ROLE_LABEL[accepted.role as keyof typeof ROLE_LABEL] ?? accepted.role}
          </p>
          <Button className="mt-6 w-full" onClick={() => router.push('/dashboard')}>
            进入控制台
          </Button>
        </div>
      </InviteShell>
    );
  }

  if (!preview) return null;

  if (preview.accepted) {
    return (
      <InviteShell>
        <div className="text-center">
          <span className="mx-auto grid size-11 place-items-center rounded-2xl border border-border bg-surface text-muted-foreground">
            <CheckCircle2 className="size-5" aria-hidden="true" />
          </span>
          <h1 className="mt-4 font-serif text-xl font-medium">这个邀请已被使用</h1>
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
            如果你已经是 {preview.tenantName} 的成员，直接登录即可访问。
          </p>
          <Button variant="outline" className="mt-6 w-full" asChild>
            <Link href="/login">前往登录</Link>
          </Button>
        </div>
      </InviteShell>
    );
  }

  if (preview.expired) {
    return (
      <InviteShell>
        <div className="text-center">
          <span className="mx-auto grid size-11 place-items-center rounded-2xl border border-warning-border bg-warning-soft text-warning">
            <AlertCircle className="size-5" aria-hidden="true" />
          </span>
          <h1 className="mt-4 font-serif text-xl font-medium">邀请已过期</h1>
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
            邀请链接 7 天内有效。请联系 {preview.tenantName} 的管理员重新发送。
          </p>
          <Button variant="outline" className="mt-6 w-full" asChild>
            <Link href="/login">返回登录</Link>
          </Button>
        </div>
      </InviteShell>
    );
  }

  const nextUrl = `/accept-invite?token=${token ?? ''}`;

  return (
    <InviteShell>
      <div className="text-center">
        <span className="mx-auto grid size-11 place-items-center rounded-2xl border border-brand-200 bg-brand-50 text-accent">
          <Mail className="size-5" aria-hidden="true" />
        </span>
        <h1 className="mt-4 font-serif text-2xl font-medium tracking-[-0.02em]">
          加入 {preview.tenantName}
        </h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          {preview.invitedByName ? `${preview.invitedByName} 邀请你` : '你受邀'}成为团队成员
        </p>
      </div>

      <dl className="mt-6 space-y-2.5 rounded-xl border border-border bg-surface/65 p-4 text-xs">
        <div className="flex items-center justify-between gap-2">
          <dt className="text-muted-foreground">工作区</dt>
          <dd className="font-medium text-foreground">{preview.tenantName}</dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-muted-foreground">分配角色</dt>
          <dd>
            <Badge variant="default">{ROLE_LABEL[preview.role]}</Badge>
          </dd>
        </div>
        <div className="flex items-center justify-between gap-2">
          <dt className="text-muted-foreground">受邀邮箱</dt>
          <dd className="truncate font-mono text-foreground">{preview.email}</dd>
        </div>
      </dl>

      <div className="mt-6 space-y-3">
        {isLoggedIn === false ? (
          <>
            <p className="text-center text-xs text-muted-foreground">
              请先使用 <span className="font-mono text-foreground">{preview.email}</span> 登录或注册
            </p>
            <div className="grid grid-cols-2 gap-2.5">
              <Button variant="outline" asChild>
                <Link href={{ pathname: '/login', query: { email: preview.email, next: nextUrl } }}>
                  登录
                </Link>
              </Button>
              <Button asChild>
                <Link
                  href={{ pathname: '/register', query: { email: preview.email, next: nextUrl } }}
                >
                  注册账号
                </Link>
              </Button>
            </div>
          </>
        ) : (
          <Button
            className="w-full"
            size="lg"
            disabled={accepting}
            onClick={() => void handleAccept()}
          >
            {accepting ? <Spinner size="sm" /> : null}
            {accepting ? '正在加入…' : '接受邀请并加入'}
          </Button>
        )}

        {error ? <ErrorState title="无法接受邀请" message={error} /> : null}
      </div>
    </InviteShell>
  );
}

function InviteShell({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center bg-background px-4 py-10">
      <div className="mb-6">
        <LogoLink />
      </div>
      <Card className="w-full max-w-[420px] border-border bg-card shadow-[0_14px_40px_-20px_rgba(25,24,21,0.14)]">
        <CardContent className="p-6 sm:p-7">{children}</CardContent>
      </Card>
    </main>
  );
}
