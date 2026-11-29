import type { Metadata } from 'next';
import { AdminUsersView } from './users-view';

export const metadata: Metadata = {
  title: '用户管理',
};

export default function AdminUsersPage() {
  return <AdminUsersView />;
}
