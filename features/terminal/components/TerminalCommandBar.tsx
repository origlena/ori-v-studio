'use client';

import React, { useState } from 'react';
import { Play, RefreshCw, Square } from 'lucide-react';
import type { TerminalCommandId } from '@/server/terminal/types';

interface TerminalCommandBarProps {
  cwd: string;
  disabled: boolean;
  isRunning: boolean;
  isSubmitting: boolean;
  isCancelling: boolean;
  canReconnect: boolean;
  commandHistory: string[];
  onSubmitCommandLine: (commandLine: string) => Promise<unknown>;
  onQuickPreset: (commandId: TerminalCommandId, args?: string[]) => Promise<unknown>;
  onCancel: () => Promise<void>;
  onReconnect: () => Promise<void>;
}

const PRESETS: { label: string; commandId: TerminalCommandId; args?: string[] }[] = [
  { label: 'ls', commandId: 'workspace.ls' },
  { label: 'tree', commandId: 'workspace.tree' },
  { label: 'pwd', commandId: 'workspace.pwd' },
  { label: 'node -v', commandId: 'node.version' },
  { label: 'tsc --noEmit', commandId: 'typescript.typecheck' },
];

export function TerminalCommandBar({
  cwd,
  disabled,
  isRunning,
  isSubmitting,
  isCancelling,
  canReconnect,
  commandHistory,
  onSubmitCommandLine,
  onQuickPreset,
  onCancel,
  onReconnect,
}: TerminalCommandBarProps) {
  const [input, setInput] = useState('');
  const [historyIndex, setHistoryIndex] = useState<number>(-1);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (disabled || isRunning || isSubmitting) return;
    const trimmed = input.trim();
    if (!trimmed) return;
    await onSubmitCommandLine(trimmed);
    setInput('');
    setHistoryIndex(-1);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (commandHistory.length === 0) return;
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.min(historyIndex + 1, commandHistory.length - 1);
      setHistoryIndex(next);
      setInput(commandHistory[next] ?? '');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = historyIndex - 1;
      if (next < 0) {
        setHistoryIndex(-1);
        setInput('');
      } else {
        setHistoryIndex(next);
        setInput(commandHistory[next] ?? '');
      }
    }
  };

  return (
    <div className="shrink-0 border-t border-slate-200 bg-slate-50 px-3 py-1.5 dark:border-slate-800 dark:bg-[#0B1221]">
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-[200px] flex-1 items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 py-1 dark:border-slate-700 dark:bg-[#060B14]">
          <span className="shrink-0 font-mono text-[11px] text-cyan-600 dark:text-cyan-400">
            {cwd}$
          </span>
          <label htmlFor="terminal-command-input" className="sr-only">
            Terminal command input
          </label>
          <input
            id="terminal-command-input"
            data-testid="terminal-command-input"
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={disabled}
            placeholder={
              disabled
                ? 'Terminal execution disabled (sandbox unavailable)'
                : 'Enter allowlisted command (e.g. ls, tree, tsc --noEmit)'
            }
            className="w-full bg-transparent font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 dark:text-slate-100 dark:placeholder:text-slate-500"
          />
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="submit"
            data-testid="terminal-run-button"
            disabled={disabled || isRunning || isSubmitting || !input.trim()}
            className="inline-flex h-7 items-center gap-1 rounded bg-blue-600 px-2.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          >
            <Play className="h-3 w-3" />
            <span>{isSubmitting ? 'Starting...' : 'Run'}</span>
          </button>

          {isRunning && (
            <button
              type="button"
              data-testid="terminal-stop-button"
              onClick={() => void onCancel()}
              disabled={isCancelling}
              className="inline-flex h-7 items-center gap-1 rounded bg-red-600 px-2.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50 cursor-pointer"
            >
              <Square className="h-3 w-3" />
              <span>{isCancelling ? 'Stopping...' : 'Stop'}</span>
            </button>
          )}

          {canReconnect && (
            <button
              type="button"
              data-testid="terminal-reconnect-button"
              onClick={() => void onReconnect()}
              className="inline-flex h-7 items-center gap-1 rounded border border-slate-300 px-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RefreshCw className="h-3 w-3" />
              <span>Reconnect</span>
            </button>
          )}
        </div>
      </form>

      {/* Allowlisted Presets */}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <span className="mr-1 text-[10px] font-medium text-slate-500 dark:text-slate-400">
          Allowlisted:
        </span>
        {PRESETS.map((preset) => (
          <button
            key={preset.commandId}
            type="button"
            disabled={disabled || isRunning || isSubmitting}
            onClick={() => void onQuickPreset(preset.commandId, preset.args)}
            className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-600 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45 dark:border-slate-800 dark:bg-[#080E1A] dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
          >
            {preset.label}
          </button>
        ))}
      </div>
    </div>
  );
}
