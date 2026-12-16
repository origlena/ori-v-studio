'use client';

import Link from 'next/link';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Link2,
  Loader2,
  XCircle,
} from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useCompiler } from '../hooks/useCompiler';
import { formatLifecycleStageLabel } from '../types/compiler.types';

export function CompilerStatus() {
  const setBottomPanelTab = useWorkspaceStore((state) => state.setBottomPanelTab);
  const { activeBuild, inspectedBuild, boardAvailability, isBuilding, localRuntimeConnected } =
    useCompiler();

  const current = activeBuild ?? inspectedBuild;

  const openPanel = (tab: 'build' | 'diagnostics') => {
    setBottomPanelTab(tab);
  };

  if (isBuilding && current) {
    const phaseLabel = formatLifecycleStageLabel(current.lifecycleState);

    return (
      <button
        type="button"
        data-testid="compiler-status-badge"
        onClick={() => openPanel('build')}
        className="hidden xl:inline-flex h-8 items-center gap-1.5 rounded-md border border-blue-500/30 bg-blue-500/10 px-2.5 text-[11px] font-medium text-blue-700 dark:text-cyan-300 cursor-pointer whitespace-nowrap"
      >
        <Loader2 className="h-3 w-3 animate-spin" />
        <span>{phaseLabel}</span>
      </button>
    );
  }

  if (current) {
    if (current.lifecycleState === 'COMPLETED' || current.status === 'succeeded') {
      const flashPct = current.memoryUsage ? `${current.memoryUsage.flashPercent}% Flash` : null;
      return (
        <button
          type="button"
          data-testid="compiler-status-badge"
          onClick={() => openPanel('build')}
          className="hidden xl:inline-flex h-8 items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300 cursor-pointer whitespace-nowrap"
        >
          <CheckCircle2 className="h-3.5 w-3.5" />
          <span>Build Completed</span>
          <span className="font-mono text-[10px] opacity-80 tabular-nums">
            {(current.durationMs / 1000).toFixed(1)}s{flashPct ? ` · ${flashPct}` : ''}
          </span>
        </button>
      );
    }

    if (
      current.lifecycleState === 'FAILED' ||
      current.lifecycleState === 'TIMED_OUT' ||
      current.lifecycleState === 'RESOURCE_LIMIT_EXCEEDED'
    ) {
      const label =
        current.failureCode === 'COMPILER_ISOLATION_UNAVAILABLE'
          ? 'Isolation Disabled'
          : current.failureCode === 'TOOLCHAIN_UNAVAILABLE'
          ? 'Toolchain Unavailable'
          : current.lifecycleState === 'RESOURCE_LIMIT_EXCEEDED'
          ? 'Resource Limit Exceeded'
          : current.lifecycleState === 'TIMED_OUT'
          ? 'Build Timed Out'
          : `Failed (${current.errorCount || 1} err)`;
      return (
        <button
          type="button"
          data-testid="compiler-status-badge"
          onClick={() => openPanel(current.diagnostics.length > 0 ? 'diagnostics' : 'build')}
          className="hidden xl:inline-flex h-8 items-center gap-1.5 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 text-[11px] font-medium text-red-700 hover:bg-red-500/20 dark:text-red-300 cursor-pointer whitespace-nowrap"
        >
          <XCircle className="h-3.5 w-3.5" />
          <span>{label}</span>
        </button>
      );
    }

    if (current.lifecycleState === 'CANCELLED') {
      return (
        <button
          type="button"
          data-testid="compiler-status-badge"
          onClick={() => openPanel('build')}
          className="hidden xl:inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-300 bg-slate-100 px-2.5 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 cursor-pointer whitespace-nowrap"
        >
          <Clock className="h-3.5 w-3.5" />
          <span>Build Cancelled</span>
        </button>
      );
    }
  }

  if (localRuntimeConnected) {
    return (
      <Link
        href="/dashboard/dependencies"
        data-testid="compiler-status-badge"
        className="hidden xl:inline-flex h-8 items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300 whitespace-nowrap"
      >
        <Link2 className="h-3.5 w-3.5" />
        <span>Local Runtime Paired</span>
      </Link>
    );
  }

  if (boardAvailability && (!boardAvailability.installed || !boardAvailability.isolationReady)) {
    return (
      <button
        type="button"
        data-testid="compiler-status-badge"
        onClick={() => openPanel('build')}
        className="hidden xl:inline-flex h-8 items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 text-[11px] font-medium text-amber-800 dark:text-amber-300 cursor-pointer whitespace-nowrap"
      >
        <AlertTriangle className="h-3.5 w-3.5" />
        <span>
          {!boardAvailability.isolationReady
            ? 'Local Runtime Recommended'
            : `${boardAvailability.platformId} Pending`}
        </span>
      </button>
    );
  }

  return null;
}
