'use client';

import { cn } from '@orbit/ui';
import { useState } from 'react';

/**
 * 极简柱状图（纯 SVG，零依赖）。
 *
 * 为什么不用 recharts / chart.js：
 *   我们只需要「按天的成本趋势」这一种图，而图表库会给 bundle 加 100KB+，
 *   还得迁就它们的样式系统。手写 SVG 约 3KB，且能完全贴合设计 token。
 *
 * 处理的边界（这些最容易让图表崩）：
 *   1. 空数据 → 显示占位而不是除以 0
 *   2. 单点数据 → 柱子占满宽度，而不是宽度为 0
 *   3. 全部为 0 → y 轴范围为 0，不能出现 Infinity 高度
 *   4. 极长标签 → 抽稀显示，避免重叠成一团
 */

export interface BarChartPoint {
  label: string;
  value: number;
}

export interface MiniBarChartProps {
  data: BarChartPoint[];
  /** 数值格式化（tooltip 与 y 轴标签用） */
  formatValue?: (value: number) => string;
  /** 图表高度（像素） */
  height?: number;
  className?: string;
}

export function MiniBarChart({
  data,
  formatValue = (value) => String(value),
  height = 160,
  className,
}: MiniBarChartProps) {
  const [hovered, setHovered] = useState<number | null>(null);

  // --- 边界 1：空数据 ---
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

  // --- 边界 3：全部为 0 ---
  // 若无量数据，y 轴上限用 1 兜底，否则每根柱的高度都是 0/0 = NaN
  const yMax = maxValue > 0 ? maxValue * 1.1 : 1;

  // 柱宽：单点数据时占满（否则会比 1px 还窄，看不见）
  const totalBars = data.length;
  const barGap = totalBars > 1 ? 2 : 0;
  const barWidthPercent = 100 / totalBars;

  // --- 边界 4：标签抽稀 ---
  // 数据点超过 14 个时，每隔几个显示一个标签，避免文字重叠
  const labelStep = Math.max(1, Math.ceil(totalBars / 14));

  return (
    <div className={cn('space-y-2', className)}>
      <div className="relative" style={{ height }}>
        {/* 网格线 */}
        <div className="absolute inset-0 flex flex-col justify-between">
          {[0, 1, 2, 3].map((line) => (
            <div key={line} className="border-t border-border/40" />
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
                // 用百分比宽度而非固定像素：容器缩放时柱宽自动适配
                style={{ width: `${barWidthPercent}%` }}
                className="group relative flex h-full items-end justify-center"
                onMouseEnter={() => setHovered(index)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(index)}
                onBlur={() => setHovered(null)}
                aria-label={`${point.label}: ${formatValue(point.value)}`}
              >
                {/* 有数值时才画柱子；0 值留空更符合直觉（而不是画一条 1px 的线） */}
                {point.value > 0 && (
                  <div
                    className={cn(
                      'w-full max-w-[24px] rounded-t-sm transition-colors',
                      isHovered ? 'bg-primary' : 'bg-primary/50',
                    )}
                    style={{ height: `${Math.max(percent, 1.5)}%` }}
                  />
                )}

                {/* tooltip */}
                {isHovered && (
                  <div className="pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded bg-popover px-2 py-1 text-[11px] text-popover-foreground shadow-md ring-1 ring-border">
                    <div className="font-medium">{shortLabel(point.label)}</div>
                    <div className="font-mono text-muted-foreground">
                      {formatValue(point.value)}
                    </div>
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* x 轴标签（抽稀） */}
      <div className="flex text-[10px] text-muted-foreground" style={{ gap: `${barGap}px` }}>
        {data.map((point, index) => (
          <span
            key={`label-${point.label}-${index}`}
            style={{ width: `${barWidthPercent}%` }}
            className="text-center"
          >
            {index % labelStep === 0 ? shortLabel(point.label) : ''}
          </span>
        ))}
      </div>
    </div>
  );
}

/** `2026-05-15` → `05-15`：去掉年份，x 轴更紧凑 */
function shortLabel(label: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(label);
  return match ? `${match[2]}-${match[3]}` : label;
}
