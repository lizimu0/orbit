import { BarChart3 } from 'lucide-react';
import type { Metadata } from 'next';
import { ModulePlaceholder } from '@/components/module-placeholder';

export const metadata: Metadata = {
  title: '用量',
};

export default function UsagePage() {
  return (
    <ModulePlaceholder
      title="用量"
      description="按租户、项目与模型维度统计 token、调用次数与成本趋势。"
      icon={BarChart3}
      note="用量统计接口尚未交付；概览页的数字目前为 mock 常量，接入后统一替换。"
    />
  );
}
