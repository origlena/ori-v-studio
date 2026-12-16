'use client';

import { useEffect, useRef, useState } from 'react';
import { Send, TerminalSquare, Trash2 } from 'lucide-react';
import { useRuntimeStore } from '@/stores/useRuntimeStore';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { getBoardRuntimeCapability } from '@/src/runtime/core/board-support';

type LineEnding = 'nl' | 'cr' | 'crlf' | 'none';

export function SerialMonitorPanel() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const uiStatus = useRuntimeStore((state) => state.uiStatus);
  const serialLogs = useRuntimeStore((state) => state.serialLogs);
  const partialLine = useRuntimeStore((state) => state.partialSerialLine);
  const diagnostics = useRuntimeStore((state) => state.diagnostics);
  const baudRate = useRuntimeStore((state) => state.baudRate);
  const setBaudRate = useRuntimeStore((state) => state.setBaudRate);
  const sendSerialText = useRuntimeStore((state) => state.sendSerialText);
  const clearSerial = useRuntimeStore((state) => state.clearSerial);

  const [txText, setTxText] = useState('');
  const [lineEnding, setLineEnding] = useState<LineEnding>('nl');
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [serialLogs.length, partialLine]);

  const capability = activeProject ? getBoardRuntimeCapability(activeProject.board) : null;
  const canTransmit = uiStatus === 'Running' && Boolean(capability?.browserExecutionSupported);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!txText || !canTransmit) return;
    const suffix =
      lineEnding === 'nl'
        ? '\n'
        : lineEnding === 'cr'
        ? '\r'
        : lineEnding === 'crlf'
        ? '\r\n'
        : '';
    sendSerialText(`${txText}${suffix}`);
    setTxText('');
  };

  return (
    <div className="flex h-full flex-col bg-white dark:bg-[#080E1A]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5 dark:border-slate-800 dark:bg-[#0D1526]">
        <div className="flex items-center gap-2 text-xs">
          <TerminalSquare className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          <span className="font-display font-semibold text-slate-900 dark:text-slate-100">
            UART Serial Monitor
          </span>
          <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:bg-slate-800 dark:text-slate-300">
            {uiStatus}
          </span>
          {diagnostics && (
            <span className="hidden sm:inline font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
              TX {diagnostics.uartTxBytes} B · RX {diagnostics.uartRxBytes} B
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <select
            aria-label="Serial baud rate"
            value={baudRate}
            onChange={(e) => setBaudRate(Number(e.target.value))}
            className="h-7 rounded border border-slate-300 bg-white px-1.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-200"
          >
            <option value={9600}>9600 baud</option>
            <option value={57600}>57600 baud</option>
            <option value={115200}>115200 baud</option>
          </select>

          <select
            aria-label="Serial line ending"
            value={lineEnding}
            onChange={(e) => setLineEnding(e.target.value as LineEnding)}
            className="h-7 rounded border border-slate-300 bg-white px-1.5 font-mono text-[11px] text-slate-800 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-200"
          >
            <option value="nl">NL (\n)</option>
            <option value="cr">CR (\r)</option>
            <option value="crlf">CRLF</option>
            <option value="none">No line ending</option>
          </select>

          <button
            type="button"
            onClick={clearSerial}
            className="inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Trash2 className="h-3 w-3" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        data-testid="serial-monitor-log"
        role="log"
        aria-live="polite"
        className="flex-1 overflow-y-auto px-3 py-2 font-mono text-xs space-y-1"
      >
        {capability && !capability.browserExecutionSupported ? (
          <p className="py-3 text-amber-600 dark:text-amber-400">
            {capability.displayName}: {capability.notes}
          </p>
        ) : serialLogs.length === 0 && !partialLine ? (
          <p className="py-3 text-slate-500 dark:text-slate-400">
            No UART serial frames yet. Compile and click Run to observe live firmware Serial output.
          </p>
        ) : (
          <>
            {serialLogs.map((entry) => (
              <div key={entry.id} className="flex items-start gap-2 leading-relaxed">
                <span className="shrink-0 tabular-nums text-[10px] text-slate-400 pt-0.5">
                  {entry.timestamp}
                </span>
                <span
                  className={`shrink-0 w-7 text-[10px] font-bold uppercase pt-0.5 ${
                    entry.direction === 'tx'
                      ? 'text-blue-600 dark:text-cyan-400'
                      : entry.direction === 'system'
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  {entry.direction}
                </span>
                <span className="whitespace-pre-wrap break-all text-slate-800 dark:text-slate-200">
                  {entry.text}
                </span>
              </div>
            ))}
            {partialLine && (
              <div className="flex items-start gap-2 leading-relaxed">
                <span className="shrink-0 tabular-nums text-[10px] text-slate-400 pt-0.5">
                  ...
                </span>
                <span className="shrink-0 w-7 text-[10px] font-bold uppercase pt-0.5 text-emerald-600 dark:text-emerald-400">
                  rx
                </span>
                <span className="whitespace-pre-wrap break-all text-slate-800 dark:text-slate-200">
                  {partialLine}
                </span>
              </div>
            )}
          </>
        )}
      </div>

      <form
        onSubmit={handleSend}
        className="flex items-center gap-2 border-t border-slate-200 bg-slate-50 px-3 py-1.5 dark:border-slate-800 dark:bg-[#0D1526]"
      >
        <input
          type="text"
          value={txText}
          onChange={(e) => setTxText(e.target.value)}
          disabled={!canTransmit}
          placeholder={
            canTransmit
              ? 'Send text to MCU UART RX...'
              : 'Start AVR or RP2040 runtime to send serial input'
          }
          className="h-8 flex-1 rounded border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 disabled:opacity-60 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
        />
        <button
          type="submit"
          disabled={!canTransmit || !txText}
          className="inline-flex h-8 items-center gap-1.5 rounded bg-blue-600 px-3 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
        >
          <Send className="h-3.5 w-3.5" />
          <span>Send</span>
        </button>
      </form>
    </div>
  );
}
