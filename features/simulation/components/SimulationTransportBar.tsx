'use client';

import React, { useRef } from 'react';
import {
  Cpu,
  Pause,
  Play,
  RotateCcw,
  Square,
  Upload,
} from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useSimulationStore } from '@/stores/useSimulationStore';
import { getBoardSimulationCapability } from '@/features/simulation/engine/board-capabilities';
import { AVR_SAMPLE_FIRMWARES } from '@/features/simulation/engine/avr-hex-fixtures';

const SPEED_OPTIONS = [0.25, 0.5, 1, 2];

export function SimulationTransportBar() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const setBottomPanelTab = useWorkspaceStore((state) => state.setBottomPanelTab);
  const appendConsole = useWorkspaceStore((state) => state.appendConsole);

  const status = useSimulationStore((state) => state.status);
  const selectedSampleId = useSimulationStore((state) => state.selectedSampleId);
  const firmwareSource = useSimulationStore((state) => state.firmwareSource);
  const customFirmwareLabel = useSimulationStore((state) => state.customFirmwareLabel);
  const speedMultiplier = useSimulationStore((state) => state.speedMultiplier);
  const snapshot = useSimulationStore((state) => state.snapshot);

  const startSimulation = useSimulationStore((state) => state.startSimulation);
  const pauseSimulation = useSimulationStore((state) => state.pauseSimulation);
  const resumeSimulation = useSimulationStore((state) => state.resumeSimulation);
  const stopSimulation = useSimulationStore((state) => state.stopSimulation);
  const resetSimulation = useSimulationStore((state) => state.resetSimulation);
  const setSpeedMultiplier = useSimulationStore((state) => state.setSpeedMultiplier);
  const selectSampleFirmware = useSimulationStore((state) => state.selectSampleFirmware);
  const loadUploadedHex = useSimulationStore((state) => state.loadUploadedHex);

  const hexInputRef = useRef<HTMLInputElement | null>(null);

  if (!activeProject) return null;

  const capability = getBoardSimulationCapability(activeProject.board);
  const isRunning = status === 'running';
  const isPaused = status === 'paused';

  const handleStartOrResume = () => {
    setBottomPanelTab('simulation');
    if (isPaused) {
      resumeSimulation();
      return;
    }
    startSimulation(activeProject.board, activeProject.circuitNodes, activeProject.wires);
  };

  const handleHexUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const res = loadUploadedHex(text, file.name, activeProject.board);
    if (res.ok) {
      appendConsole({
        level: 'info',
        source: 'shell',
        message: `Loaded Intel HEX "${file.name}" for AVR simulation.`,
      });
      setBottomPanelTab('simulation');
    } else {
      appendConsole({
        level: 'error',
        source: 'shell',
        message: res.error || 'Failed to parse Intel HEX file.',
      });
    }
    e.target.value = '';
  };

  if (!capability.supportsHexSimulation) {
    return (
      <div
        role="group"
        aria-label="Board simulation capability notice"
        data-testid="sim-unsupported-notice"
        className="hidden md:flex items-center gap-2 rounded-md border border-slate-200 bg-slate-100 px-2.5 h-8 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-[#080E1A] dark:text-slate-300"
        title={capability.notice}
      >
        <Cpu className="h-3.5 w-3.5 shrink-0 text-amber-500" />
        <span className="font-medium whitespace-nowrap">Compile &amp; DRC Only</span>
      </div>
    );
  }

  return (
    <div
      role="group"
      aria-label="AVR instruction simulation controls"
      className="flex items-center gap-1 rounded-md border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-[#080E1A]"
    >
      {/* Play / Pause */}
      {isRunning ? (
        <button
          type="button"
          onClick={pauseSimulation}
          aria-label="Pause AVR simulation"
          data-testid="sim-pause-btn"
          className="inline-flex h-7 items-center gap-1.5 rounded bg-amber-600 px-2.5 text-xs font-semibold text-white transition-colors hover:bg-amber-500 whitespace-nowrap cursor-pointer"
        >
          <Pause className="h-3 w-3" />
          <span className="hidden sm:inline">Pause</span>
        </button>
      ) : (
        <button
          type="button"
          onClick={handleStartOrResume}
          aria-label={isPaused ? 'Resume AVR simulation' : 'Start AVR simulation'}
          data-testid="sim-start-btn"
          className="inline-flex h-7 items-center gap-1.5 rounded bg-emerald-600 px-2.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 whitespace-nowrap cursor-pointer"
        >
          <Play className="h-3 w-3" />
          <span className="hidden sm:inline">{isPaused ? 'Resume' : 'Simulate'}</span>
        </button>
      )}

      {/* Stop */}
      <button
        type="button"
        onClick={stopSimulation}
        disabled={!isRunning && !isPaused}
        aria-label="Stop AVR simulation"
        data-testid="sim-stop-btn"
        className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-700 transition-colors hover:bg-white hover:text-slate-950 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed"
      >
        <Square className="h-3 w-3" />
      </button>

      {/* Reset MCU */}
      <button
        type="button"
        onClick={resetSimulation}
        disabled={!isRunning && !isPaused}
        aria-label="Reset AVR CPU and peripherals"
        data-testid="sim-reset-btn"
        className="inline-flex h-7 w-7 items-center justify-center rounded text-slate-700 transition-colors hover:bg-white hover:text-slate-950 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed"
      >
        <RotateCcw className="h-3 w-3" />
      </button>

      {/* Firmware Image Selector */}
      <select
        aria-label="Select AVR firmware image for simulation"
        data-testid="sim-firmware-select"
        value={firmwareSource === 'sample-hex' ? selectedSampleId : '__custom__'}
        onChange={(e) => {
          if (e.target.value !== '__custom__') {
            selectSampleFirmware(
              e.target.value,
              activeProject.board,
              activeProject.circuitNodes,
              activeProject.wires
            );
          }
        }}
        className="hidden xl:block h-7 max-w-[168px] rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-800 focus:outline-none focus:ring-1 focus:ring-cyan-500 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-200"
      >
        {firmwareSource !== 'sample-hex' && customFirmwareLabel && (
          <option value="__custom__">{customFirmwareLabel}</option>
        )}
        {AVR_SAMPLE_FIRMWARES.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </select>

      {/* Upload .hex */}
      <input
        ref={hexInputRef}
        type="file"
        accept=".hex"
        onChange={(e) => void handleHexUpload(e)}
        className="hidden"
        aria-label="Upload Intel HEX file"
      />
      <button
        type="button"
        onClick={() => hexInputRef.current?.click()}
        aria-label="Load custom .hex firmware file"
        title="Load compiled Intel .hex firmware"
        className="hidden lg:inline-flex h-7 w-7 items-center justify-center rounded text-slate-700 transition-colors hover:bg-white hover:text-slate-950 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
      >
        <Upload className="h-3 w-3" />
      </button>

      {/* Speed Selector */}
      <select
        aria-label="Simulation speed multiplier"
        value={String(speedMultiplier)}
        onChange={(e) => setSpeedMultiplier(Number(e.target.value))}
        className="hidden md:block h-7 rounded border border-slate-200 bg-white px-1.5 font-mono text-[11px] text-slate-700 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-200"
      >
        {SPEED_OPTIONS.map((sp) => (
          <option key={sp} value={String(sp)}>
            {sp}x
          </option>
        ))}
      </select>

      {/* Live Cycle Telemetry */}
      {snapshot && (isRunning || isPaused) && (
        <span
          data-testid="sim-telemetry-readout"
          className="hidden 2xl:inline-flex items-center gap-1.5 px-2 font-mono text-[11px] tabular-nums text-emerald-700 dark:text-emerald-300"
        >
          <span>{snapshot.virtualTimeMs.toFixed(1)}ms</span>
          <span className="text-slate-400">·</span>
          <span>{(snapshot.cycles / 1000).toFixed(0)}k cyc</span>
        </span>
      )}
    </div>
  );
}
