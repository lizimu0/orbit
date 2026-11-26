import { ListChecks } from 'lucide-react';
import type { Metadata } from 'next';
import { ModulePlaceholder } from '@/components/module-placeholder';

export const metadata: Metadata = {
  title: '运行记录',
};

export default function RunsPage() {
  return (
    <ModulePlaceholder
      title="运行记录"
      description="查看每次执行的输入输出、步骤耗时与 token 消耗，定位失败原因。"
      icon={ListChecks}
      note="运行记录接口（GET /v1/runs 及步骤详情）尚未交付，概览页暂时使用示例数据。"
    />
  );
}
