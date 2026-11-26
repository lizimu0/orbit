import { Badge, Card, EmptyState } from '@orbit/ui';
import type { LucideIcon } from 'lucide-react';
import { Construction } from 'lucide-react';

export interface ModulePlaceholderProps {
  title: string;
  description: string;
  icon: LucideIcon;
  /** 说明该模块的接口进度，便于对接时快速定位 */
  note: string;
}

/**
 * 未接入模块的占位页。
 * 这些模块的后端接口尚未交付，先给出空态与说明，避免点进侧边栏就 404 / 白屏。
 */
export function ModulePlaceholder({
  title,
  description,
  icon: Icon,
  note,
}: ModulePlaceholderProps) {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        </div>
        <Badge variant="secondary">接口待接入</Badge>
      </div>

      <Card>
        <EmptyState
          icon={<Icon className="size-5" aria-hidden="true" />}
          title={`${title}模块正在建设中`}
          description={note}
          action={
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Construction className="size-3.5" aria-hidden="true" />
              页面骨架已就绪，等待后端接口
            </span>
          }
        />
      </Card>
    </div>
  );
}
