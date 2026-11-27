'use client';

import { cn } from '@orbit/ui';
import { useState } from 'react';

export interface BarChartPoint {
  label: string;
  value: number;
}

export interface MiniBarChartProps {
  data: BarChartPoint[];
  /** 数值格式化（tooltip 与参考线标注用） */
  formatValue?: (value: number) => string;
  /** 图表高度（像素） */
  height?: number;
  className?: string;
}

/** 极简柱状图（零依赖，温润暖陶土配色，支持单点/全零/长序列抽稀） */
export function MiniBarChart({
  data,
  formatValue = (value) => String(value),
  height = 180,
  className,
}: MiniBarChartProps) {
  const [hovered, setHovered] = useState<number | null>(null);

  if (data.length === 0) {
    return (
      <div
        className={cn('flex items-center justify-center text-xs text-muted-foreground', className)}
        style={{ height }}
      >
        暂无数据
      </div>
    );
  }

  const values = data.map((point) => point.value);
  const maxValue = Math.max(...values);
  const yMax = maxValue > 0 ? maxValue * 1.12 : 1;

  const totalBars = data.length;
  const barGap = totalBars > 1 ? 3 : 0;
  const barWidthPercent = 100 / totalBars;
  const labelStep = Math.max(1, Math.ceil(totalBars / 10));

  return (
    <div className={cn('space-y-2.5', className)}>
      <div className="flex items-center justify-end text-[11px] text-muted-foreground">
        <span className="font-mono tabular-nums">峰值 {formatValue(maxValue)}</span>
      </div>

      <div className="relative" style={{ height }}>
        {/* 暖灰虚线网格 */}
        <div className="pointer-events-none absolute inset-0 flex flex-col justify-between">
          {[0, 1, 2, 3].map((line) => (
            <div key={line} className="border-t border-dashed border-border/80" />
          ))}
        </div>

        {/* 柱子 */}
        <div className="absolute inset-0 flex items-end" style={{ gap: `${barGap}px` }}>
          {data.map((point, index) => {
            const percent = yMax > 0 ? (point.value / yMax) * 100 : 0;
            const isHovered = hovered === index;

            return (
              <button
                key={`${point.label}-${index}`}
                type="button"
                style={{ width: `${barWidthPercent}%` }}
                className="group relative flex h-full items-end justify-center focus:outline-none"
                onMouseEnter={() => setHovered(index)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(index)}
                onBlur={() => setHovered(null)}
                aria-label={`${point.label}: ${formatValue(point.value)}`}
              >
                {point.value > 0 ? (
                  <div
                    className={cn(
                      'w-full max-w-[26px] rounded-t-md transition-colors duration-150',
                      isHovered ? 'bg-accent' : 'bg-accent/65',
                    )}
                    style={{ height: `${Math.max(percent, 2.5)}%` }}
                  />
                ) : (
                  <div className="h-[2px] w-full max-w-[26px] rounded-full bg-border/60" />
                )}

                {isHovered ? (
                  <div className="pointer-events-none absolute bottom-full z-10 mb-2 whitespace-nowrap rounded-lg border border-border bg-popover px-2.5 py-1.5 text-left text-[11px] text-popover-foreground shadow-[0_8px_24px_rgba(25,24,21,0.12)]">
                    <div className="font-medium text-foreground">{shortLabel(point.label)}</div>
                    <div className="font-mono tabular-nums text-muted-foreground">
                      {formatValue(point.value)}
                    </div>
                  </div>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* x 轴标签（抽稀） */}
      <div
        className="flex font-mono text-[10px] tabular-nums text-muted-foreground"
        style={{ gap: `${barGap}px` }}
      >
        {data.map((point, index) => (
          <span
            key={`label-${point.label}-${index}`}
            style={{ width: `${barWidthPercent}%` }}
            className="truncate text-center"
          >
            {index % labelStep === 0 || index === totalBars - 1 ? shortLabel(point.label) : ''}
          </span>
        ))}
      </div>
    </div>
  );
}

function shortLabel(label: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(label);
  return match ? `${match[2]}-${match[3]}` : label;
}
