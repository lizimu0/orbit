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
  Input,
  Label,
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  Mail,
  Plus,
  RefreshCw,
  Trash2,
  UserX,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toErrorMessage } from '@/lib/api-client';
import {
  changeMemberRole,
  type Invitation,
  inviteMember,
  listInvitations,
  listMembers,
  MEMBER_ROLES,
  type Member,
  type MemberRole,
  ROLE_LABEL,
  removeMember,
  revokeInvitation,
} from '@/lib/members-api';

/**
 * 成员与角色管理。
 *
 * ── UI 层的核心原则：主动禁用，而不是让用户点了才报错 ──
 *
 * 后端有三条硬约束（不能改自己、不能降级最后一个 OWNER、只有 OWNER 能授予 OWNER）。
 * 如果 UI 让用户点了按钮才收到 409，体验很差且容易误解为系统故障。
 *
 * 所以这里对每个约束都在 UI 上提前禁用并给出原因。
 * 后端仍然是最终防线（防绕过），但用户不该走到那一步。
 */
export function MemberSection() {
  const toast = useToast();
  const [data, setData] = useState<{
    items: Member[];
    currentUserId: string;
    hasOtherOwner: boolean;
  } | null>(null);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [newInvite, setNewInvite] = useState<{
    email: string;
    token: string;
    reused: boolean;
  } | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const [members, invites] = await Promise.all([listMembers(), listInvitations()]);
      setData(members);
      setInvitations(invites);
    } catch (cause) {
      setError(toErrorMessage(cause, '加载成员失败'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRoleChange = async (member: Member, role: MemberRole): Promise<void> => {
    setBusyUserId(member.userId);
    try {
      await changeMemberRole(member.userId, role);
      await load();
      toast.toast({ title: `${member.email} 的角色已改为${ROLE_LABEL[role]}` });
    } catch (cause) {
      toast.toast({
        title: '修改失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRemove = async (member: Member): Promise<void> => {
    setBusyUserId(member.userId);
    try {
      await removeMember(member.userId);
      await load();
      toast.toast({ title: `${member.email} 已移出工作区` });
    } catch (cause) {
      toast.toast({
        title: '移除失败',
        description: toErrorMessage(cause),
        variant: 'error',
      });
    } finally {
      setBusyUserId(null);
    }
  };

  if (error) {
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

  if (!data) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-20 w-full" />
      </div>
    );
  }

  const ownerCount = data.items.filter((m) => m.role === 'OWNER' && m.status === 'ACTIVE').length;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          成员的权限由角色决定。所有者拥有完全控制权。
        </p>
        <Button size="sm" onClick={() => setInviting(true)}>
          <Plus className="mr-2 size-4" />
          邀请成员
        </Button>
      </div>

      {/* 成员列表 */}
      <ul className="space-y-2">
        {data.items.map((member) => {
          const isSelf = member.userId === data.currentUserId;
          const isLastOwner =
            member.role === 'OWNER' && ownerCount <= 1 && member.status === 'ACTIVE';

          return (
            <li key={member.userId}>
              <Card>
                <CardContent className="flex flex-wrap items-center gap-3 p-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {member.name ?? member.email}
                      </span>
                      {isSelf && (
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                          你
                        </span>
                      )}
                      <StatusBadge status={member.status} />
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      {member.name ? `${member.email} · ` : ''}
                      {member.lastLoginAt
                        ? `最近登录 ${formatDate(member.lastLoginAt)}`
                        : '尚未登录'}
                    </p>
                  </div>

                  {/* 角色选择：自己/最后一个 OWNER 禁用 */}
                  <div className="flex items-center gap-2">
                    <select
                      value={member.role}
                      disabled={busyUserId === member.userId || isSelf || isLastOwner}
                      onChange={(event) =>
                        void handleRoleChange(member, event.target.value as MemberRole)
                      }
                      className="rounded-md border border-input bg-background px-2 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                      title={
                        isSelf
                          ? '不能修改自己的角色（防止把自己锁在门外）'
                          : isLastOwner
                            ? '这是唯一的所有者，不能降级'
                            : undefined
                      }
                    >
                      {MEMBER_ROLES.map((role) => (
                        <option key={role.value} value={role.value}>
                          {role.label}
                        </option>
                      ))}
                    </select>

                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busyUserId === member.userId || isSelf || isLastOwner}
                      onClick={() => void handleRemove(member)}
                      title={
                        isSelf ? '不能移除自己' : isLastOwner ? '不能移除唯一的所有者' : '移除成员'
                      }
                    >
                      {busyUserId === member.userId ? (
                        <Spinner className="size-3" />
                      ) : (
                        <UserX className="size-3" />
                      )}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </li>
          );
        })}
      </ul>

      {/* 待处理邀请 */}
      {invitations.length > 0 && (
        <Card>
          <CardContent className="p-4">
            <h3 className="mb-2 flex items-center gap-1.5 text-sm font-medium">
              <Mail className="size-4 text-muted-foreground" />
              待处理的邀请（{invitations.length}）
            </h3>
            <ul className="space-y-1.5">
              {invitations.map((invite) => (
                <li
                  key={invite.id}
                  className="flex items-center justify-between gap-2 rounded px-2 py-1.5 text-xs hover:bg-muted/50"
                >
                  <div className="min-w-0">
                    <span className="truncate font-medium">{invite.email}</span>
                    <span className="ml-2 text-muted-foreground">{ROLE_LABEL[invite.role]}</span>
                    <span
                      className={cn(
                        'ml-2 inline-flex items-center gap-0.5',
                        invite.expired ? 'text-destructive' : 'text-muted-foreground',
                      )}
                    >
                      <Clock className="size-3" />
                      {invite.expired ? '已过期' : `${formatDate(invite.expiresAt)} 到期`}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void revokeInvitation(invite.id)
                        .then(() => load())
                        .catch((cause: unknown) =>
                          toast.toast({
                            title: '撤销失败',
                            description: toErrorMessage(cause),
                            variant: 'error',
                          }),
                        )
                    }
                  >
                    <Trash2 className="size-3" />
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {data.items.length === 1 && (
        <p className="text-xs text-muted-foreground">
          目前只有你一个人。邀请同事一起协作，或创建只读成员给外部顾问。
        </p>
      )}

      {/* 邀请对话框 */}
      <InviteDialog
        open={inviting}
        onOpenChange={setInviting}
        onCreated={(result) => {
          setInviting(false);
          setNewInvite(result);
          void load();
        }}
      />

      {/* 邀请链接展示（token 只出现一次） */}
      <Dialog open={newInvite !== null} onOpenChange={(open) => !open && setNewInvite(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>邀请已创建</DialogTitle>
            <DialogDescription>
              {newInvite?.reused
                ? '该邮箱已有未过期的邀请。由于安全原因，旧链接无法再次显示——如需新链接，请先撤销再重新邀请。'
                : '把下面的链接发给对方。链接 7 天内有效，且只显示这一次。'}
            </DialogDescription>
          </DialogHeader>
          {newInvite && !newInvite.reused && (
            <div className="space-y-2 py-2">
              <p className="text-xs text-muted-foreground">发送给 {newInvite.email}：</p>
              <InviteLink token={newInvite.token} />
            </div>
          )}
          <DialogFooter>
            <Button onClick={() => setNewInvite(null)}>完成</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 邀请链接展示与复制 */
function InviteLink({ token }: { token: string }) {
  const [copied, setCopied] = useState(false);
  // 链接基于当前站点：用 window.location.origin 而不是硬编码域名
  const link =
    typeof window !== 'undefined'
      ? `${window.location.origin}/accept-invite?token=${encodeURIComponent(token)}`
      : `/accept-invite?token=${token}`;

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    } catch {
      // 非 HTTPS 时 clipboard 不可用：让用户手动选中
    }
  };

  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 break-all rounded bg-muted/60 px-2 py-1.5 font-mono text-[11px]">
        {link}
      </code>
      <Button size="sm" variant="outline" onClick={() => void copy()}>
        {copied ? (
          <Check className="mr-1 size-3 text-emerald-600" />
        ) : (
          <Copy className="mr-1 size-3" />
        )}
        {copied ? '已复制' : '复制'}
      </Button>
    </div>
  );
}

function InviteDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (result: { email: string; token: string; reused: boolean }) => void;
}) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<MemberRole>('MEMBER');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!email.trim() || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const result = await inviteMember({ email: email.trim(), role });
      onCreated({ email: result.email, token: result.token, reused: result.reused });
      setEmail('');
      setRole('MEMBER');
    } catch (cause) {
      setError(toErrorMessage(cause, '邀请失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader>
            <DialogTitle>邀请成员</DialogTitle>
            <DialogDescription>
              对方通过邀请链接加入。只有所有者可以邀请其他所有者。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="invite-email">邮箱</Label>
              <Input
                id="invite-email"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="colleague@company.com"
                autoFocus
              />
            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">角色</legend>
              <div className="space-y-1.5">
                {MEMBER_ROLES.filter((r) => r.value !== 'OWNER').map((r) => (
                  <label
                    key={r.value}
                    className={cn(
                      'flex cursor-pointer items-start gap-2 rounded border px-2 py-1.5',
                      role === r.value ? 'border-primary bg-primary/5' : 'border-border',
                    )}
                  >
                    <input
                      type="radio"
                      name="role"
                      checked={role === r.value}
                      onChange={() => setRole(r.value)}
                      className="mt-0.5 size-3.5 shrink-0"
                    />
                    <span className="text-xs">
                      <span className="font-medium">{r.label}</span>
                      <span className="block text-muted-foreground">{r.description}</span>
                    </span>
                  </label>
                ))}
              </div>
              <p className="text-[11px] text-muted-foreground">
                所有者角色需要由现有所有者单独授予。
              </p>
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
            <Button type="submit" disabled={!email.trim() || submitting}>
              {submitting && <Spinner className="mr-2 size-4" />}
              发送邀请
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function StatusBadge({ status }: { status: Member['status'] }) {
  if (status === 'SUSPENDED') {
    return (
      <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive">
        已暂停
      </span>
    );
  }
  if (status === 'INVITED') {
    return (
      <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-600">
        待接受
      </span>
    );
  }
  return null;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('zh-CN');
  } catch {
    return iso;
  }
}
