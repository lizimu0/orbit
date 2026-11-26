/**
 * @orbit/ui —— Orbit 基础组件库
 *
 * 手写 shadcn/ui 风格组件，不依赖 shadcn CLI；
 * 样式全部走 Tailwind v4 工具类，设计 token 定义在 apps/web 的 globals.css（@theme）。
 */

export { Badge, badgeVariants } from './badge';
export type { BadgeProps, BadgeVariant } from './badge';
export { Button, buttonVariants } from './button';
export type { ButtonProps, ButtonSize, ButtonVariant } from './button';
export {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from './card';
export { cn } from './cn';
export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
} from './dialog';
export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './dropdown-menu';
export type { DropdownMenuItemProps } from './dropdown-menu';
export { EmptyState } from './empty-state';
export type { EmptyStateProps } from './empty-state';
export { Input } from './input';
export type { InputProps } from './input';
export { Label } from './label';
export type { LabelProps } from './label';
export { Skeleton } from './skeleton';
export type { SkeletonProps } from './skeleton';
export { Spinner } from './spinner';
export type { SpinnerProps } from './spinner';
export { ToastProvider, useToast } from './toast';
export type { ToastContextValue, ToastOptions, ToastProviderProps, ToastVariant } from './toast';
