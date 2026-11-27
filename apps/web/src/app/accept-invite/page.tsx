'use client';

import { Button, Card, CardContent, cn, Spinner } from '@orbit/ui';
import { AlertCircle, CheckCircle2, Loader2, Mail } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { apiClient, toErrorMessage } from '@/lib/api-client';
import {
  acceptInvitation,
  type InvitationPreview,
  previewInvitation,
  ROLE_LABEL,
} from '@/lib/members-api';

/**
 * 接受邀请页面。
 *
 * ── 为什么需要「预览」这一步 ──
 *
 * 用户点链接时可能：
 *   1. 还没注册账号 → 需要先知道「这是哪个组织邀请我、什么角色」才知道要不要注册
 *   2. 已经登录但登错了账号 → 需要在上报错前就意识到
 *
 * 所以先调用公开的 preview 接口展示信息，再让用户决定。
 * 直接 POST 接受会让未登录用户看到一个莫名其妙的 401。
 *
 * ── 三种状态 ──
 *   - 未登录：展示邀请信息 + 去登录/注册（带回跳地址）
 *   - 已登录但邮箱不符：明确告知「这个邀请是发给别人的」
 *   - 成功：展示加入的工作区与角色，引导进入
 */
export default function AcceptInvitePage() {
  const router = useRouter();
  const [token, setToken] = useState<string | null>(null);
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

  // 从 URL 取 token（不用 useSearchParams：静态渲染时要求 Suspense 边界）
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setToken(params.get('token'));
  }, []);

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

  // 判断登录态：调用 /auth/me，401 说明未登录。
  //
  // ⚠️ 这里必须用 api-client 的 request()，不能用裸 fetch：
  //   1. 裸 fetch 没有超时 —— 后端挂起时页面永久卡在「加载中」
  //   2. 相对路径 `/v1/auth/me` 会打到**前端自己的服务器**（Next），
  //      得到 404 而不是后端响应。API_BASE_URL 才能指向后端。
  //   这两个问题都是浏览器 E2E 抓到的（页面 goto 20 秒超时）。
  useEffect(() => {
    void apiClient
      .get<{ user?: { id: string } }>('/auth/me')
      .then((result) => setIsLoggedIn(Boolean(result?.user)))
      .catch(() => setIsLoggedIn(false));
  }, []);

  useEffect(() => {
    if (token === null) return;
    if (token === '') {
      setError('链接缺少邀请凭据。请检查是否复制完整。');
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

  // --- 加载中 ---
  if (loading) {
    return (
      <CenteredCard>
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />
          正在读取邀请信息…
        </div>
      </CenteredCard>
    );
  }

  // --- 链接无效 ---
  if (error && !preview) {
    return (
      <CenteredCard>
        <AlertCircle className="mx-auto size-10 text-destructive" />
        <h1 className="mt-3 text-center text-lg font-semibold">无法打开邀请</h1>
        <p className="mt-1 text-center text-sm text-muted-foreground">{error}</p>
        <div className="mt-4 flex justify-center">
          <Button variant="outline" asChild>
            <Link href="/login">返回登录</Link>
          </Button>
        </div>
      </CenteredCard>
    );
  }

  // --- 成功 ---
  if (accepted) {
    return (
      <CenteredCard>
        <CheckCircle2 className="mx-auto size-10 text-emerald-600" />
        <h1 className="mt-3 text-center text-lg font-semibold">
          {accepted.alreadyMember ? '你已在该工作区' : '已加入工作区'}
        </h1>
        <p className="mt-1 text-center text-sm text-muted-foreground">
          {accepted.tenantName} ·{' '}
          {ROLE_LABEL[accepted.role as keyof typeof ROLE_LABEL] ?? accepted.role}
        </p>
        <div className="mt-4 flex justify-center">
          <Button onClick={() => router.push('/dashboard')}>进入工作区</Button>
        </div>
      </CenteredCard>
    );
  }

  if (!preview) return null;

  // --- 已过期 / 已接受 ---
  if (preview.accepted) {
    return (
      <CenteredCard>
        <CheckCircle2 className="mx-auto size-10 text-muted-foreground" />
        <h1 className="mt-3 text-center text-lg font-semibold">这个邀请已被使用</h1>
        <p className="mt-1 text-center text-sm text-muted-foreground">
          如果你已经是 {preview.tenantName} 的成员，直接登录即可。
        </p>
        <div className="mt-4 flex justify-center">
          <Button variant="outline" asChild>
            <Link href="/login">去登录</Link>
          </Button>
        </div>
      </CenteredCard>
    );
  }

  if (preview.expired) {
    return (
      <CenteredCard>
        <AlertCircle className="mx-auto size-10 text-amber-600" />
        <h1 className="mt-3 text-center text-lg font-semibold">邀请已过期</h1>
        <p className="mt-1 text-center text-sm text-muted-foreground">
          邀请链接 7 天内有效。请联系 {preview.tenantName} 的管理员重新发送。
        </p>
        <div className="mt-4 flex justify-center">
          <Button variant="outline" asChild>
            <Link href="/login">返回登录</Link>
          </Button>
        </div>
      </CenteredCard>
    );
  }

  // --- 邀请信息 + 接受按钮 ---
  return (
    <CenteredCard>
      <Mail className="mx-auto size-10 text-primary" />
      <h1 className="mt-3 text-center text-lg font-semibold">加入 {preview.tenantName}</h1>
      <p className="mt-1 text-center text-sm text-muted-foreground">
        {preview.invitedByName ? `${preview.invitedByName} 邀请你` : '你被邀请'}以
        <span className="mx-1 font-medium text-foreground">{ROLE_LABEL[preview.role]}</span>
        身份加入
      </p>

      <dl className="mt-4 space-y-1.5 rounded-md bg-muted/50 px-3 py-2 text-xs">
        <div className="flex justify-between">
          <dt className="text-muted-foreground">工作区</dt>
          <dd className="font-medium">{preview.tenantName}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted-foreground">角色</dt>
          <dd className="font-medium">{ROLE_LABEL[preview.role]}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted-foreground">邀请邮箱</dt>
          <dd className="font-mono">{preview.email}</dd>
        </div>
      </dl>

      <div className="mt-4 space-y-2">
        {isLoggedIn === false ? (
          <>
            <p className="text-center text-xs text-muted-foreground">
              请先用 <span className="font-mono">{preview.email}</span> 登录或注册
            </p>
            <div className="flex justify-center gap-2">
              <Button variant="outline" asChild>
                <Link href={`/login?next=${encodeURIComponent(`/accept-invite?token=${token}`)}`}>
                  登录
                </Link>
              </Button>
              <Button asChild>
                <Link
                  href={`/register?email=${encodeURIComponent(preview.email)}&next=${encodeURIComponent(`/accept-invite?token=${token}`)}`}
                >
                  注册新账号
                </Link>
              </Button>
            </div>
          </>
        ) : (
          <Button className="w-full" disabled={accepting} onClick={() => void handleAccept()}>
            {accepting && <Loader2 className="mr-2 size-4 animate-spin" />}
            接受邀请
          </Button>
        )}

        {error && (
          <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <AlertCircle className="mt-0.5 size-3 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>
    </CenteredCard>
  );
}

function CenteredCard({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-surface px-4">
      <Card className={cn('w-full max-w-sm')}>
        <CardContent className="p-6">{children}</CardContent>
      </Card>
    </main>
  );
}
