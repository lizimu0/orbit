import { Settings } from 'lucide-react';
import type { Metadata } from 'next';
import { ModulePlaceholder } from '@/components/module-placeholder';

export const metadata: Metadata = {
  title: '设置',
};

export default function SettingsPage() {
  return (
    <ModulePlaceholder
      title="设置"
      description="管理团队成员、角色权限、供应商密钥与 Webhook。"
      icon={Settings}
      note="成员与密钥管理接口尚未交付；退出登录与团队切换已在顶部栏可用。"
    />
  );
}
