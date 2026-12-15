'use client';

import React, { useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { validateCircuit } from '@/features/hardware/circuit-validator';
import type { ValidationSeverity } from '@/features/hardware/board-metadata';

type SeverityFilter = 'all' | ValidationSeverity;

export function ValidationPanel() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const setSelectedNodes = useWorkspaceStore((state) => state.setSelectedNodes);
  const selectWire = useWorkspaceStore((state) => state.selectWire);
  const setMobileTab = useWorkspaceStore((state) => state.setMobileTab);

  const [filter, setFilter] = useState<SeverityFilter>('all');

  const report = useMemo(() => {
    if (!activeProject) return null;
    return validateCircuit(
      activeProject.circuitNodes,
      activeProject.wires,
      activeProject.board
    );
  }, [activeProject]);

  if (!activeProject || !report) return null;

  const visibleIssues = report.issues.filter(
    (issue) => filter === 'all' || issue.severity === filter
  );

  const handleInspectIssue = (instanceIds: string[], wireIds?: string[]) => {
    if (wireIds && wireIds.length > 0 && instanceIds.length === 0) {
      selectWire(wireIds[0]);
    } else if (instanceIds.length > 0) {
      setSelectedNodes(instanceIds);
    }
    setMobileTab('circuit');
  };

  return (
    <div
      data-testid="validation-panel"
      className="flex h-full flex-col bg-white dark:bg-[#080E1A]"
    >
      {/* Filter Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-xs dark:border-slate-800 dark:bg-[#0D1526]">
        <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums">
          <span
            className={
              report.errorCount > 0
                ? 'font-semibold text-red-600 dark:text-red-400'
                : 'text-emerald-600 dark:text-emerald-400'
            }
          >
            {report.errorCount === 0
              ? 'No electrical errors'
              : `${report.errorCount} Error${report.errorCount > 1 ? 's' : ''}`}
          </span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">|</span>
          <span
            className={
              report.warningCount > 0
                ? 'font-semibold text-amber-600 dark:text-amber-400'
                : 'text-slate-500 dark:text-slate-400'
            }
          >
            {report.warningCount} Warning{report.warningCount === 1 ? '' : 's'}
          </span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">|</span>
          <span className="text-slate-500 dark:text-slate-400">
            {report.infoCount} Info
          </span>
        </div>

        <div className="flex items-center gap-0.5">
          {(['all', 'error', 'warning', 'info'] as SeverityFilter[]).map((sev) => (
            <button
              key={sev}
              type="button"
              onClick={() => setFilter(sev)}
              className={`rounded px-2 py-0.5 text-[11px] font-medium capitalize transition-colors cursor-pointer ${
                filter === sev
                  ? 'bg-slate-200 text-slate-950 dark:bg-slate-800 dark:text-white'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              {sev}
            </button>
          ))}
        </div>
      </div>

      {/* Issue List */}
      <div className="flex-1 overflow-y-auto px-3 py-2 space-y-1.5">
        {visibleIssues.length === 0 ? (
          <div className="flex items-center gap-2 py-4 text-xs text-emerald-700 dark:text-emerald-400">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>
              {report.issues.length === 0
                ? 'Deterministic electrical rule checks passed with no shorts, voltage mismatches, or pin conflicts.'
                : `No ${filter} diagnostics in the current circuit.`}
            </span>
          </div>
        ) : (
          visibleIssues.map((issue) => (
            <button
              key={issue.id}
              type="button"
              data-testid={`validation-issue-${issue.code}`}
              onClick={() => handleInspectIssue(issue.affectedInstanceIds, issue.wireIds)}
              className={`flex w-full items-start gap-2.5 rounded border px-2.5 py-2 text-left text-xs transition-colors cursor-pointer ${
                issue.severity === 'error'
                  ? 'border-red-200 bg-red-50/70 hover:bg-red-50 dark:border-red-900/60 dark:bg-red-950/25 dark:hover:bg-red-950/40'
                  : issue.severity === 'warning'
                  ? 'border-amber-200 bg-amber-50/70 hover:bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/20 dark:hover:bg-amber-950/35'
                  : 'border-slate-200 bg-slate-50/80 hover:bg-slate-100/80 dark:border-slate-800 dark:bg-slate-900/50 dark:hover:bg-slate-900'
              }`}
            >
              {issue.severity === 'error' ? (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400" />
              ) : issue.severity === 'warning' ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              ) : (
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-cyan-400" />
              )}

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-950 dark:text-slate-100">
                    {issue.title}
                  </span>
                  <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                    [{issue.code}]
                  </span>
                </div>
                <p className="mt-0.5 leading-relaxed text-slate-700 dark:text-slate-300">
                  {issue.message}
                </p>
              </div>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
