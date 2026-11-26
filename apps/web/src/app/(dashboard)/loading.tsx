'use client';

import { Button, Spinner } from '@orbit/ui';

/** 控制台内的加载骨架（路由级 loading.tsx） */
export default function DashboardLoading() {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner size="sm" />
      加载中…
      <Button variant="ghost" size="sm" className="ml-2" disabled>
        请稍候
      </Button>
    </div>
  );
}
