'use client';

import { create } from 'zustand';

interface UiState {
  /** 移动端侧边栏抽屉是否展开（桌面端侧栏常驻，不看这个值） */
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  /**
   * 当前选中的租户 id。
   * TODO(M7): 后端暂未提供「切换当前租户」接口，目前只影响前端展示。
   */
  activeTenantId: string | null;
  setActiveTenantId: (id: string | null) => void;
}

export const useUiStore = create<UiState>()((set) => ({
  sidebarOpen: false,
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
  activeTenantId: null,
  setActiveTenantId: (id) => set({ activeTenantId: id }),
}));
