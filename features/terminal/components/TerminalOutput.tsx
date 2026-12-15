'use client';

import { useEffect, useRef } from 'react';
import type { TerminalOutputLine } from '../stores/useTerminalStore';

interface TerminalOutputProps {
  lines: TerminalOutputLine[];
  isRunning: boolean;
  sandboxAvailable: boolean;
  outputTruncated: boolean;
}

export function TerminalOutput({
  lines,
  isRunning,
  sandboxAvailable,
  outputTruncated,
}: TerminalOutputProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines.length]);

  return (
    <div
      ref={scrollRef}
      role="log"
      aria-live="polite"
      data-testid="terminal-output-log"
      className="min-h-0 flex-1 overflow-y-auto bg-[#060B14] px-3 py-2 font-mono text-xs leading-relaxed text-slate-200"
    >
      {outputTruncated && (
        <div className="mb-2 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200">
          Output exceeded the 1 MiB safety buffer and was truncated.
        </div>
      )}

      {lines.length === 0 ? (
        <p className="py-2 text-[11px] text-slate-500">
          {!sandboxAvailable
            ? 'Terminal execution output is inactive while sandbox isolation is disabled.'
            : isRunning
            ? '[terminal] Streaming isolated execution output...'
            : 'Run an allowlisted workspace command below to stream isolated output.'}
        </p>
      ) : (
        <div className="space-y-0.5">
          {lines.map((line) => (
            <pre
              key={line.id}
              data-stream={line.stream}
              className={`whitespace-pre-wrap break-words font-mono text-xs ${
                line.stream === 'stderr'
                  ? 'text-red-300'
                  : line.stream === 'system'
                  ? 'text-amber-300'
                  : 'text-slate-100'
              }`}
            >
              {line.text}
            </pre>
          ))}
        </div>
      )}
    </div>
  );
}
