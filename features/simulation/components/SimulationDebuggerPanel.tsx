'use client';

import React, { useMemo, useRef, useState } from 'react';
import {
  Activity,
  Cpu,
  Play,
  Radio,
  Send,
  TerminalSquare,
  Trash2,
} from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useSimulationStore } from '@/stores/useSimulationStore';
import { getBoardSimulationCapability } from '@/features/simulation/engine/board-capabilities';
import { AVR_SAMPLE_FIRMWARES } from '@/features/simulation/engine/avr-hex-fixtures';

type SimSubTab = 'serial' | 'gpio' | 'peripherals' | 'events';

export function SimulationDebuggerPanel() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);

  const status = useSimulationStore((state) => state.status);
  const snapshot = useSimulationStore((state) => state.snapshot);
  const serialLogs = useSimulationStore((state) => state.serialLogs);
  const events = useSimulationStore((state) => state.events);
  const selectedSampleId = useSimulationStore((state) => state.selectedSampleId);
  const errorMessage = useSimulationStore((state) => state.errorMessage);

  const startSimulation = useSimulationStore((state) => state.startSimulation);
  const selectSampleFirmware = useSimulationStore((state) => state.selectSampleFirmware);
  const sendSerialInput = useSimulationStore((state) => state.sendSerialInput);
  const clearSerialLogs = useSimulationStore((state) => state.clearSerialLogs);

  const [subTab, setSubTab] = useState<SimSubTab>('serial');
  const [txText, setTxText] = useState('');
  const [appendNewline, setAppendNewline] = useState(true);
  const serialEndRef = useRef<HTMLDivElement | null>(null);

  const sortedPins = useMemo(() => {
    if (!snapshot) return [];
    const order = (id: string) => {
      if (id.startsWith('D')) return Number.parseInt(id.slice(1), 10);
      if (id.startsWith('A')) return 100 + Number.parseInt(id.slice(1), 10);
      return 200;
    };
    return Object.values(snapshot.pins).sort((a, b) => order(a.pinId) - order(b.pinId));
  }, [snapshot]);

  if (!activeProject) return null;

  const cap = getBoardSimulationCapability(activeProject.board);

  if (!cap.supportsHexSimulation) {
    return (
      <div
        data-testid="sim-panel-unsupported"
        className="flex h-full flex-col justify-center gap-2 p-5 text-xs text-slate-600 dark:text-slate-300"
      >
        <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
          <Cpu className="h-4 w-4 text-amber-500" />
          <span>{cap.engineName} ({cap.mcu}) — Compilation &amp; DRC Target</span>
        </div>
        <p className="max-w-2xl leading-relaxed">{cap.notice}</p>
      </div>
    );
  }

  const handleSendSerial = (e: React.FormEvent) => {
    e.preventDefault();
    if (!txText.trim() && !appendNewline) return;
    sendSerialInput(appendNewline ? `${txText}\r\n` : txText);
    setTxText('');
    setTimeout(() => serialEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 30);
  };

  return (
    <div data-testid="simulation-debugger-panel" className="flex h-full flex-col">
      {/* Sub-header Navigation & Live Metrics */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/70 px-3 py-1.5 dark:border-slate-800 dark:bg-[#0B1221]">
        <div role="tablist" aria-label="Simulation inspector sections" className="flex items-center gap-1">
          {[
            { id: 'serial' as const, label: 'Serial Monitor', icon: TerminalSquare },
            { id: 'gpio' as const, label: 'GPIO & PWM Pins', icon: Activity },
            { id: 'peripherals' as const, label: 'ADC & I2C Bus', icon: Radio },
            { id: 'events' as const, label: 'CPU Events', icon: Cpu },
          ].map((item) => {
            const Icon = item.icon;
            const active = subTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`sim-subtab-${item.id}`}
                onClick={() => setSubTab(item.id)}
                className={`inline-flex h-7 items-center gap-1.5 rounded px-2.5 text-[11px] font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="h-3 w-3" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
          {snapshot ? (
            <>
              <span data-testid="sim-status-label" className="font-semibold uppercase text-emerald-600 dark:text-emerald-400">
                {status}
              </span>
              <span>{snapshot.virtualTimeMs.toFixed(2)} ms</span>
              <span>{snapshot.cycles.toLocaleString()} cycles</span>
              <span className="hidden md:inline">{snapshot.firmwareLabel}</span>
            </>
          ) : (
            <button
              type="button"
              onClick={() =>
                startSimulation(
                  activeProject.board,
                  activeProject.circuitNodes,
                  activeProject.wires
                )
              }
              className="inline-flex h-7 items-center gap-1.5 rounded bg-emerald-600 px-2.5 font-sans text-[11px] font-semibold text-white hover:bg-emerald-500 cursor-pointer"
            >
              <Play className="h-3 w-3" />
              <span>Run AVR Simulator</span>
            </button>
          )}
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="border-b border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
        >
          {errorMessage}
        </div>
      )}

      {/* Sub-panel Content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {subTab === 'serial' && (
          <div className="flex h-full flex-col">
            <div
              data-testid="serial-monitor-stream"
              className="min-h-0 flex-1 overflow-y-auto bg-[#060B15] p-3 font-mono text-xs leading-relaxed text-slate-200"
            >
              {serialLogs.length === 0 ? (
                <div className="space-y-2 text-slate-400">
                  <p>
                    USART0 Serial Monitor ready @ {snapshot?.peripherals.uartBaudEstimate ?? 115200} baud.
                  </p>
                  <div className="flex flex-wrap items-center gap-2 pt-1 font-sans">
                    <span className="text-[11px] text-slate-400">Quick AVR sample:</span>
                    <select
                      aria-label="Quick sample firmware"
                      value={selectedSampleId}
                      onChange={(e) =>
                        selectSampleFirmware(
                          e.target.value,
                          activeProject.board,
                          activeProject.circuitNodes,
                          activeProject.wires
                        )
                      }
                      className="h-7 rounded border border-slate-700 bg-[#0D1526] px-2 text-[11px] text-slate-200"
                    >
                      {AVR_SAMPLE_FIRMWARES.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : (
                serialLogs.map((entry) => (
                  <div key={entry.id} className="flex items-start gap-2 py-0.5">
                    <span className="shrink-0 text-[10px] text-slate-500 tabular-nums">
                      [{entry.timestampMs.toFixed(1)}ms]
                    </span>
                    <span
                      className={`shrink-0 text-[10px] font-bold uppercase ${
                        entry.direction === 'rx'
                          ? 'text-cyan-400'
                          : entry.direction === 'tx'
                          ? 'text-emerald-400'
                          : 'text-amber-400'
                      }`}
                    >
                      {entry.direction}
                    </span>
                    <span className="break-all whitespace-pre-wrap">{entry.text}</span>
                  </div>
                ))
              )}
              <div ref={serialEndRef} />
            </div>

            <form
              onSubmit={handleSendSerial}
              className="flex items-center gap-2 border-t border-slate-200 bg-white px-3 py-1.5 dark:border-slate-800 dark:bg-[#0B1221]"
            >
              <input
                type="text"
                value={txText}
                onChange={(e) => setTxText(e.target.value)}
                placeholder={
                  status === 'running'
                    ? 'Send bytes to USART0 RX (e.g. ping)...'
                    : 'Start simulation to transmit UART serial bytes...'
                }
                aria-label="USART0 serial input"
                disabled={status !== 'running'}
                className="h-7 min-w-0 flex-1 rounded border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-cyan-500 disabled:opacity-50 dark:border-slate-700 dark:bg-[#080E1A] dark:text-slate-100"
              />
              <label className="hidden sm:flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={appendNewline}
                  onChange={(e) => setAppendNewline(e.target.checked)}
                />
                <span>CR+LF</span>
              </label>
              <button
                type="submit"
                disabled={status !== 'running'}
                aria-label="Send serial bytes"
                className="inline-flex h-7 items-center gap-1 rounded bg-blue-600 px-2.5 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:opacity-40 cursor-pointer"
              >
                <Send className="h-3 w-3" />
                <span>Send</span>
              </button>
              <button
                type="button"
                onClick={clearSerialLogs}
                aria-label="Clear serial monitor"
                className="inline-flex h-7 w-7 items-center justify-center rounded border border-slate-200 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </form>
          </div>
        )}

        {subTab === 'gpio' && (
          <div data-testid="gpio-telemetry-grid" className="p-3">
            {!snapshot ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Start AVR simulation to inspect real-time ATmega register states, GPIO voltages, and Timer PWM duty cycles.
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-5 xl:grid-cols-7">
                {sortedPins.map((pin) => (
                  <div
                    key={pin.pinId}
                    data-testid={`gpio-cell-${pin.pinId}`}
                    className={`rounded-md border px-2.5 py-2 text-xs ${
                      pin.high
                        ? 'border-emerald-400/60 bg-emerald-50/70 dark:border-emerald-500/40 dark:bg-emerald-950/30'
                        : 'border-slate-200 bg-slate-50/70 dark:border-slate-800 dark:bg-[#0D1526]'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-bold text-slate-900 dark:text-white">
                        {pin.pinId}
                      </span>
                      <span
                        className={`font-mono text-[10px] font-semibold ${
                          pin.high
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {pin.mode === 'PWM'
                          ? `${Math.round(pin.dutyCycle * 100)}%`
                          : pin.high
                          ? 'HIGH'
                          : 'LOW'}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400">
                      <span>{pin.mode}</span>
                      <span className="font-mono tabular-nums">{pin.voltage.toFixed(2)}V</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {subTab === 'peripherals' && (
          <div className="grid grid-cols-1 gap-3 p-3 md:grid-cols-3">
            {!snapshot ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Start AVR simulation to monitor live ADC 10-bit conversions, PWM hardware timers, and I2C TWI peripheral traffic.
              </p>
            ) : (
              <>
                <div className="rounded-md border border-slate-200 p-3 dark:border-slate-800 dark:bg-[#0D1526]">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    ADC Channels (10-bit)
                  </h4>
                  <div className="mt-2 space-y-1.5 font-mono text-xs tabular-nums">
                    {snapshot.peripherals.adcChannels.map((ch) => (
                      <div key={ch.pinId} className="flex items-center justify-between">
                        <span>{ch.pinId} (ADC{ch.channel})</span>
                        <span className="text-cyan-600 dark:text-cyan-400">
                          {ch.voltage.toFixed(2)}V · {ch.raw10Bit}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-md border border-slate-200 p-3 dark:border-slate-800 dark:bg-[#0D1526]">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    I2C / TWI Slave Bus
                  </h4>
                  <div className="mt-2 space-y-2 text-xs">
                    {snapshot.peripherals.i2cDevices.map((dev) => (
                      <div key={dev.addressHex} className="flex items-center justify-between">
                        <div>
                          <span className="font-mono font-semibold text-slate-900 dark:text-white">
                            {dev.addressHex}
                          </span>{' '}
                          <span className="text-slate-500 dark:text-slate-400">{dev.label}</span>
                        </div>
                        <span className="font-mono text-[11px] tabular-nums text-emerald-600 dark:text-emerald-400">
                          {dev.bytesWritten} B
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-md border border-slate-200 p-3 dark:border-slate-800 dark:bg-[#0D1526]">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    PWM, Servo &amp; Sonar
                  </h4>
                  <div className="mt-2 space-y-1.5 font-mono text-xs tabular-nums">
                    {snapshot.peripherals.pwmChannels.length === 0 &&
                    snapshot.peripherals.servoTargets.length === 0 &&
                    snapshot.peripherals.sonarTargets.length === 0 ? (
                      <p className="font-sans text-slate-500 dark:text-slate-400">
                        No active PWM timers or actuators driven yet.
                      </p>
                    ) : (
                      <>
                        {snapshot.peripherals.pwmChannels.map((p) => (
                          <div key={p.pinId} className="flex justify-between">
                            <span>PWM {p.pinId}</span>
                            <span>{Math.round(p.dutyCycle * 100)}% @ {p.frequencyHz}Hz</span>
                          </div>
                        ))}
                        {snapshot.peripherals.servoTargets.map((s) => (
                          <div key={s.instanceId} className="flex justify-between">
                            <span>{s.label}</span>
                            <span>{s.angleDeg}°</span>
                          </div>
                        ))}
                        {snapshot.peripherals.sonarTargets.map((s) => (
                          <div key={s.instanceId} className="flex justify-between">
                            <span>{s.label}</span>
                            <span>{s.distanceCm} cm</span>
                          </div>
                        ))}
                      </>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {subTab === 'events' && (
          <div className="space-y-1 p-3 font-mono text-xs">
            {events.length === 0 ? (
              <p className="font-sans text-slate-500 dark:text-slate-400">
                No runtime CPU or peripheral events recorded yet.
              </p>
            ) : (
              events
                .slice()
                .reverse()
                .map((evt) => (
                  <div
                    key={evt.id}
                    className="flex items-start gap-2 border-b border-slate-100 py-1 dark:border-slate-800/70"
                  >
                    <span className="shrink-0 text-[10px] text-slate-400 tabular-nums">
                      [{evt.virtualTimeMs.toFixed(1)}ms]
                    </span>
                    <span className="shrink-0 text-[10px] font-semibold uppercase text-cyan-600 dark:text-cyan-400">
                      {evt.source}
                    </span>
                    <span className="text-slate-700 dark:text-slate-200">{evt.message}</span>
                  </div>
                ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
