'use client';

import React, { useMemo, useState } from 'react';
import { Check, Code2, Copy, Download, Network } from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { generateCircuitNetlist } from '@/features/hardware/netlist';
import { WIRE_COLOR_BY_SIGNAL } from '@/features/hardware/board-interactions';

export function NetlistPanel() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const setSelectedNodes = useWorkspaceStore((state) => state.setSelectedNodes);
  const appendConsole = useWorkspaceStore((state) => state.appendConsole);

  const [viewMode, setViewMode] = useState<'table' | 'json'>('table');
  const [copied, setCopied] = useState(false);

  const netlist = useMemo(() => {
    if (!activeProject) return null;
    return generateCircuitNetlist(
      activeProject.circuitNodes,
      activeProject.wires,
      activeProject.board
    );
  }, [activeProject]);

  if (!activeProject || !netlist) return null;

  const jsonOutput = JSON.stringify(netlist, null, 2);

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(jsonOutput);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      appendConsole({
        level: 'warning',
        source: 'workspace',
        message: 'Clipboard access denied by browser; use Export JSON instead.',
      });
    }
  };

  const handleDownloadJson = () => {
    const blob = new Blob([jsonOutput], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${activeProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.netlist.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      data-testid="netlist-panel"
      className="flex h-full flex-col bg-white dark:bg-[#080E1A]"
    >
      {/* Netlist Sub-Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-xs dark:border-slate-800 dark:bg-[#0D1526]">
        <div className="flex items-center gap-2 font-mono text-[11px] text-slate-600 dark:text-slate-300">
          <span className="font-semibold text-slate-900 dark:text-white">
            Board: {netlist.board}
          </span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">|</span>
          <span className="tabular-nums">{netlist.components.length} components</span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">|</span>
          <span className="tabular-nums">{netlist.nets.length} nets</span>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => setViewMode('table')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
                viewMode === 'table'
                  ? 'bg-slate-200 text-slate-950 dark:bg-slate-800 dark:text-white'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              <Network className="h-3 w-3" />
              <span>Nets</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('json')}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
                viewMode === 'json'
                  ? 'bg-slate-200 text-slate-950 dark:bg-slate-800 dark:text-white'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              <Code2 className="h-3 w-3" />
              <span>JSON</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleCopyJson()}
            aria-label="Copy netlist JSON"
            className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadJson}
            aria-label="Download netlist JSON"
            className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
          >
            <Download className="h-3 w-3" />
            <span>Export</span>
          </button>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-3 py-2">
        {viewMode === 'json' ? (
          <pre
            data-testid="netlist-json-pre"
            className="font-mono text-[11px] leading-relaxed text-slate-800 dark:text-slate-200"
          >
            {jsonOutput}
          </pre>
        ) : netlist.nets.length === 0 ? (
          <p className="py-4 text-xs text-slate-500 dark:text-slate-400">
            No electrical nets yet. Click any two physical pins on the hardware canvas to establish a connection.
          </p>
        ) : (
          <div className="divide-y divide-slate-200 text-xs dark:divide-slate-800">
            {netlist.nets.map((net) => {
              const uniqueInstances = Array.from(
                new Set(net.connections.map((c) => c.instanceId))
              );
              const swatch = WIRE_COLOR_BY_SIGNAL[net.signalHint];
              return (
                <button
                  key={net.id}
                  type="button"
                  onClick={() => setSelectedNodes(uniqueInstances)}
                  className="flex w-full items-start gap-3 py-2 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-900/60 cursor-pointer"
                >
                  <div className="flex w-32 shrink-0 items-center gap-2 font-mono">
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-xs"
                      style={{ backgroundColor: swatch }}
                    />
                    <span className="truncate font-semibold text-slate-900 dark:text-white">
                      {net.name}
                    </span>
                  </div>
                  <div className="min-w-0 flex-1 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                    {net.connections
                      .map((c) => `${c.componentName}.${c.pinLabel}`)
                      .join('  ↔  ')}
                  </div>
                  <span className="shrink-0 font-mono text-[10px] capitalize text-slate-400">
                    {net.signalHint}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
