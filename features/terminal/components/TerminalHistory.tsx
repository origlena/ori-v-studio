'use client';

import { Clock, History } from 'lucide-react';
import type { TerminalExecutionHistoryEntry } from '@/server/terminal/types';

interface TerminalHistoryProps {
  items: TerminalExecutionHistoryEntry[];
  loading: boolean;
}

export function TerminalHistory({ items, loading }: TerminalHistoryProps) {
  if (loading && items.length === 0) {
    return (
      <div className="p-3 text-xs text-slate-500 dark:text-slate-400">
        Loading bounded execution history...
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div
        data-testid="terminal-history-empty"
        className="flex h-full flex-col items-center justify-center gap-1.5 p-4 text-center text-xs text-slate-500 dark:text-slate-400"
      >
        <History className="h-4 w-4 text-slate-400" />
        <span>No terminal executions recorded for this workspace yet.</span>
      </div>
    );
  }

  return (
    <div
      data-testid="terminal-history-list"
      className="min-h-0 flex-1 divide-y divide-slate-200 overflow-y-auto dark:divide-slate-800"
    >
      {items.map((entry) => (
        <div
          key={entry.executionId}
          className="flex flex-col gap-1 px-3 py-2 text-xs hover:bg-slate-50 dark:hover:bg-[#0D1526]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                  entry.status === 'COMPLETED'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : entry.status === 'TIMED_OUT'
                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    : entry.status === 'CANCELLED'
                    ? 'bg-slate-500/15 text-slate-600 dark:text-slate-300'
                    : 'bg-red-500/15 text-red-700 dark:text-red-300'
                }`}
              >
                {entry.status}
              </span>
              <span className="truncate font-mono text-[11px] font-medium text-slate-900 dark:text-slate-100">
                {entry.displayCommand}
              </span>
            </div>

            <div className="flex items-center gap-2 font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
              {entry.exitCode !== null && <span>exit {entry.exitCode}</span>}
              {entry.durationMs !== null && <span>{(entry.durationMs / 1000).toFixed(2)}s</span>}
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3 w-3" />
                {new Date(entry.createdAt).toLocaleTimeString()}
              </span>
            </div>
          </div>

          {entry.outputPreview && (
            <pre className="truncate rounded bg-slate-950/90 px-2 py-1 font-mono text-[10px] text-slate-300">
              {entry.outputPreview}
            </pre>
          )}
        </div>
      ))}
    </div>
  );
}
