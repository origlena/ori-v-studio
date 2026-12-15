'use client';

import { useState } from 'react';
import { Terminal, Trash2 } from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import type { ConsoleEntry } from '@/types';

const LEVEL_FILTERS: (ConsoleEntry['level'] | 'all')[] = [
  'all',
  'system',
  'info',
  'warning',
  'error',
];

export function SimulationConsolePanel() {
  const consoleEntries = useWorkspaceStore((state) => state.consoleEntries);
  const clearConsole = useWorkspaceStore((state) => state.clearConsole);
  const [filter, setFilter] = useState<ConsoleEntry['level'] | 'all'>('all');

  const visibleEntries = consoleEntries.filter(
    (entry) => filter === 'all' || entry.level === filter
  );

  return (
    <div className="flex h-full flex-col bg-white dark:bg-[#080E1A]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5 dark:border-slate-800 dark:bg-[#0D1526]">
        <div className="flex items-center gap-2 text-xs">
          <Terminal className="h-3.5 w-3.5 text-blue-600 dark:text-cyan-400" />
          <span className="font-display font-semibold text-slate-900 dark:text-slate-100">
            Workspace Console
          </span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            · Hardware Events & Validation Log
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-0.5">
            {LEVEL_FILTERS.map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setFilter(lvl)}
                className={`rounded px-2 py-0.5 text-[11px] font-medium capitalize transition-colors cursor-pointer ${
                  filter === lvl
                    ? 'bg-slate-200 text-slate-950 dark:bg-slate-800 dark:text-white'
                    : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                {lvl}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={clearConsole}
            aria-label="Clear simulation console"
            className="inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Trash2 className="h-3 w-3" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      <div
        role="log"
        aria-live="polite"
        data-testid="simulation-console-log"
        className="flex-1 overflow-y-auto px-3 py-2 font-mono text-xs space-y-1.5"
      >
        {visibleEntries.length === 0 ? (
          <p className="py-3 text-slate-500 dark:text-slate-500">
            Console cleared. Use Run, Stop, Reset, or place components to inspect workspace events.
          </p>
        ) : (
          visibleEntries.map((entry) => (
            <div key={entry.id} className="flex items-start gap-2.5 leading-relaxed">
              <span className="shrink-0 tabular-nums text-slate-400 dark:text-slate-500">
                {entry.timestamp}
              </span>
              <span
                className={`w-16 shrink-0 font-semibold uppercase text-[10px] pt-0.5 ${
                  entry.level === 'warning'
                    ? 'text-amber-600 dark:text-amber-400'
                    : entry.level === 'error'
                    ? 'text-red-600 dark:text-red-400'
                    : entry.level === 'system'
                    ? 'text-blue-700 dark:text-cyan-400'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                {entry.source}
              </span>
              <span className="text-slate-800 dark:text-slate-200">{entry.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
