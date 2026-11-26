import { clsx } from 'clsx';
import type { ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * 合并 className：
 * 1. clsx 处理条件类（对象 / 数组 / 假值过滤）
 * 2. tailwind-merge 消解 Tailwind 工具类冲突（后者覆盖前者）
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
