'use client';

import { useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  Check,
  Cpu,
  Download,
  FileCode2,
  Loader2,
  Play,
  RotateCcw,
  Save,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import { BOARD_LABELS, BOARD_SHORT_LABELS } from '@/config/app';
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
import { SimulationTransportBar } from '@/features/simulation/components/SimulationTransportBar';
import { getBoardSimulationCapability } from '@/features/simulation/engine/board-capabilities';

export function StudioToolbar() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const activeFileId = useWorkspaceStore((state) => state.activeFileId);
  const saveStatus = useWorkspaceStore((state) => state.saveStatus);
  const simulationStatus = useWorkspaceStore((state) => state.simulationStatus);
  const setSaveStatus = useWorkspaceStore((state) => state.setSaveStatus);
  const triggerRunShellCheck = useWorkspaceStore((state) => state.triggerRunShellCheck);
  const triggerStopShell = useWorkspaceStore((state) => state.triggerStopShell);
  const triggerResetWorkspace = useWorkspaceStore((state) => state.triggerResetWorkspace);
  const renameActiveProject = useWorkspaceStore((state) => state.renameActiveProject);
  const appendConsole = useWorkspaceStore((state) => state.appendConsole);

  const saveProject = useProjectsStore((state) => state.saveProject);
  const storageMode = useProjectsStore((state) => state.storageMode);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState('');

  if (!activeProject) return null;

  const simCapability = getBoardSimulationCapability(activeProject.board);
  const activeFile = activeProject.files.find((f) => f.id === activeFileId) ?? activeProject.files[0];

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

  const handleExportActiveSource = () => {
    if (!activeFile) return;
    const blob = new Blob([activeFile.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = activeFile.name.split('/').pop() || 'sketch.ino';
    link.click();
    URL.revokeObjectURL(url);
  };

  const openProjectDrawer = () => {
    setNameDraft(activeProject.name);
    setDrawerOpen(true);
  };

  return (
    <>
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

        {/* Center: Real AVR Simulation Transport + Firmware Compiler + Electrical DRC */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <SimulationTransportBar />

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

          <div
            role="group"
            aria-label="Electrical check controls"
            className="hidden 2xl:flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-[#080E1A]"
          >
            <button
              type="button"
              onClick={triggerRunShellCheck}
              aria-label="Run deterministic electrical validation check"
              title="Run Electrical Rule & Netlist Check"
              className={`inline-flex h-7 items-center gap-1.5 rounded px-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                simulationStatus === SimulationShellStatus.SHELL_CHECK
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-700 hover:bg-white hover:text-slate-950 dark:text-slate-200 dark:hover:bg-slate-800'
              }`}
            >
              <Play className="h-3 w-3" />
              <span>DRC Check</span>
            </button>

            <button
              type="button"
              onClick={triggerStopShell}
              aria-label="Clear electrical check status"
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
              aria-label="Reset workspace viewport"
              title="Reset viewport zoom/pan"
              className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs font-medium text-slate-700 transition-colors hover:bg-white hover:text-slate-950 dark:text-slate-300 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
            </button>
          </div>
        </div>

        {/* Right: Project Settings Drawer, Save, Theme */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={openProjectDrawer}
            aria-label="Open project settings and export options"
            data-testid="project-settings-btn"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </button>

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
            <span className="hidden sm:inline">Save</span>
          </Button>

          <div className="hidden sm:block">
            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* Compact Project Settings & Export Modal */}
      {drawerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Project Settings and Export"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-800 dark:bg-[#0D1526]">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3 dark:border-slate-800">
              <h2 className="font-display text-base font-bold text-slate-950 dark:text-white">
                Project Settings &amp; Export
              </h2>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close project settings"
                className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-4 text-xs">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300">
                  Project Name
                </label>
                <div className="mt-1.5 flex gap-2">
                  <input
                    type="text"
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    aria-label="Project name"
                    className="h-9 min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-3 text-sm text-slate-900 dark:border-slate-700 dark:bg-[#080E1A] dark:text-white"
                  />
                  <Button
                    size="sm"
                    onClick={() => {
                      renameActiveProject(nameDraft);
                      setDrawerOpen(false);
                    }}
                  >
                    Rename
                  </Button>
                </div>
              </div>

              <div className="rounded-md border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-[#080E1A]">
                <p className="font-semibold text-slate-900 dark:text-white">
                  {BOARD_LABELS[activeProject.board]}
                </p>
                <p className="mt-1 text-slate-600 dark:text-slate-400">
                  Simulation Engine: <span className="font-mono">{simCapability.engineName}</span>
                </p>
                <p className="mt-1 text-slate-500 dark:text-slate-400">{simCapability.notice}</p>
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <Button variant="outline" size="sm" onClick={handleExportActiveSource}>
                  <FileCode2 className="h-3.5 w-3.5" />
                  <span>Export {activeFile?.name ?? 'Code'}</span>
                </Button>
                <Button variant="outline" size="sm" onClick={handleExportJson}>
                  <Download className="h-3.5 w-3.5" />
                  <span>Export .ori.json</span>
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
