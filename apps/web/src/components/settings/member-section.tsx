'use client';

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  Skeleton,
  Spinner,
  useToast,
} from '@orbit/ui';
import { Check, Clock, Copy, Mail, Plus, Trash2, UserX } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { ErrorState } from '@/components/error-state';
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
 * 成员与角色管理：主动禁用不可操作项（不能改自己 / 不能降级最后一个 OWNER）。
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
      toast.toast({
        variant: 'success',
        title: `${member.email} 的角色已变更为${ROLE_LABEL[role]}`,
      });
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
      toast.toast({ variant: 'success', title: `${member.email} 已移出工作区` });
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
      <ErrorState variant="card" title="加载成员失败" message={error} onRetry={() => void load()} />
    );
  }

  if (!data) {
    return (
      <div className="space-y-2.5">
        <Skeleton className="h-20 w-full rounded-card" />
        <Skeleton className="h-20 w-full rounded-card" />
      </div>
    );
  }

  const ownerCount = data.items.filter((m) => m.role === 'OWNER' && m.status === 'ACTIVE').length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          成员操作权限由角色决定；所有者拥有工作区完全控制权。
        </p>
        <Button size="sm" onClick={() => setInviting(true)}>
          <Plus className="size-4" aria-hidden="true" />
          邀请成员
        </Button>
      </div>

      <Card className="overflow-hidden">
        <ul className="divide-y divide-border">
          {data.items.map((member) => {
            const isSelf = member.userId === data.currentUserId;
            const isLastOwner =
              member.role === 'OWNER' && ownerCount <= 1 && member.status === 'ACTIVE';
            const displayName = member.name ?? member.email;

            return (
              <li
                key={member.userId}
                className="flex flex-wrap items-center gap-3.5 px-4 py-3.5 sm:px-5"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-full border border-border bg-surface text-xs font-semibold text-foreground">
                  {displayName.slice(0, 1).toUpperCase()}
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {displayName}
                    </span>
                    {isSelf ? <Badge variant="default">你</Badge> : null}
                    <MemberStatusBadge status={member.status} />
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {member.name ? `${member.email} · ` : ''}
                    {member.lastLoginAt ? `最近登录 ${formatDate(member.lastLoginAt)}` : '尚未登录'}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <div className="w-28">
                    <Select
                      size="sm"
                      value={member.role}
                      disabled={busyUserId === member.userId || isSelf || isLastOwner}
                      onChange={(event) =>
                        void handleRoleChange(member, event.target.value as MemberRole)
                      }
                      title={
                        isSelf
                          ? '不能修改自己的角色'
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
                    </Select>
                  </div>

                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={busyUserId === member.userId || isSelf || isLastOwner}
                    onClick={() => void handleRemove(member)}
                    title={
                      isSelf ? '不能移除自己' : isLastOwner ? '不能移除唯一的所有者' : '移除成员'
                    }
                    className="text-muted-foreground hover:text-destructive"
                  >
                    {busyUserId === member.userId ? (
                      <Spinner size="sm" />
                    ) : (
                      <UserX className="size-4" aria-hidden="true" />
                    )}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </Card>

      {invitations.length > 0 ? (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Mail className="size-4 text-accent" aria-hidden="true" />
              待处理邀请（{invitations.length}）
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="divide-y divide-border/80">
              {invitations.map((invite) => (
                <li
                  key={invite.id}
                  className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium text-foreground">{invite.email}</span>
                      <Badge variant="outline">{ROLE_LABEL[invite.role]}</Badge>
                    </div>
                    <p
                      className={cn(
                        'mt-0.5 inline-flex items-center gap-1',
                        invite.expired ? 'text-destructive' : 'text-muted-foreground',
                      )}
                    >
                      <Clock className="size-3" aria-hidden="true" />
                      {invite.expired ? '已过期' : `${formatDate(invite.expiresAt)} 到期`}
                    </p>
                  </div>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`撤销 ${invite.email} 的邀请`}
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
                    className="text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}

      {data.items.length === 1 ? (
        <p className="text-xs text-muted-foreground">
          目前工作区仅你一人，可随时邀请同事加入协作或授予外部顾问只读权限。
        </p>
      ) : null}

      <InviteDialog
        open={inviting}
        onOpenChange={setInviting}
        onCreated={(result) => {
          setInviting(false);
          setNewInvite(result);
          void load();
        }}
      />

      <Dialog open={newInvite !== null} onOpenChange={(open) => !open && setNewInvite(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>邀请链接已就绪</DialogTitle>
            <DialogDescription>
              {newInvite?.reused
                ? '该邮箱已有未过期邀请；出于安全原因，旧链接无法再次明文查看。如需新链接请先撤销再重新邀请。'
                : '将下方链接发给受邀成员，有效期 7 天且仅展示这一次。'}
            </DialogDescription>
          </DialogHeader>
          {newInvite && !newInvite.reused ? (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">发送至 {newInvite.email}：</p>
              <InviteLink token={newInvite.token} />
            </div>
          ) : null}
          <DialogFooter>
            <Button onClick={() => setNewInvite(null)}>完成</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function InviteLink({ token }: { token: string }) {
  const [copied, setCopied] = useState(false);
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
      // 忽略剪贴板权限错误
    }
  };

  return (
    <div className="flex items-center gap-2 rounded-xl border border-border bg-surface/65 p-2.5">
      <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-foreground">{link}</code>
      <Button size="sm" variant="outline" onClick={() => void copy()} className="shrink-0">
        {copied ? (
          <Check className="size-3.5 text-[#1e6b45]" aria-hidden="true" />
        ) : (
          <Copy className="size-3.5" aria-hidden="true" />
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
            <DialogTitle>邀请团队成员</DialogTitle>
            <DialogDescription>
              受邀者通过专属链接加入；所有者角色需在加入后由现有所有者单独授予。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {error ? <ErrorState title="邀请失败" message={error} /> : null}

            <div className="space-y-1.5">
              <Label htmlFor="invite-email">受邀邮箱</Label>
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
              <legend className="text-sm font-medium text-foreground">初始角色</legend>
              <div className="space-y-1.5">
                {MEMBER_ROLES.filter((r) => r.value !== 'OWNER').map((r) => (
                  <label
                    key={r.value}
                    className={cn(
                      'flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors',
                      role === r.value
                        ? 'border-accent/60 bg-brand-50/70'
                        : 'border-border bg-card hover:bg-surface/60',
                    )}
                  >
                    <input
                      type="radio"
                      name="role"
                      checked={role === r.value}
                      onChange={() => setRole(r.value)}
                      className="mt-0.5 size-3.5 shrink-0 accent-accent"
                    />
                    <span className="text-xs">
                      <span className="font-semibold text-foreground">{r.label}</span>
                      <span className="mt-0.5 block text-muted-foreground">{r.description}</span>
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
            <Button type="submit" disabled={!email.trim() || submitting}>
              {submitting ? <Spinner size="sm" /> : null}
              发送邀请
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MemberStatusBadge({ status }: { status: Member['status'] }) {
  if (status === 'SUSPENDED') return <Badge variant="destructive">已暂停</Badge>;
  if (status === 'INVITED') return <Badge variant="warning">待接受</Badge>;
  return null;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('zh-CN');
  } catch {
    return iso;
  }
}
