import { Bot } from 'lucide-react';
import type { Metadata } from 'next';
import { ModulePlaceholder } from '@/components/module-placeholder';

export const metadata: Metadata = {
  title: 'Agent',
};

export default function AgentsPage() {
  return (
    <ModulePlaceholder
      title="Agent"
      description="用图编排定义 Agent 流程，发布为不可变版本后由运行时执行。"
      icon={Bot}
      note="Agent 定义与版本发布接口尚未交付，画布与版本列表待接入。"
    />
  );
}
