'use client';

import Link from 'next/link';
import {
  ArrowLeft,
  Check,
  Cpu,
  Download,
  Loader2,
  Play,
  RotateCcw,
  Save,
  Square,
} from 'lucide-react';
import { BOARD_SHORT_LABELS } from '@/config/app';
import { SaveStatus, SimulationShellStatus } from '@/types';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { serializeProjectForExport } from '@/lib/workspace-logic';
import { ThemeToggle } from '@/components/layout/ThemeToggle';
import { Button } from '@/components/ui/Button';
import { BuildButton } from '@/features/compiler/components/BuildButton';
import { BuildConfiguration } from '@/features/compiler/components/BuildConfiguration';
import { CompilerStatus } from '@/features/compiler/components/CompilerStatus';
import { FirmwareDownload } from '@/features/compiler/components/FirmwareDownload';
import { RuntimeControlsBar } from './RuntimeControlsBar';

export function StudioToolbar() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const saveStatus = useWorkspaceStore((state) => state.saveStatus);
  const simulationStatus = useWorkspaceStore((state) => state.simulationStatus);
  const setSaveStatus = useWorkspaceStore((state) => state.setSaveStatus);
  const triggerRunShellCheck = useWorkspaceStore((state) => state.triggerRunShellCheck);
  const triggerStopShell = useWorkspaceStore((state) => state.triggerStopShell);
  const triggerResetWorkspace = useWorkspaceStore((state) => state.triggerResetWorkspace);
  const appendConsole = useWorkspaceStore((state) => state.appendConsole);

  const saveProject = useProjectsStore((state) => state.saveProject);
  const storageMode = useProjectsStore((state) => state.storageMode);

  if (!activeProject) return null;

  const handleSave = async () => {
    setSaveStatus(SaveStatus.SAVING);
    try {
      await saveProject(activeProject);
      setSaveStatus(SaveStatus.SAVED);
      appendConsole({
        level: 'info',
        source: storageMode === 'firebase' ? 'firebase' : 'workspace',
        message:
          storageMode === 'firebase'
            ? `Saved "${activeProject.name}" to Firebase Firestore.`
            : `Saved "${activeProject.name}" to local Demo Mode browser storage.`,
      });
    } catch (err) {
      setSaveStatus(SaveStatus.ERROR);
      appendConsole({
        level: 'error',
        source: 'firebase',
        message: err instanceof Error ? err.message : 'Failed to save project.',
      });
    }
  };

  const handleExportJson = () => {
    const json = serializeProjectForExport(activeProject);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${activeProject.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.ori.json`;
    link.click();
    URL.revokeObjectURL(url);
    appendConsole({
      level: 'info',
      source: 'workspace',
      message: `Exported portable JSON archive for "${activeProject.name}".`,
    });
  };

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-white px-2.5 sm:gap-3 sm:px-4 dark:border-slate-800 dark:bg-[#0B1221]">
      {/* Left: Back & Project Identity */}
      <div className="flex min-w-0 items-center gap-2">
        <Link
          href="/dashboard"
          aria-label="Back to Dashboard"
          className="inline-flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-md border border-slate-200 text-slate-600 hover:bg-slate-100 hover:text-slate-950 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
        >
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Cpu className="hidden h-4 w-4 shrink-0 text-blue-600 sm:inline dark:text-cyan-400" />
            <h1 className="truncate font-display text-xs sm:text-sm font-semibold text-slate-950 dark:text-white">
              {activeProject.name}
            </h1>
          </div>
          <p className="truncate text-[10px] sm:text-[11px] text-slate-500 dark:text-slate-400">
            {BOARD_SHORT_LABELS[activeProject.board]} ·{' '}
            <span className="hidden md:inline">
              {storageMode === 'firebase' ? 'Firebase Firestore' : 'Demo Mode'} ·{' '}
            </span>
            <span
              data-testid="save-status-text"
              className={
                saveStatus === SaveStatus.UNSAVED
                  ? 'text-amber-600 dark:text-amber-400'
                  : saveStatus === SaveStatus.ERROR
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-slate-600 dark:text-slate-400'
              }
            >
              {saveStatus === SaveStatus.SAVED && 'Saved'}
              {saveStatus === SaveStatus.UNSAVED && 'Unsaved changes'}
              {saveStatus === SaveStatus.SAVING && 'Saving...'}
              {saveStatus === SaveStatus.ERROR && 'Save failed'}
            </span>
          </p>
        </div>
      </div>

      {/* Center: Firmware Build Engine + Electrical Check Controls */}
      <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
        <div
          role="group"
          aria-label="Firmware compiler controls"
          className="flex items-center gap-1"
        >
          <BuildConfiguration />
          <BuildButton />
          <CompilerStatus />
          <FirmwareDownload />
        </div>

        <RuntimeControlsBar />

        <div
          role="group"
          aria-label="Electrical check shell controls"
          className="hidden xl:flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-[#080E1A]"
        >
          <button
            type="button"
            onClick={triggerRunShellCheck}
            aria-label="Run deterministic electrical validation check"
            title="Run Deterministic Electrical Rule & Netlist Check"
            className={`inline-flex h-7 items-center gap-1.5 rounded px-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              simulationStatus === SimulationShellStatus.SHELL_CHECK
                ? 'bg-blue-600 text-white'
                : 'text-slate-700 hover:bg-white hover:text-slate-950 dark:text-slate-200 dark:hover:bg-slate-800'
            }`}
          >
            <Play className="h-3 w-3" />
            <span className="hidden lg:inline">Check</span>
          </button>

          <button
            type="button"
            onClick={triggerStopShell}
            aria-label="Stop simulation shell"
            className={`inline-flex h-7 items-center gap-1 rounded px-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
              simulationStatus === SimulationShellStatus.STOPPED
                ? 'bg-slate-800 text-white dark:bg-slate-700'
                : 'text-slate-700 hover:bg-white hover:text-slate-950 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
          >
            <Square className="h-3 w-3" />
          </button>

          <button
            type="button"
            onClick={triggerResetWorkspace}
            aria-label="Reset workspace viewport and shell"
            title="Reset viewport zoom/pan"
            className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs font-medium text-slate-700 transition-colors hover:bg-white hover:text-slate-950 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Right: Save, Export, Theme */}
      <div className="flex items-center gap-1.5 shrink-0">
        <Button
          variant="outline"
          size="sm"
          onClick={handleExportJson}
          aria-label="Export project JSON"
          className="hidden lg:inline-flex"
        >
          <Download className="h-3.5 w-3.5" />
          <span className="hidden 2xl:inline">Export</span>
        </Button>

        <Button
          variant="primary"
          size="sm"
          onClick={() => void handleSave()}
          disabled={saveStatus === SaveStatus.SAVING}
          aria-label="Save project"
        >
          {saveStatus === SaveStatus.SAVING ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : saveStatus === SaveStatus.SAVED ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <Save className="h-3.5 w-3.5" />
          )}
          <span>Save</span>
        </Button>

        <div className="hidden sm:block">
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
