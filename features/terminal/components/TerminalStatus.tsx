'use client';

import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  TerminalExecutionRecord,
  TerminalIsolationCapabilities,
} from '@/server/terminal/types';

interface TerminalStatusProps {
  capabilities: TerminalIsolationCapabilities;
  execution: TerminalExecutionRecord | null;
  outputTruncated: boolean;
  isStreaming: boolean;
}

export function TerminalStatus({
  capabilities,
  execution,
  outputTruncated,
  isStreaming,
}: TerminalStatusProps) {
  const status = execution?.status ?? null;

  return (
    <div
      data-testid="terminal-status-bar"
      className="flex flex-wrap items-center gap-2 text-[11px]"
    >
      {/* Server Isolation Badge */}
      <span
        data-testid="terminal-isolation-badge"
        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium ${
          capabilities.available
            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
            : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
        }`}
      >
        {capabilities.available ? (
          <>
            <ShieldCheck className="h-3 w-3" />
            <span>Sandbox Active</span>
          </>
        ) : (
          <>
            <ShieldAlert className="h-3 w-3" />
            <span>Sandbox Unavailable</span>
          </>
        )}
      </span>

      {/* Execution State Badge */}
      {status && (
        <span
          data-testid="terminal-execution-status"
          className={`inline-flex items-center gap-1 font-semibold ${
            status === 'COMPLETED'
              ? 'text-emerald-600 dark:text-emerald-400'
              : status === 'FAILED' || status === 'RESOURCE_LIMIT_EXCEEDED'
              ? 'text-red-600 dark:text-red-400'
              : status === 'TIMED_OUT'
              ? 'text-amber-600 dark:text-amber-400'
              : status === 'CANCELLED'
              ? 'text-slate-500 dark:text-slate-400'
              : 'text-blue-600 dark:text-cyan-400'
          }`}
        >
          {status === 'COMPLETED' ? (
            <CheckCircle2 className="h-3.5 w-3.5" />
          ) : status === 'TIMED_OUT' ? (
            <Clock className="h-3.5 w-3.5" />
          ) : status === 'FAILED' ||
            status === 'CANCELLED' ||
            status === 'RESOURCE_LIMIT_EXCEEDED' ? (
            <XCircle className="h-3.5 w-3.5" />
          ) : (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          )}
          <span>{status}</span>
        </span>
      )}

      {execution && (
        <>
          <span className="font-mono text-slate-600 dark:text-slate-300 truncate max-w-[200px]">
            {execution.command.displayCommand}
          </span>
          {execution.exitCode !== null && (
            <span
              data-testid="terminal-exit-code"
              className="font-mono text-slate-500 dark:text-slate-400 tabular-nums"
            >
              exit {execution.exitCode}
            </span>
          )}
          {execution.durationMs !== null && (
            <span className="font-mono text-slate-500 dark:text-slate-400 tabular-nums">
              {(execution.durationMs / 1000).toFixed(2)}s
            </span>
          )}
        </>
      )}

      {isStreaming && (
        <span className="font-mono text-[10px] text-cyan-600 dark:text-cyan-400">
          SSE live
        </span>
      )}

      {outputTruncated && (
        <span
          data-testid="terminal-truncation-warning"
          className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="h-3 w-3" />
          <span>Output truncated (1 MiB cap)</span>
        </span>
      )}
    </div>
  );
}
