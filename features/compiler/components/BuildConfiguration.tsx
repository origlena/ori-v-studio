'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Cpu,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { TargetBoard } from '@/types';
import { BOARD_SHORT_LABELS } from '@/config/app';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useCompiler } from '../hooks/useCompiler';
import {
  ALLOWED_BUILD_FLAGS,
  SUPPORTED_BOARD_TOOLCHAINS,
  resolveBoardFqbn,
  type OptimizationLevel,
} from '../types/compiler.types';

const SELECTABLE_BOARDS = [
  TargetBoard.ARDUINO_UNO,
  TargetBoard.ARDUINO_NANO,
  TargetBoard.ARDUINO_MEGA,
  TargetBoard.ESP32_DEVKIT,
  TargetBoard.ESP8266_NODEMCU,
  TargetBoard.RASPBERRY_PI_PICO,
] as const;

const OPTIMIZATION_OPTIONS: { value: OptimizationLevel; label: string; hint: string }[] = [
  { value: 'Os', label: '-Os (Size)', hint: 'Default AVR/embedded size optimization' },
  { value: 'O2', label: '-O2 (Speed)', hint: 'Higher runtime performance, larger flash footprint' },
  { value: 'Og', label: '-Og (Debug)', hint: 'Debug-friendly optimization preserving line info' },
];

export function BuildConfiguration() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const switchPrimaryBoard = useWorkspaceStore((state) => state.switchPrimaryBoard);
  const {
    environment,
    localRuntimeConnected,
    boardAvailability,
    boardToolchain,
    currentProcessorId,
    currentClockFrequency,
    currentFlashSize,
    currentFlashMode,
    optimization,
    buildFlags,
    verbose,
    setProcessorId,
    setClockFrequency,
    setFlashSize,
    setFlashMode,
    setOptimization,
    toggleBuildFlag,
    setVerbose,
  } = useCompiler();

  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (!activeProject) return null;

  const activeBoard = activeProject.board;
  const isAvailable = Boolean(
    localRuntimeConnected || (boardAvailability?.installed && boardAvailability?.isolationReady)
  );
  const shortBoardLabel =
    activeBoard === TargetBoard.ARDUINO_UNO
      ? 'Uno R3'
      : activeBoard === TargetBoard.ARDUINO_NANO
      ? 'Nano'
      : activeBoard === TargetBoard.ARDUINO_MEGA
      ? 'Mega 2560'
      : activeBoard === TargetBoard.ESP32_DEVKIT
      ? 'ESP32'
      : activeBoard === TargetBoard.ESP8266_NODEMCU
      ? 'ESP8266'
      : activeBoard === TargetBoard.RASPBERRY_PI_PICO
      ? 'RP2040'
      : activeBoard;

  const resolvedPreview = resolveBoardFqbn(activeBoard, currentProcessorId, {
    clockFrequency: currentClockFrequency,
    flashSize: currentFlashSize,
    flashMode: currentFlashMode,
  });

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="build-config-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((prev) => !prev)}
        title="Configure target board, processor, flash/clock settings, and compiler options"
        className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 dark:border-slate-700 dark:bg-[#0D1526] dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
      >
        <SlidersHorizontal className="h-3.5 w-3.5 text-blue-600 dark:text-cyan-400" />
        <span className="hidden lg:inline">{shortBoardLabel}</span>
        {boardAvailability && !isAvailable && (
          <AlertTriangle
            className="h-3 w-3 text-amber-500"
            aria-label="Toolchain or isolation unavailable"
          />
        )}
        <ChevronDown className="h-3 w-3 text-slate-400" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Firmware build configuration"
          data-testid="build-config-popover"
          className="absolute right-0 top-10 z-50 max-h-[80vh] w-88 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-lg border border-slate-200 bg-white p-3.5 shadow-xl dark:border-slate-700 dark:bg-[#0D1526]"
        >
          <div className="flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-800">
            <div className="flex items-center gap-1.5">
              <Cpu className="h-3.5 w-3.5 text-blue-600 dark:text-cyan-400" />
              <span className="text-xs font-semibold text-slate-950 dark:text-white">
                Target &amp; Compiler Configuration
              </span>
            </div>
            {environment?.arduinoCliVersion && (
              <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                CLI {environment.arduinoCliVersion}
              </span>
            )}
          </div>

          {/* Target Board Selector */}
          <div className="mt-3 space-y-1.5">
            <label
              htmlFor="compiler-board-select"
              className="block text-[11px] font-medium text-slate-600 dark:text-slate-300"
            >
              Target Board
            </label>
            <select
              id="compiler-board-select"
              data-testid="compiler-board-select"
              value={activeBoard}
              onChange={(e) => {
                const next = e.target.value as TargetBoard;
                switchPrimaryBoard(next);
              }}
              className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
            >
              {SELECTABLE_BOARDS.map((boardKey) => {
                const info = (
                  SUPPORTED_BOARD_TOOLCHAINS as Partial<Record<TargetBoard, { displayName: string }>>
                )[boardKey];
                const probe = environment?.boards.find((b) => b.board === boardKey);
                const statusSuffix = localRuntimeConnected
                  ? ' (Local Runtime)'
                  : probe && !probe.isolationReady
                  ? ' (Local Runtime Recommended)'
                  : probe && !probe.installed
                  ? ' (Local Runtime Required)'
                  : '';
                return (
                  <option key={boardKey} value={boardKey}>
                    {info?.displayName ?? BOARD_SHORT_LABELS[boardKey]}
                    {statusSuffix}
                  </option>
                );
              })}
            </select>
          </div>

          {/* Processor / Bootloader Variant */}
          {boardToolchain && (
            <div className="mt-3 space-y-1.5">
              <label
                htmlFor="compiler-processor-select"
                className="block text-[11px] font-medium text-slate-600 dark:text-slate-300"
              >
                Processor / Bootloader
              </label>
              <select
                id="compiler-processor-select"
                data-testid="compiler-processor-select"
                value={currentProcessorId ?? boardToolchain.defaultProcessorId}
                onChange={(e) => setProcessorId(activeBoard, e.target.value)}
                className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
              >
                {boardToolchain.processors.map((proc) => (
                  <option key={proc.id} value={proc.id}>
                    {proc.label}
                  </option>
                ))}
              </select>
              <p className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                MCU: {resolvedPreview?.mcu ?? boardToolchain.mcu} · Core{' '}
                {boardToolchain.platformId}@{boardToolchain.pinnedCoreVersion}
              </p>
              <p className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                FQBN: {resolvedPreview?.fqbn ?? boardToolchain.defaultFqbn}
              </p>
            </div>
          )}

          {/* Clock & Flash Settings */}
          {boardToolchain && (
            <div className="mt-3 grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label
                  htmlFor="compiler-clock-select"
                  className="block text-[11px] font-medium text-slate-600 dark:text-slate-300"
                >
                  Clock Frequency
                </label>
                <select
                  id="compiler-clock-select"
                  value={currentClockFrequency ?? boardToolchain.defaultClockFrequency}
                  onChange={(e) => setClockFrequency(activeBoard, e.target.value)}
                  disabled={boardToolchain.clockOptions.length <= 1}
                  className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-900 disabled:opacity-70 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
                >
                  {boardToolchain.clockOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="compiler-flash-select"
                  className="block text-[11px] font-medium text-slate-600 dark:text-slate-300"
                >
                  Flash Size
                </label>
                <select
                  id="compiler-flash-select"
                  value={currentFlashSize ?? boardToolchain.defaultFlashSize}
                  onChange={(e) => setFlashSize(activeBoard, e.target.value)}
                  disabled={boardToolchain.flashSizeOptions.length <= 1}
                  className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-900 disabled:opacity-70 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
                >
                  {boardToolchain.flashSizeOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {boardToolchain?.flashModeOptions && boardToolchain.flashModeOptions.length > 0 && (
            <div className="mt-2.5 space-y-1">
              <label
                htmlFor="compiler-flash-mode-select"
                className="block text-[11px] font-medium text-slate-600 dark:text-slate-300"
              >
                ESP32 Flash Mode
              </label>
              <select
                id="compiler-flash-mode-select"
                value={currentFlashMode ?? boardToolchain.defaultFlashMode}
                onChange={(e) => setFlashMode(activeBoard, e.target.value)}
                className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
              >
                {boardToolchain.flashModeOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Optimization Level */}
          <div className="mt-3 space-y-1.5">
            <label
              htmlFor="compiler-optimization-select"
              className="block text-[11px] font-medium text-slate-600 dark:text-slate-300"
            >
              Optimization
            </label>
            <select
              id="compiler-optimization-select"
              value={optimization}
              onChange={(e) => setOptimization(e.target.value as OptimizationLevel)}
              className="h-8 w-full rounded border border-slate-300 bg-white px-2 text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
            >
              {OPTIMIZATION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {/* Allowlisted Build Flags */}
          <div className="mt-3 space-y-1.5">
            <span className="block text-[11px] font-medium text-slate-600 dark:text-slate-300">
              Allowlisted Compiler Flags
            </span>
            <div className="flex flex-wrap gap-1.5">
              {ALLOWED_BUILD_FLAGS.map((flag) => {
                const active = buildFlags.includes(flag);
                return (
                  <button
                    key={flag}
                    type="button"
                    onClick={() => toggleBuildFlag(flag)}
                    className={`rounded border px-2 py-0.5 font-mono text-[10px] transition-colors cursor-pointer ${
                      active
                        ? 'border-blue-500 bg-blue-600 text-white'
                        : 'border-slate-300 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-300'
                    }`}
                  >
                    {flag}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Verbose Output Toggle */}
          <label className="mt-3 flex items-center justify-between gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <span>Verbose compiler flags &amp; commands</span>
            <input
              type="checkbox"
              checked={verbose}
              onChange={(e) => setVerbose(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
          </label>

          {/* Local Runtime Companion Status */}
          <div
            className={`mt-3 rounded-md border p-2 text-[11px] ${
              localRuntimeConnected
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-300'
            }`}
          >
            <div className="flex items-center justify-between gap-2 font-semibold">
              <span>
                Local Runtime: {localRuntimeConnected ? 'Paired' : 'Not Connected'}
              </span>
              <Link
                href="/dashboard/dependencies"
                onClick={() => setOpen(false)}
                className="text-blue-700 hover:underline dark:text-cyan-400"
              >
                {localRuntimeConnected ? 'Manage' : 'Configure →'}
              </Link>
            </div>
            <p className="mt-0.5 opacity-90">
              {localRuntimeConnected
                ? 'Builds compile directly via your workstation Arduino CLI & Local Runtime.'
                : 'Pair the loopback ORI V Local Runtime companion to compile Uno, Mega, Nano, ESP32, ESP8266 & RP2040 locally.'}
            </p>
          </div>

          {/* Isolation & Toolchain Availability Readout */}
          {environment?.isolation && !localRuntimeConnected && (
            <div
              data-testid="compiler-isolation-box"
              className={`mt-2 rounded-md border p-2 text-[11px] ${
                environment.isolation.available
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                  : 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-300'
              }`}
            >
              <div className="flex items-center gap-1.5 font-semibold">
                {environment.isolation.available ? (
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>
                  Server Isolation:{' '}
                  {environment.isolation.available
                    ? environment.isolation.providerId
                    : 'Fail-Closed (Disabled)'}
                </span>
              </div>
              <p className="mt-0.5 opacity-90">{environment.isolation.reason}</p>
            </div>
          )}

          {boardAvailability && (
            <div
              data-testid="toolchain-availability-box"
              className={`mt-2 rounded-md border p-2 text-[11px] leading-relaxed ${
                boardAvailability.installed && boardAvailability.isolationReady
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                  : 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-300'
              }`}
            >
              <div className="flex items-center gap-1.5 font-semibold">
                {boardAvailability.installed && boardAvailability.isolationReady ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>
                  {boardAvailability.installed
                    ? `${boardAvailability.platformId}@${boardAvailability.installedVersion ?? boardAvailability.pinnedCoreVersion}`
                    : `${boardAvailability.platformId}@${boardAvailability.pinnedCoreVersion} Unavailable`}
                </span>
              </div>
              <p className="mt-1 opacity-90">{boardAvailability.statusMessage}</p>
              {boardAvailability.compilerVersion && (
                <p className="mt-1 font-mono text-[10px] opacity-80">
                  {boardAvailability.compilerVersion}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
