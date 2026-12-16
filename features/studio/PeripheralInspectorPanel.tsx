'use client';

import { Activity, Cpu, Gauge, MemoryStick, Sliders } from 'lucide-react';
import { useRuntimeStore } from '@/stores/useRuntimeStore';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { getBoardRuntimeCapability } from '@/src/runtime/core/board-support';
import { buildRuntimeDebuggerReport } from '@/src/runtime/debugger/runtime-debugger';
import { getInteractiveInputsForComponent } from '@/src/runtime/peripherals/peripheral-models';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

const ACCURACY_BADGE: Record<string, { label: string; cls: string }> = {
  'real-firmware-execution': {
    label: 'Real CPU',
    cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  },
  'virtual-peripheral-behavior': {
    label: 'Virtual HW',
    cls: 'bg-blue-500/15 text-blue-700 dark:text-cyan-300',
  },
  'approximate-simulation': {
    label: 'Approx Model',
    cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  unsupported: {
    label: 'Unsupported',
    cls: 'bg-red-500/15 text-red-700 dark:text-red-300',
  },
};

export function PeripheralInspectorPanel() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const uiStatus = useRuntimeStore((state) => state.uiStatus);
  const statusDetail = useRuntimeStore((state) => state.statusDetail);
  const runtimeState = useRuntimeStore((state) => state.runtimeState);
  const diagnostics = useRuntimeStore((state) => state.diagnostics);
  const circuitSnapshot = useRuntimeStore((state) => state.circuitSnapshot);
  const setPeripheralInput = useRuntimeStore((state) => state.setPeripheralInput);

  if (!activeProject) return null;

  const capability = getBoardRuntimeCapability(activeProject.board);
  const debugReport = buildRuntimeDebuggerReport(runtimeState, diagnostics);
  const peripherals = Object.values(circuitSnapshot?.peripherals ?? {});
  const pins = Object.values(runtimeState?.pins ?? {});

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-white p-3 text-xs dark:bg-[#080E1A]">
      {/* Top CPU / Memory / Debugger Telemetry Bar */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-md border border-slate-200 bg-slate-50 p-2 dark:border-slate-800 dark:bg-[#0D1526]">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
            <Cpu className="h-3 w-3 text-blue-600 dark:text-cyan-400" />
            <span>Target & Status</span>
          </div>
          <p className="mt-1 truncate font-semibold text-slate-900 dark:text-slate-100">
            {uiStatus}
          </p>
          <p className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
            {capability.displayName}
          </p>
        </div>

        <div className="rounded-md border border-slate-200 bg-slate-50 p-2 dark:border-slate-800 dark:bg-[#0D1526]">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
            <Activity className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
            <span>CPU & Time</span>
          </div>
          <p className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            {diagnostics ? `${diagnostics.simulatedTimeMs.toFixed(1)} ms` : '0.0 ms'}
          </p>
          <p className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
            {diagnostics
              ? `${diagnostics.instructionsExecuted.toLocaleString()} instr · PC ${debugReport?.pcHex}`
              : 'Idle'}
          </p>
        </div>

        <div className="rounded-md border border-slate-200 bg-slate-50 p-2 dark:border-slate-800 dark:bg-[#0D1526]">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
            <MemoryStick className="h-3 w-3 text-purple-600 dark:text-purple-400" />
            <span>MCU Memory</span>
          </div>
          <p className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            Flash {diagnostics ? formatBytes(diagnostics.flashUsedBytes) : '0 B'} /{' '}
            {formatBytes(capability.flashBytes)}
          </p>
          <p className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
            SRAM {formatBytes(capability.sramBytes)} · SP {debugReport?.spHex ?? '0x0000'}
          </p>
        </div>

        <div className="rounded-md border border-slate-200 bg-slate-50 p-2 dark:border-slate-800 dark:bg-[#0D1526]">
          <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
            <Gauge className="h-3 w-3 text-amber-600 dark:text-amber-400" />
            <span>Worker Health</span>
          </div>
          <p className="mt-1 font-mono font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            {diagnostics?.workerHeapBytes
              ? `Heap ${formatBytes(diagnostics.workerHeapBytes)}`
              : 'Worker Ready'}
          </p>
          <p className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
            {diagnostics?.slicesPerSecond ? `${diagnostics.slicesPerSecond} slices/s` : 'Bounded loop'}
          </p>
        </div>
      </div>

      {statusDetail && (
        <div
          className={`mt-2.5 rounded-md border px-3 py-2 text-xs ${
            uiStatus === 'Unsupported target' || uiStatus === 'Runtime error' || uiStatus === 'Compilation failed'
              ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300'
              : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-[#0D1526] dark:text-slate-300'
          }`}
        >
          {statusDetail}
        </div>
      )}

      {circuitSnapshot && circuitSnapshot.conflicts.length > 0 && (
        <div className="mt-2.5 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">
          <p className="font-semibold">Live Electrical Conflict Detected:</p>
          {circuitSnapshot.conflicts.map((c, idx) => (
            <p key={idx} className="mt-0.5 font-mono text-[11px]">
              {c}
            </p>
          ))}
        </div>
      )}

      {/* Interactive Peripherals & Live Device States */}
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <div>
          <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            <Sliders className="h-3.5 w-3.5" />
            <span>Connected Peripherals ({peripherals.length})</span>
          </div>

          {peripherals.length === 0 ? (
            <p className="rounded-md border border-dashed border-slate-200 p-3 text-slate-500 dark:border-slate-800 dark:text-slate-400">
              No external peripherals placed on the circuit canvas yet.
            </p>
          ) : (
            <div className="space-y-2">
              {peripherals.map((per) => {
                const inputSpecs = getInteractiveInputsForComponent(per.componentId);
                const badge = ACCURACY_BADGE[per.accuracy] ?? ACCURACY_BADGE.unsupported;

                return (
                  <div
                    key={per.instanceId}
                    className="rounded-md border border-slate-200 bg-slate-50/70 p-2.5 dark:border-slate-800 dark:bg-[#0D1526]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {per.label}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}>
                          {badge.label}
                        </span>
                        <span
                          className={`font-mono text-[11px] font-semibold ${
                            per.active
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {per.summary}
                        </span>
                      </div>
                    </div>

                    {per.outputs.lcdLines && (
                      <div className="mt-2 rounded bg-emerald-950 px-2 py-1 font-mono text-[11px] text-emerald-300 border border-emerald-700/60">
                        <div>{per.outputs.lcdLines[0] || '\u00A0'}</div>
                        <div>{per.outputs.lcdLines[1] || '\u00A0'}</div>
                      </div>
                    )}

                    {inputSpecs.length > 0 && (
                      <div className="mt-2 space-y-1.5 border-t border-slate-200/70 pt-2 dark:border-slate-800">
                        {inputSpecs.map((spec) => {
                          const val = per.inputs[spec.key] ?? spec.defaultValue;
                          if (spec.kind === 'momentary') {
                            return (
                              <button
                                key={spec.key}
                                type="button"
                                onPointerDown={() => setPeripheralInput(per.instanceId, spec.key, true)}
                                onPointerUp={() => setPeripheralInput(per.instanceId, spec.key, false)}
                                onPointerLeave={() => setPeripheralInput(per.instanceId, spec.key, false)}
                                className={`inline-flex h-7 items-center rounded px-2.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                                  val
                                    ? 'bg-blue-600 text-white'
                                    : 'border border-slate-300 bg-white text-slate-800 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-200'
                                }`}
                              >
                                {spec.label}: {val ? 'PRESSED' : 'Hold'}
                              </button>
                            );
                          }
                          if (spec.kind === 'boolean') {
                            const checked = Boolean(val);
                            return (
                              <label
                                key={spec.key}
                                className="flex items-center justify-between gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer"
                              >
                                <span>{spec.label}</span>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(e) =>
                                    setPeripheralInput(per.instanceId, spec.key, e.target.checked)
                                  }
                                />
                              </label>
                            );
                          }
                          const numVal = Number(val);
                          return (
                            <label key={spec.key} className="block text-[11px] text-slate-700 dark:text-slate-300">
                              <div className="flex justify-between">
                                <span>{spec.label}</span>
                                <span className="font-mono tabular-nums">
                                  {numVal}
                                  {spec.unit ?? ''}
                                </span>
                              </div>
                              <input
                                type="range"
                                min={spec.min ?? 0}
                                max={spec.max ?? 100}
                                step={spec.step ?? 1}
                                value={numVal}
                                onChange={(e) =>
                                  setPeripheralInput(per.instanceId, spec.key, Number(e.target.value))
                                }
                                className="mt-0.5 w-full"
                              />
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Live GPIO / Pin Matrix */}
        <div>
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            <span>MCU Pin Telemetry ({pins.length})</span>
            {capability.unsupportedPeripherals.length > 0 && (
              <span className="text-[10px] font-normal normal-case text-slate-400">
                Unsupported: {capability.unsupportedPeripherals[0]}
              </span>
            )}
          </div>

          {pins.length === 0 ? (
            <p className="rounded-md border border-dashed border-slate-200 p-3 text-slate-500 dark:border-slate-800 dark:text-slate-400">
              {capability.browserExecutionSupported
                ? 'Initialize or run firmware to inspect live GPIO register states.'
                : 'Live GPIO inspection unavailable for unsupported browser targets.'}
            </p>
          ) : (
            <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4">
              {pins.slice(0, 32).map((pin) => (
                <div
                  key={pin.pinId}
                  className={`rounded border px-2 py-1 font-mono text-[10px] ${
                    pin.mode === 'pwm'
                      ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-800 dark:text-cyan-300'
                      : pin.digitalHigh
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                      : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-[#0D1526] dark:text-slate-400'
                  }`}
                >
                  <div className="flex items-center justify-between font-semibold">
                    <span>{pin.pinId}</span>
                    <span>
                      {pin.mode === 'pwm'
                        ? `${Math.round(pin.dutyCycle * 100)}%`
                        : pin.digitalHigh
                        ? 'HIGH'
                        : 'LOW'}
                    </span>
                  </div>
                  <div className="text-[9px] opacity-80">
                    {pin.mode} · {pin.voltage.toFixed(1)}V
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
