'use client';

import Link from 'next/link';
import { Info } from 'lucide-react';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { isFirebaseConfigured } from '@/services/auth.service';

export function DemoModeBanner() {
  const storageMode = useProjectsStore((state) => state.storageMode);
  const firebaseConfigured = isFirebaseConfigured();

  if (storageMode === 'firebase') {
    return null;
  }

  return (
    <div
      role="note"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-100/90 px-4 py-2 text-xs text-slate-700 dark:border-slate-800 dark:bg-[#0B1325] dark:text-slate-300"
    >
      <div className="flex items-center gap-2">
        <Info className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-cyan-400" />
        <span>
          <strong className="font-semibold text-slate-900 dark:text-slate-100">Demo Mode:</strong>{' '}
          {firebaseConfigured
            ? 'You are exploring locally in this browser. Sign in with Firebase Authentication to sync projects and profile edits to Cloud Firestore.'
            : 'Firebase environment variables are not configured. Projects and profile edits are stored locally in this browser, not in Cloud Firestore.'}
        </span>
      </div>
      <div className="flex items-center gap-3 whitespace-nowrap shrink-0">
        {firebaseConfigured && (
          <Link
            href="/auth/login"
            className="font-semibold text-blue-700 underline-offset-2 hover:underline dark:text-cyan-400"
          >
            Sign in with Firebase
          </Link>
        )}
        <Link
          href="/settings#integrations"
          className="font-medium text-slate-600 underline-offset-2 hover:underline dark:text-slate-300"
        >
          Firebase status
        </Link>
      </div>
    </div>
  );
}
