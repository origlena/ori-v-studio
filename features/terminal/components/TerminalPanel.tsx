'use client';

import { useState } from 'react';
import {
  AlertTriangle,
  History,
  RefreshCw,
  ShieldAlert,
  Terminal as TerminalIcon,
  Trash2,
} from 'lucide-react';
import { useTerminalExecution } from '../hooks/useTerminalExecution';
import { TerminalCommandBar } from './TerminalCommandBar';
import { TerminalHistory } from './TerminalHistory';
import { TerminalOutput } from './TerminalOutput';
import { TerminalStatus } from './TerminalStatus';

export function TerminalPanel() {
  const {
    capabilities,
    capabilitiesLoading,
    activeExecution,
    outputLines,
    outputTruncated,
    isStreaming,
    isSubmitting,
    isCancelling,
    isRunning,
    history,
    historyLoading,
    commandHistory,
    cwd,
    errorCode,
    errorMessage,
    runCommandLine,
    runCommandId,
    cancelActive,
    reconnectStream,
    refreshHistory,
    clearOutput,
  } = useTerminalExecution();

  const [view, setView] = useState<'output' | 'history'>('output');

  const sandboxUnavailable = !capabilities.available;
  const canReconnect = Boolean(isRunning && !isStreaming && activeExecution);

  return (
    <div
      data-testid="terminal-panel"
      className="flex h-full flex-col overflow-hidden bg-white dark:bg-[#080E1A]"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5 dark:border-slate-800 dark:bg-[#0D1526]">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-display font-semibold text-slate-900 dark:text-slate-100">
            <TerminalIcon className="h-3.5 w-3.5 text-blue-600 dark:text-cyan-400" />
            <span>Workspace Terminal</span>
          </div>

          <TerminalStatus
            capabilities={capabilities}
            execution={activeExecution}
            outputTruncated={outputTruncated}
            isStreaming={isStreaming}
          />
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setView('output')}
            className={`rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
              view === 'output'
                ? 'bg-slate-200 text-slate-950 dark:bg-slate-800 dark:text-white'
                : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            Output
          </button>
          <button
            type="button"
            data-testid="terminal-history-toggle"
            onClick={() => {
              setView('history');
              void refreshHistory();
            }}
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
              view === 'history'
                ? 'bg-slate-200 text-slate-950 dark:bg-slate-800 dark:text-white'
                : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            <History className="h-3 w-3" />
            <span>History ({history.length})</span>
          </button>

          <button
            type="button"
            onClick={() => void refreshHistory()}
            disabled={capabilitiesLoading}
            aria-label="Refresh terminal status and history"
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-slate-500 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className={`h-3 w-3 ${capabilitiesLoading ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            data-testid="terminal-clear-button"
            onClick={clearOutput}
            aria-label="Clear terminal output"
            className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Trash2 className="h-3 w-3" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      {/* Fail-Closed Isolation Unavailable Banner */}
      {sandboxUnavailable && (
        <div
          data-testid="terminal-isolation-unavailable-banner"
          className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            <span>
              Isolated Sandbox Unavailable ({capabilities.isolationLevel}) — Terminal Execution Disabled
            </span>
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed opacity-90">{capabilities.reason}</p>
        </div>
      )}

      {/* Error / Timeout Banner */}
      {errorMessage && (
        <div
          data-testid="terminal-error-banner"
          className="flex shrink-0 items-center gap-2 border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-[11px] text-red-700 dark:text-red-300"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="font-mono font-semibold">{errorCode ?? 'ERROR'}:</span>
          <span className="truncate">{errorMessage}</span>
        </div>
      )}

      {/* Body */}
      {view === 'history' ? (
        <TerminalHistory items={history} loading={historyLoading} />
      ) : (
        <TerminalOutput
          lines={outputLines}
          isRunning={isRunning}
          sandboxAvailable={!sandboxUnavailable}
          outputTruncated={outputTruncated}
        />
      )}

      {/* Command Input Bar */}
      <TerminalCommandBar
        cwd={cwd}
        disabled={sandboxUnavailable}
        isRunning={isRunning}
        isSubmitting={isSubmitting}
        isCancelling={isCancelling}
        canReconnect={canReconnect}
        commandHistory={commandHistory}
        onSubmitCommandLine={runCommandLine}
        onQuickPreset={runCommandId}
        onCancel={cancelActive}
        onReconnect={reconnectStream}
      />
    </div>
  );
}
