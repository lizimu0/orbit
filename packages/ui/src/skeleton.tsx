'use client';

import * as React from 'react';
import { cn } from './cn';

export type SkeletonProps = React.HTMLAttributes<HTMLDivElement>;

export const Skeleton = React.forwardRef<HTMLDivElement, SkeletonProps>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('animate-pulse rounded-lg bg-muted/85', className)} {...props} />
  ),
);
Skeleton.displayName = 'Skeleton';
