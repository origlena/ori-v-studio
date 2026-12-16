'use client';

import { useEffect, useRef } from 'react';
import { Pause, Play, RotateCcw, Square, Upload } from 'lucide-react';
import { useCompilerStore } from '@/stores/useCompilerStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useRuntimeStore, type HonestRuntimeUiStatus } from '@/stores/useRuntimeStore';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useCompiler } from '@/features/compiler/hooks/useCompiler';
import { getBoardRuntimeCapability } from '@/src/runtime/core/board-support';

const STATUS_STYLE: Record<HonestRuntimeUiStatus, string> = {
  Idle: 'border-slate-300 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300',
  'Build queued': 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  Compiling: 'border-blue-500/40 bg-blue-500/15 text-blue-800 dark:text-cyan-300',
  'Compilation failed': 'border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300',
  'Firmware ready': 'border-emerald-500/40 bg-emerald-500/15 text-emerald-800 dark:text-emerald-300',
  'Initializing emulator': 'border-blue-500/40 bg-blue-500/15 text-blue-800 dark:text-cyan-300',
  Running: 'border-emerald-500/50 bg-emerald-600 text-white',
  Paused: 'border-amber-500/50 bg-amber-500 text-slate-950',
  Stopped: 'border-slate-400 bg-slate-700 text-white',
  'Unsupported target': 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300',
  'Runtime error': 'border-red-500/50 bg-red-600 text-white',
};

export function RuntimeControlsBar() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const setBottomPanelTab = useWorkspaceStore((state) => state.setBottomPanelTab);
  const appendConsole = useWorkspaceStore((state) => state.appendConsole);
  const storageMode = useProjectsStore((state) => state.storageMode);
  const activeBuild = useCompilerStore((state) => state.activeBuild);
  const { triggerBuild } = useCompiler();

  const uiStatus = useRuntimeStore((state) => state.uiStatus);
  const statusDetail = useRuntimeStore((state) => state.statusDetail);
  const isBusy = useRuntimeStore((state) => state.isBusy);
  const loadedFirmware = useRuntimeStore((state) => state.loadedFirmware);
  const syncBuildStatus = useRuntimeStore((state) => state.syncBuildStatus);
  const syncProjectCircuit = useRuntimeStore((state) => state.syncProjectCircuit);
  const runCompiledBuild = useRuntimeStore((state) => state.runCompiledBuild);
  const loadLocalFirmware = useRuntimeStore((state) => state.loadLocalFirmware);
  const pause = useRuntimeStore((state) => state.pause);
  const resume = useRuntimeStore((state) => state.resume);
  const reset = useRuntimeStore((state) => state.reset);
  const stop = useRuntimeStore((state) => state.stop);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const isDemoMode = storageMode !== 'firebase';

  useEffect(() => {
    if (activeProject) {
      void syncProjectCircuit(activeProject);
    }
  }, [activeProject, syncProjectCircuit]);

  useEffect(() => {
    syncBuildStatus(activeBuild);
  }, [activeBuild, syncBuildStatus]);

  if (!activeProject) return null;
  const capability = getBoardRuntimeCapability(activeProject.board);
  const isRunning = uiStatus === 'Running';
  const isPaused = uiStatus === 'Paused';

  const handleRun = async () => {
    if (!capability.browserExecutionSupported) {
      setBottomPanelTab('peripherals');
      appendConsole({
        level: 'warning',
        source: 'runtime',
        message: `${capability.displayName}: ${capability.notes}`,
      });
      return;
    }

    if (isPaused) {
      await resume();
      return;
    }

    // If we have a matching completed cloud build with artifacts, run it directly
    if (
      activeBuild &&
      activeBuild.projectId === activeProject.id &&
      activeBuild.board === activeProject.board &&
      activeBuild.lifecycleState === 'COMPLETED' &&
      activeBuild.artifacts.length > 0
    ) {
      setBottomPanelTab('serial');
      await runCompiledBuild(activeBuild, activeProject, isDemoMode);
      return;
    }

    // If local firmware is already loaded, start it
    if (loadedFirmware) {
      setBottomPanelTab('serial');
      await useRuntimeStore.getState().start();
      return;
    }

    // Otherwise trigger cloud build and run on completion
    const built = await triggerBuild();
    if (built && built.lifecycleState === 'COMPLETED' && built.artifacts.length > 0) {
      setBottomPanelTab('serial');
      await runCompiledBuild(built, activeProject, isDemoMode);
    }
  };

  const handleUploadFirmware = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    setBottomPanelTab('serial');
    const ok = await loadLocalFirmware(file.name, bytes, activeProject, true);
    appendConsole({
      level: ok ? 'info' : 'error',
      source: 'runtime',
      message: ok
        ? `Started local firmware ${file.name} in browser hardware runtime.`
        : useRuntimeStore.getState().statusDetail || `Failed to load ${file.name}.`,
    });
  };

  return (
    <div
      role="group"
      aria-label="Browser hardware runtime controls"
      className="flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-[#080E1A]"
    >
      <span
        data-testid="runtime-status-pill"
        title={statusDetail || capability.notes}
        className={`hidden sm:inline-flex h-7 items-center rounded border px-2 text-[11px] font-semibold whitespace-nowrap ${STATUS_STYLE[uiStatus]}`}
      >
        {uiStatus}
      </span>

      {!isRunning ? (
        <button
          type="button"
          data-testid="runtime-start-button"
          disabled={isBusy}
          onClick={() => void handleRun()}
          title={
            !capability.browserExecutionSupported
              ? capability.notes
              : isPaused
              ? 'Resume hardware runtime'
              : 'Compile / Run firmware in browser emulator'
          }
          className="inline-flex h-7 items-center gap-1 rounded bg-blue-600 px-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap cursor-pointer"
        >
          <Play className="h-3 w-3" />
          <span className="hidden lg:inline">{isPaused ? 'Resume' : 'Run'}</span>
        </button>
      ) : (
        <button
          type="button"
          data-testid="runtime-pause-button"
          onClick={() => void pause()}
          title="Pause hardware runtime"
          className="inline-flex h-7 items-center gap-1 rounded bg-amber-500 px-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 whitespace-nowrap cursor-pointer"
        >
          <Pause className="h-3 w-3" />
          <span className="hidden lg:inline">Pause</span>
        </button>
      )}

      <button
        type="button"
        data-testid="runtime-reset-button"
        onClick={() => void reset()}
        disabled={!loadedFirmware}
        title="Hardware reset MCU"
        aria-label="Reset virtual MCU"
        className="inline-flex h-7 items-center gap-1 rounded px-1.5 text-xs font-medium text-slate-700 hover:bg-white disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
      >
        <RotateCcw className="h-3 w-3" />
      </button>

      <button
        type="button"
        data-testid="runtime-stop-button"
        onClick={() => void stop()}
        disabled={!isRunning && !isPaused}
        title="Stop hardware runtime"
        aria-label="Stop virtual MCU"
        className="inline-flex h-7 items-center gap-1 rounded px-1.5 text-xs font-medium text-slate-700 hover:bg-white disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
      >
        <Square className="h-3 w-3" />
      </button>

      <input
        ref={fileInputRef}
        type="file"
        accept=".hex,.uf2,.bin"
        className="hidden"
        onChange={(e) => void handleUploadFirmware(e)}
      />
      <button
        type="button"
        data-testid="runtime-upload-firmware-button"
        disabled={!capability.browserExecutionSupported}
        onClick={() => fileInputRef.current?.click()}
        title="Load local .hex / .uf2 / .bin firmware into browser emulator"
        aria-label="Load local firmware file"
        className="inline-flex h-7 items-center gap-1 rounded px-1.5 text-xs font-medium text-slate-700 hover:bg-white disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
      >
        <Upload className="h-3 w-3" />
      </button>
    </div>
  );
}
