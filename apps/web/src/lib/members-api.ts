import { request } from './api-client';

/**
 * 成员与角色管理 API。
 */

export type MemberRole = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';
export type MemberStatus = 'INVITED' | 'ACTIVE' | 'SUSPENDED';

export interface Member {
  userId: string;
  email: string;
  name: string | null;
  role: MemberRole;
  status: MemberStatus;
  joinedAt: string;
  lastLoginAt: string | null;
}

export interface MemberListResult {
  items: Member[];
  /** 当前操作者 id：前端用它禁用「对自己操作」的按钮 */
  currentUserId: string;
  /** 是否还有其它 OWNER：决定能否降级/移除当前用户 */
  hasOtherOwner: boolean;
}

export interface Invitation {
  id: string;
  email: string;
  role: MemberRole;
  expiresAt: string;
  expired: boolean;
  invitedByEmail: string | null;
  createdAt: string;
}

/** 角色展示信息（顺序即权限从高到低） */
export const MEMBER_ROLES: ReadonlyArray<{
  value: MemberRole;
  label: string;
  description: string;
}> = [
  { value: 'OWNER', label: '所有者', description: '完全控制，包括删除工作区与转移所有权' },
  { value: 'ADMIN', label: '管理员', description: '管理成员、密钥、Webhook 与全部业务数据' },
  { value: 'MEMBER', label: '成员', description: '创建与管理自己的项目、知识库、Agent' },
  { value: 'VIEWER', label: '只读', description: '只能查看，不能修改任何内容' },
];

export const ROLE_LABEL: Record<MemberRole, string> = {
  OWNER: '所有者',
  ADMIN: '管理员',
  MEMBER: '成员',
  VIEWER: '只读',
};

export async function listMembers(): Promise<MemberListResult> {
  return request<MemberListResult>('/members');
}

export async function inviteMember(input: { email: string; role: MemberRole }): Promise<{
  invitationId: string;
  email: string;
  role: MemberRole;
  expiresAt: string;
  token: string;
  reused: boolean;
}> {
  return request('/members/invitations', { method: 'POST', body: input });
}

export async function changeMemberRole(userId: string, role: MemberRole): Promise<Member> {
  return request<Member>(`/members/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    body: { role },
  });
}

export async function removeMember(userId: string): Promise<void> {
  await request<void>(`/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });
}

export async function listInvitations(): Promise<Invitation[]> {
  const result = await request<{ items: Invitation[] }>('/members/invitations');
  return result.items;
}

export async function revokeInvitation(invitationId: string): Promise<void> {
  await request<void>(`/members/invitations/${encodeURIComponent(invitationId)}`, {
    method: 'DELETE',
  });
}

// ---------------------------------------------------------------------------
// 接受邀请（公开预览 + 已登录接受）
// ---------------------------------------------------------------------------

export interface InvitationPreview {
  tenantName: string;
  tenantSlug: string;
  email: string;
  role: MemberRole;
  expiresAt: string;
  expired: boolean;
  accepted: boolean;
  invitedByName: string | null;
}

/** 公开接口：未登录也能看到邀请内容（只有名称与角色，无租户数据） */
export async function previewInvitation(token: string): Promise<InvitationPreview> {
  return request<InvitationPreview>('/invitations/preview', { query: { token } });
}

export async function acceptInvitation(token: string): Promise<{
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  role: MemberRole;
  alreadyMember: boolean;
}> {
  return request('/invitations/accept', { method: 'POST', body: { token } });
}
