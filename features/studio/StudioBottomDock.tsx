'use client';

import React, { useMemo } from 'react';
import {
  AlertCircle,
  Cpu,
  Hammer,
  History,
  Network,
  ShieldCheck,
  SquareTerminal,
  Terminal,
  TerminalSquare,
} from 'lucide-react';
import { useWorkspaceStore, type BottomPanelTab } from '@/stores/useWorkspaceStore';
import { useCompilerStore } from '@/stores/useCompilerStore';
import { useRuntimeStore } from '@/stores/useRuntimeStore';
import { validateCircuit } from '@/features/hardware/circuit-validator';
import { generateCircuitNetlist } from '@/features/hardware/netlist';
import { ValidationPanel } from './ValidationPanel';
import { NetlistPanel } from './NetlistPanel';
import { SimulationConsolePanel } from './SimulationConsolePanel';
import { SerialMonitorPanel } from './SerialMonitorPanel';
import { PeripheralInspectorPanel } from './PeripheralInspectorPanel';
import { BuildOutputPanel } from '@/features/compiler/components/BuildOutputPanel';
import { DiagnosticList } from '@/features/compiler/components/DiagnosticList';
import { BuildHistory } from '@/features/compiler/components/BuildHistory';
import { useBuildHistory } from '@/features/compiler/hooks/useBuildHistory';
import { TerminalPanel } from '@/features/terminal/components/TerminalPanel';
import { useTerminalStore } from '@/features/terminal/stores/useTerminalStore';

export function StudioBottomDock() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const bottomPanelTab = useWorkspaceStore((state) => state.bottomPanelTab);
  const setBottomPanelTab = useWorkspaceStore((state) => state.setBottomPanelTab);
  const consoleCount = useWorkspaceStore((state) => state.consoleEntries.length);

  useBuildHistory();

  const activeBuild = useCompilerStore((state) => state.activeBuild);
  const inspectedBuild = useCompilerStore((state) => state.inspectedBuild);
  const buildHistory = useCompilerStore((state) => state.buildHistory);
  const terminalExecution = useTerminalStore((state) => state.activeExecution);
  const terminalCapabilities = useTerminalStore((state) => state.capabilities);
  const runtimeUiStatus = useRuntimeStore((state) => state.uiStatus);
  const serialLogCount = useRuntimeStore((state) => state.serialLogs.length);

  const currentBuild = inspectedBuild ?? activeBuild;
  const projectHistoryCount = useMemo(
    () =>
      activeProject
        ? buildHistory.filter((b) => b.projectId === activeProject.id).length
        : buildHistory.length,
    [buildHistory, activeProject]
  );

  const { errorCount, warningCount, netCount } = useMemo(() => {
    if (!activeProject) return { errorCount: 0, warningCount: 0, netCount: 0 };
    const report = validateCircuit(
      activeProject.circuitNodes,
      activeProject.wires,
      activeProject.board
    );
    const netlist = generateCircuitNetlist(
      activeProject.circuitNodes,
      activeProject.wires,
      activeProject.board
    );
    return {
      errorCount: report.errorCount,
      warningCount: report.warningCount,
      netCount: netlist.nets.length,
    };
  }, [activeProject]);

  const diagErrors = currentBuild?.errorCount ?? 0;
  const diagWarnings = currentBuild?.warningCount ?? 0;
  const diagTotal = currentBuild?.diagnostics.length ?? 0;

  const TABS: {
    id: BottomPanelTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    meta: string;
    highlightError?: boolean;
  }[] = [
    {
      id: 'build',
      label: 'Build Output',
      icon: Hammer,
      meta: currentBuild ? currentBuild.status : 'idle',
      highlightError: currentBuild?.status === 'failed' || currentBuild?.status === 'timed_out',
    },
    {
      id: 'diagnostics',
      label: 'Diagnostics',
      icon: AlertCircle,
      meta:
        diagErrors > 0
          ? `${diagErrors} err · ${diagWarnings} warn`
          : diagWarnings > 0
          ? `${diagWarnings} warn`
          : `${diagTotal}`,
      highlightError: diagErrors > 0,
    },
    {
      id: 'history',
      label: 'Build History',
      icon: History,
      meta: `${projectHistoryCount}`,
    },
    {
      id: 'serial',
      label: 'Serial Monitor',
      icon: TerminalSquare,
      meta: serialLogCount > 0 ? `${serialLogCount}` : runtimeUiStatus.toLowerCase(),
      highlightError: runtimeUiStatus === 'Runtime error',
    },
    {
      id: 'peripherals',
      label: 'Peripherals & CPU',
      icon: Cpu,
      meta: runtimeUiStatus.toLowerCase(),
      highlightError: runtimeUiStatus === 'Runtime error',
    },
    {
      id: 'validation',
      label: 'Electrical Validation',
      icon: ShieldCheck,
      meta:
        errorCount > 0
          ? `${errorCount} err · ${warningCount} warn`
          : warningCount > 0
          ? `${warningCount} warn`
          : 'OK',
      highlightError: errorCount > 0,
    },
    {
      id: 'netlist',
      label: 'Netlist Inspector',
      icon: Network,
      meta: `${netCount} nets`,
    },
    {
      id: 'console',
      label: 'Console',
      icon: Terminal,
      meta: `${consoleCount}`,
    },
    {
      id: 'terminal',
      label: 'Terminal',
      icon: SquareTerminal,
      meta: terminalExecution
        ? terminalExecution.status.toLowerCase()
        : terminalCapabilities.available
        ? 'ready'
        : 'disabled',
      highlightError:
        terminalExecution?.status === 'FAILED' ||
        terminalExecution?.status === 'TIMED_OUT' ||
        terminalExecution?.status === 'RESOURCE_LIMIT_EXCEEDED',
    },
  ];

  return (
    <div className="flex h-full flex-col bg-white dark:bg-[#080E1A]">
      {/* Tab Bar */}
      <div
        role="tablist"
        aria-label="Firmware compiler, circuit inspection, and diagnostics panels"
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-200 bg-slate-100/80 px-2 dark:border-slate-800 dark:bg-[#0B1221]"
      >
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const active = bottomPanelTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`dock-tab-${tab.id}`}
              onClick={() => setBottomPanelTab(tab.id)}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 border-b-2 px-2.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                active
                  ? 'border-blue-600 text-slate-950 dark:border-cyan-400 dark:text-white'
                  : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{tab.label}</span>
              <span
                className={`font-mono text-[10px] tabular-nums ${
                  tab.highlightError
                    ? 'font-semibold text-red-600 dark:text-red-400'
                    : 'text-slate-400 dark:text-slate-500'
                }`}
              >
                {tab.meta}
              </span>
            </button>
          );
        })}
      </div>

      {/* Active Dock Content */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {bottomPanelTab === 'build' && <BuildOutputPanel />}
        {bottomPanelTab === 'diagnostics' && <DiagnosticList />}
        {bottomPanelTab === 'history' && <BuildHistory />}
        {bottomPanelTab === 'serial' && <SerialMonitorPanel />}
        {bottomPanelTab === 'peripherals' && <PeripheralInspectorPanel />}
        {bottomPanelTab === 'validation' && <ValidationPanel />}
        {bottomPanelTab === 'netlist' && <NetlistPanel />}
        {bottomPanelTab === 'console' && <SimulationConsolePanel />}
        {bottomPanelTab === 'terminal' && <TerminalPanel />}
      </div>
    </div>
  );
}
