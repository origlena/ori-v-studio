'use client';

import Link from 'next/link';
import { ArrowLeft, Cpu, Info } from 'lucide-react';
import { APP_CONFIG } from '@/config/app';
import { ThemeToggle } from '@/components/layout/ThemeToggle';
import { isFirebaseConfigured } from '@/services/auth.service';

interface AuthShellProps {
  title: string;
  subtitle: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

export function AuthShell({ title, subtitle, children, footer }: AuthShellProps) {
  const firebaseConfigured = isFirebaseConfigured();

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 dark:bg-[#080E1A] dark:text-slate-100 flex flex-col">
      <header className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0B1221]">
        <div className="mx-auto flex h-16 max-w-[1200px] items-center justify-between gap-4 px-4 sm:px-6">
          <Link
            href="/"
            className="inline-flex items-center gap-2 font-display text-sm font-bold tracking-tight text-slate-950 dark:text-white whitespace-nowrap shrink-0"
          >
            <Cpu className="h-4 w-4 text-blue-600 dark:text-cyan-400" />
            <span>{APP_CONFIG.name}</span>
          </Link>
          <div className="flex items-center gap-3">
            <ThemeToggle />
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-950 dark:text-slate-300 dark:hover:text-white whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Back to overview</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center px-4 py-12">
        <div className="w-full max-w-md">
          <div className="rounded-lg border border-slate-200 bg-white p-6 sm:p-8 dark:border-slate-800 dark:bg-[#0D1526]">
            <h1 className="font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
              {title}
            </h1>
            <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">{subtitle}</p>

            {!firebaseConfigured && (
              <div className="mt-5 flex items-start gap-2.5 rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 dark:border-slate-800 dark:bg-[#09101E] dark:text-slate-300">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600 dark:text-cyan-400" />
                <span>
                  <strong>Demo Mode:</strong> Firebase client credentials are not configured in{' '}
                  <code className="font-mono">.env.local</code>. Forms validate normally and open a
                  local demo session.
                </span>
              </div>
            )}

            <div className="mt-6">{children}</div>
          </div>

          {footer && (
            <div className="mt-6 text-center text-sm text-slate-600 dark:text-slate-400">
              {footer}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
