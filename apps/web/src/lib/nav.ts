import type { LucideIcon } from 'lucide-react';
import {
  BarChart3,
  Bot,
  Database,
  FolderKanban,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  Settings,
} from 'lucide-react';

export interface NavItem {
  href:
    | '/dashboard'
    | '/playground'
    | '/projects'
    | '/knowledge'
    | '/agents'
    | '/runs'
    | '/usage'
    | '/settings';
  label: string;
  icon: LucideIcon;
  /** 该模块是否已有真实接口；false 的入口只展示占位页 */
  ready: boolean;
}

/**
 * 侧边栏导航配置（顺序即展示顺序）。
 *
 * Playground 放在第二位：它是当前唯一能「看到 AI 能力」的入口，
 * 放在概览之后能让新用户立刻找到「啊哈时刻」。
 */
export const NAV_ITEMS: readonly NavItem[] = [
  { href: '/dashboard', label: '概览', icon: LayoutDashboard, ready: true },
  { href: '/playground', label: '对话', icon: MessageSquare, ready: true },
  { href: '/projects', label: '项目', icon: FolderKanban, ready: true },
  // 后端接口已有（上传/列表/删除），但页面仍是占位页 → ready:false 如实反映
  { href: '/knowledge', label: '知识库', icon: Database, ready: false },
  { href: '/agents', label: 'Agent', icon: Bot, ready: false },
  { href: '/runs', label: '运行记录', icon: ListChecks, ready: false },
  { href: '/usage', label: '用量', icon: BarChart3, ready: false },
  { href: '/settings', label: '设置', icon: Settings, ready: false },
] as const;
