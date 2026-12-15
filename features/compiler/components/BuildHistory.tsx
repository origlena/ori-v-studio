'use client';

import {
  CheckCircle2,
  Clock,
  Download,
  Eye,
  FileJson,
  Loader2,
  RefreshCw,
  RotateCw,
  XCircle,
} from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useBuildHistory } from '../hooks/useBuildHistory';
import { useCompiler } from '../hooks/useCompiler';
import { formatLifecycleStageLabel } from '../types/compiler.types';

function formatBuildTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function BuildHistory() {
  const setBottomPanelTab = useWorkspaceStore((state) => state.setBottomPanelTab);
  const { buildHistory, historyLoading, refreshHistory } = useBuildHistory();
  const {
    inspectedBuild,
    isBuilding,
    inspectBuildRecord,
    downloadArtifact,
    triggerBuild,
  } = useCompiler();

  return (
    <div className="flex h-full flex-col overflow-hidden bg-white dark:bg-[#080E1A]">
      <div className="flex shrink-0 items-center justify-between border-b border-slate-200 bg-slate-50/80 px-3 py-1.5 text-[11px] dark:border-slate-800 dark:bg-[#0B1221]">
        <span className="font-medium text-slate-600 dark:text-slate-300">
          Recent Firmware Builds ({buildHistory.length})
        </span>
        <button
          type="button"
          onClick={() => void refreshHistory()}
          disabled={historyLoading}
          className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white cursor-pointer"
        >
          <RefreshCw className={`h-3 w-3 ${historyLoading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/80">
        {buildHistory.length === 0 ? (
          <div className="flex h-full items-center justify-center p-4 text-xs text-slate-500 dark:text-slate-400">
            {historyLoading
              ? 'Loading build history...'
              : 'No firmware builds recorded for this project yet.'}
          </div>
        ) : (
          buildHistory.map((item) => {
            const isSelected = inspectedBuild?.buildId === item.buildId;
            const primaryArtifact =
              item.artifacts.find((a) => a.isPrimary) ??
              item.artifacts.find((a) => a.extension !== '.json') ??
              null;
            const reportArtifact = item.artifacts.find((a) => a.fileName === 'build-report.json');

            return (
              <div
                key={item.buildId}
                data-testid="build-history-row"
                className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs ${
                  isSelected
                    ? 'bg-blue-50/70 dark:bg-blue-950/30'
                    : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  {item.lifecycleState === 'COMPLETED' ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  ) : item.lifecycleState === 'FAILED' ||
                    item.lifecycleState === 'TIMED_OUT' ||
                    item.lifecycleState === 'RESOURCE_LIMIT_EXCEEDED' ? (
                    <XCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                  ) : item.lifecycleState === 'CANCELLED' ? (
                    <Clock className="h-4 w-4 shrink-0 text-slate-400" />
                  ) : (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-blue-500" />
                  )}

                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                        {item.fqbn}
                      </span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        {formatLifecycleStageLabel(item.lifecycleState)}
                      </span>
                      <span className="font-mono text-[10px] text-slate-400 tabular-nums">
                        {formatBuildTime(item.createdAt)}
                      </span>
                      {item.durationMs > 0 && (
                        <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                          {(item.durationMs / 1000).toFixed(2)}s
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      {item.lifecycleState === 'COMPLETED' && primaryArtifact
                        ? `${primaryArtifact.fileName} (${(primaryArtifact.sizeBytes / 1024).toFixed(
                            1
                          )} KB)${
                            item.memoryUsage ? ` · Flash ${item.memoryUsage.flashPercent}%` : ''
                          }`
                        : item.failureReason ||
                          `${item.errorCount} error(s), ${item.warningCount} warning(s)`}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      inspectBuildRecord(item);
                      setBottomPanelTab(
                        item.lifecycleState === 'FAILED' && item.diagnostics.length > 0
                          ? 'diagnostics'
                          : 'build'
                      );
                    }}
                    className="inline-flex h-7 items-center gap-1 rounded border border-slate-200 px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <Eye className="h-3 w-3" />
                    <span>Inspect</span>
                  </button>

                  {item.lifecycleState === 'COMPLETED' && primaryArtifact && (
                    <button
                      type="button"
                      onClick={() => void downloadArtifact(item, primaryArtifact.fileName)}
                      className="inline-flex h-7 items-center gap-1 rounded border border-emerald-600/30 bg-emerald-500/10 px-2 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300 cursor-pointer"
                    >
                      <Download className="h-3 w-3" />
                      <span>{primaryArtifact.extension}</span>
                    </button>
                  )}

                  {item.lifecycleState === 'COMPLETED' && reportArtifact && (
                    <button
                      type="button"
                      onClick={() => void downloadArtifact(item, reportArtifact.fileName)}
                      title="Download JSON build report"
                      className="inline-flex h-7 items-center gap-1 rounded border border-blue-500/30 bg-blue-500/10 px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-500/20 dark:text-cyan-300 cursor-pointer"
                    >
                      <FileJson className="h-3 w-3" />
                      <span>Report</span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={isBuilding}
                    onClick={() =>
                      void triggerBuild({
                        board: item.board,
                        processorId: item.processorId,
                      })
                    }
                    className="inline-flex h-7 items-center gap-1 rounded border border-slate-200 px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <RotateCw className="h-3 w-3" />
                    <span>Rebuild</span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
