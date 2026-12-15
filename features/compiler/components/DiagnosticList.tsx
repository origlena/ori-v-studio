'use client';

import { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  Trash2,
} from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useCompiler } from '../hooks/useCompiler';
import type { DiagnosticSeverity } from '../types/compiler.types';

export function DiagnosticList() {
  const setMobileTab = useWorkspaceStore((state) => state.setMobileTab);
  const { inspectedBuild, activeBuild, jumpToDiagnostic, clearDiagnostics } = useCompiler();
  const [filter, setFilter] = useState<'all' | DiagnosticSeverity>('all');

  const build = inspectedBuild ?? activeBuild;
  const diagnostics = useMemo(() => build?.diagnostics ?? [], [build?.diagnostics]);

  const filtered = useMemo(() => {
    if (filter === 'all') return diagnostics;
    return diagnostics.filter((d) => d.severity === filter);
  }, [diagnostics, filter]);

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-white dark:bg-[#080E1A]">
      {/* Filter Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/80 px-3 py-1.5 text-[11px] dark:border-slate-800 dark:bg-[#0B1221]">
        <div className="flex items-center gap-1">
          {(
            [
              { id: 'all', label: `All (${diagnostics.length})` },
              { id: 'error', label: `Errors (${errorCount})` },
              { id: 'warning', label: `Warnings (${warningCount})` },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setFilter(item.id)}
              className={`rounded px-2 py-0.5 font-medium transition-colors cursor-pointer ${
                filter === item.id
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {diagnostics.length > 0 && (
          <button
            type="button"
            onClick={clearDiagnostics}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white cursor-pointer"
          >
            <Trash2 className="h-3 w-3" />
            <span>Clear</span>
          </button>
        )}
      </div>

      {/* Diagnostic Rows */}
      <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/80">
        {filtered.length === 0 ? (
          <div className="flex h-full items-center justify-center gap-2 p-4 text-xs text-slate-500 dark:text-slate-400">
            <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            <span>
              {build
                ? 'No compiler diagnostics matching the active filter.'
                : 'Run a firmware build to inspect real GCC/Arduino CLI diagnostics.'}
            </span>
          </div>
        ) : (
          filtered.map((diag) => (
            <button
              key={diag.id}
              type="button"
              data-testid={`diagnostic-item-${diag.severity}`}
              onClick={() => {
                jumpToDiagnostic(diag);
                setMobileTab('code');
              }}
              className="flex w-full items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60 cursor-pointer"
            >
              {diag.severity === 'error' ? (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" />
              ) : diag.severity === 'warning' ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
              ) : (
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-500" />
              )}

              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-slate-900 dark:text-slate-100">
                  {diag.message}
                </p>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                  <span>
                    {diag.file}:{diag.line}:{diag.column}
                  </span>
                  {diag.code && (
                    <span className="rounded bg-slate-100 px-1 py-0.5 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                      {diag.code}
                    </span>
                  )}
                </div>
              </div>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
