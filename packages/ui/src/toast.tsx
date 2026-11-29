'use client';

import { CircleAlert, CircleCheck, X } from 'lucide-react';
import * as React from 'react';
import { cn } from './cn';

export type ToastVariant = 'default' | 'success' | 'error';

export interface ToastOptions {
  title: string;
  description?: string;
  variant?: ToastVariant;
  /** 自动关闭时间（毫秒），0 表示不自动关闭 */
  duration?: number;
}

interface ToastRecord extends ToastOptions {
  id: number;
}

export interface ToastContextValue {
  toast: (options: ToastOptions) => number;
  dismiss: (id: number) => void;
}

const ToastContext = React.createContext<ToastContextValue | null>(null);

/** 读取 toast API；必须在 <ToastProvider> 内使用 */
export function useToast(): ToastContextValue {
  const context = React.useContext(ToastContext);
  if (!context) {
    throw new Error('useToast 必须在 <ToastProvider> 内使用');
  }
  return context;
}

const VARIANT_CLASSES: Record<ToastVariant, string> = {
  default: 'border-border bg-card text-foreground',
  success: 'border-success-border bg-[#f4fbf7] text-[#185437]',
  error: 'border-destructive-border bg-destructive-soft text-[#9c2f24]',
};

/** 最多同时保留的 toast 数量，超出时挤掉最旧的 */
const MAX_TOASTS = 3;

export interface ToastProviderProps {
  children: React.ReactNode;
}

/**
 * 轻量 toast：不引第三方库，只用 Context + 定时器。
 * 容器固定在右下角（移动端居中），aria-live 保证读屏可感知。
 */
export function ToastProvider({ children }: ToastProviderProps) {
  const [toasts, setToasts] = React.useState<ToastRecord[]>([]);
  const nextIdRef = React.useRef(0);
  const timersRef = React.useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = React.useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const toast = React.useCallback((options: ToastOptions) => {
    nextIdRef.current += 1;
    const id = nextIdRef.current;
    setToasts((current) => [...current.slice(-(MAX_TOASTS - 1)), { ...options, id }]);

    const duration = options.duration ?? 4000;
    if (duration > 0) {
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((current) => current.filter((item) => item.id !== id));
      }, duration);
      timersRef.current.set(id, timer);
    }
    return id;
  }, []);

  // 卸载时清掉所有定时器，避免对已卸载组件 setState
  React.useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const value = React.useMemo<ToastContextValue>(() => ({ toast, dismiss }), [toast, dismiss]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className={cn(
          'pointer-events-none fixed inset-x-0 bottom-0 z-50 flex flex-col items-center gap-2',
          'p-4 sm:items-end',
        )}
      >
        {toasts.map((item) => {
          const variant = item.variant ?? 'default';
          return (
            <div
              key={item.id}
              role="status"
              className={cn(
                'pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-xl border p-3.5',
                'shadow-[0_12px_32px_rgba(25,24,21,0.1)]',
                VARIANT_CLASSES[variant],
              )}
            >
              {variant === 'success' ? (
                <CircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              ) : null}
              {variant === 'error' ? (
                <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              ) : null}
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{item.title}</p>
                {item.description ? (
                  <p className="mt-0.5 text-xs opacity-85">{item.description}</p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => dismiss(item.id)}
                aria-label="关闭提示"
                className="rounded-md p-0.5 opacity-60 transition-opacity hover:opacity-100"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}
