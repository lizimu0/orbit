import {
  BarChart3,
  Bot,
  Database,
  FolderKanban,
  LayoutDashboard,
  ListChecks,
  Settings,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

export interface NavItem {
  href:
    | '/dashboard'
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

/** 侧边栏导航配置（顺序即展示顺序） */
export const NAV_ITEMS: readonly NavItem[] = [
  { href: '/dashboard', label: '概览', icon: LayoutDashboard, ready: true },
  { href: '/projects', label: '项目', icon: FolderKanban, ready: true },
  { href: '/knowledge', label: '知识库', icon: Database, ready: false },
  { href: '/agents', label: 'Agent', icon: Bot, ready: false },
  { href: '/runs', label: '运行记录', icon: ListChecks, ready: false },
  { href: '/usage', label: '用量', icon: BarChart3, ready: false },
  { href: '/settings', label: '设置', icon: Settings, ready: false },
] as const;
