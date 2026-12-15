'use client';

import React from 'react';
import { cn } from '@/lib/utils';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = 'primary', size = 'md', type = 'button', ...props }, ref) => {
    const variantClasses: Record<NonNullable<ButtonProps['variant']>, string> = {
      primary:
        'bg-blue-600 text-white hover:bg-blue-500 active:bg-blue-700 border border-transparent focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-[#080E1A]',
      secondary:
        'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white border border-transparent focus-visible:ring-2 focus-visible:ring-cyan-400',
      outline:
        'bg-white text-slate-800 border border-slate-300 hover:bg-slate-50 dark:bg-[#0F172A] dark:text-slate-200 dark:border-slate-700 dark:hover:bg-slate-800/80 focus-visible:ring-2 focus-visible:ring-cyan-400',
      ghost:
        'bg-transparent text-slate-700 hover:bg-slate-100 hover:text-slate-950 dark:text-slate-300 dark:hover:bg-slate-800/70 dark:hover:text-white border border-transparent focus-visible:ring-2 focus-visible:ring-cyan-400',
      danger:
        'bg-red-600 text-white hover:bg-red-500 border border-transparent focus-visible:ring-2 focus-visible:ring-red-400',
    };

    const sizeClasses: Record<NonNullable<ButtonProps['size']>, string> = {
      sm: 'h-9 px-3.5 text-xs font-medium',
      md: 'h-10 px-4 text-sm font-medium',
      lg: 'h-11 px-5 text-sm font-semibold',
    };

    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          'inline-flex items-center justify-center gap-2 rounded-md whitespace-nowrap shrink-0 transition-colors duration-150 disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
          variantClasses[variant],
          sizeClasses[size],
          className
        )}
        {...props}
      />
    );
  }
);
Button.displayName = 'Button';
