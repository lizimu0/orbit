import { Database } from 'lucide-react';
import type { Metadata } from 'next';
import { ModulePlaceholder } from '@/components/module-placeholder';

export const metadata: Metadata = {
  title: '知识库',
};

export default function KnowledgePage() {
  return (
    <ModulePlaceholder
      title="知识库"
      description="上传文档、切分嵌入，为 Agent 提供可引用的检索上下文。"
      icon={Database}
      note="知识库接口（创建 / 上传 / 检索）尚未交付，页面结构与空态已预留。"
    />
  );
}
