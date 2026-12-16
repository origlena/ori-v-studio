'use client';

import { create } from 'zustand';
import type { CircuitComponentNode, CircuitWire, TargetBoard } from '@/types';
import { getBoardSimulationCapability } from '@/features/simulation/engine/board-capabilities';
import { getSampleFirmwareById } from '@/features/simulation/engine/avr-hex-fixtures';
import { parseIntelHex } from '@/features/simulation/engine/hex-parser';
import type {
  FirmwareHexSourceKind,
  SerialLogEntry,
  SimulationEventEntry,
  SimulationInteractiveOverrides,
  SimulationSnapshot,
  SimulationStatus,
  WorkerOutboundMessage,
} from '@/features/simulation/types/simulation.types';

const MAX_SERIAL_LOGS = 250;
const MAX_SIM_EVENTS = 120;

let activeWorker: Worker | null = null;
let rxLineBuffer = '';
let rxFlushTimer: ReturnType<typeof setTimeout> | null = null;

function terminateWorker() {
  if (rxFlushTimer !== null) {
    clearTimeout(rxFlushTimer);
    rxFlushTimer = null;
  }
  rxLineBuffer = '';
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
  }
}

interface SimulationStoreState {
  status: SimulationStatus;
  selectedSampleId: string;
  customHex: string | null;
  customFirmwareLabel: string | null;
  firmwareSource: FirmwareHexSourceKind;
  speedMultiplier: number;
  snapshot: SimulationSnapshot | null;
  serialLogs: SerialLogEntry[];
  events: SimulationEventEntry[];
  interactiveOverrides: SimulationInteractiveOverrides;
  errorMessage: string | null;

  startSimulation: (
    board: TargetBoard,
    nodes: CircuitComponentNode[],
    wires: CircuitWire[]
  ) => void;
  pauseSimulation: () => void;
  resumeSimulation: () => void;
  stopSimulation: () => void;
  resetSimulation: () => void;
  setSpeedMultiplier: (speed: number) => void;
  selectSampleFirmware: (
    sampleId: string,
    board?: TargetBoard,
    nodes?: CircuitComponentNode[],
    wires?: CircuitWire[]
  ) => void;
  loadCompiledHex: (hexText: string, label: string) => void;
  loadUploadedHex: (hexText: string, fileName: string, board: TargetBoard) => { ok: boolean; error?: string };
  sendSerialInput: (text: string) => void;
  clearSerialLogs: () => void;
  setButtonPressed: (instanceId: string, pressed: boolean) => void;
  setPotentiometerRatio: (instanceId: string, ratio: number) => void;
  setSonarDistanceCm: (instanceId: string, distanceCm: number) => void;
  setTemperatureC: (instanceId: string, tempC: number) => void;
  syncCircuit: (nodes: CircuitComponentNode[], wires: CircuitWire[]) => void;
}

function appendSerialLine(
  logs: SerialLogEntry[],
  direction: SerialLogEntry['direction'],
  text: string,
  timestampMs = 0
): SerialLogEntry[] {
  const entry: SerialLogEntry = {
    id: `ser-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    timestampMs,
    direction,
    text,
  };
  const next = [...logs, entry];
  return next.length > MAX_SERIAL_LOGS ? next.slice(-MAX_SERIAL_LOGS) : next;
}

function appendEventItem(
  events: SimulationEventEntry[],
  event: SimulationEventEntry
): SimulationEventEntry[] {
  const next = [...events, event];
  return next.length > MAX_SIM_EVENTS ? next.slice(-MAX_SIM_EVENTS) : next;
}

export const useSimulationStore = create<SimulationStoreState>((set, get) => ({
  status: 'idle',
  selectedSampleId: 'uno-blink-d13',
  customHex: null,
  customFirmwareLabel: null,
  firmwareSource: 'sample-hex',
  speedMultiplier: 1,
  snapshot: null,
  serialLogs: [],
  events: [],
  interactiveOverrides: {
    pressedButtons: {},
    potentiometers: {},
    ultrasonicDistancesCm: {},
    temperaturesC: {},
  },
  errorMessage: null,

  startSimulation: (board, nodes, wires) => {
    const cap = getBoardSimulationCapability(board);
    if (!cap.supportsHexSimulation) {
      terminateWorker();
      set((state) => ({
        status: 'unsupported',
        snapshot: null,
        errorMessage: cap.notice,
        events: appendEventItem(state.events, {
          id: `evt-unsup-${Date.now()}`,
          cycle: 0,
          virtualTimeMs: 0,
          level: 'warning',
          source: 'cpu',
          message: cap.notice,
        }),
      }));
      return;
    }

    const { firmwareSource, customHex, customFirmwareLabel, selectedSampleId, speedMultiplier, interactiveOverrides } = get();
    const sample = getSampleFirmwareById(selectedSampleId);
    const useCustom = firmwareSource !== 'sample-hex' && Boolean(customHex);
    const hexText = useCustom ? customHex! : sample.buildHex();
    const firmwareLabel = useCustom ? (customFirmwareLabel ?? 'Custom .hex') : sample.label;

    terminateWorker();

    if (typeof Worker === 'undefined') {
      set({
        status: 'error',
        errorMessage: 'Web Workers are not available in this browser context.',
      });
      return;
    }

    set({
      status: 'loading',
      errorMessage: null,
      serialLogs: [
        {
          id: `ser-boot-${Date.now()}`,
          timestampMs: 0,
          direction: 'system',
          text: `Booting ${cap.engineName} (${cap.mcu}) with "${firmwareLabel}"...`,
        },
      ],
    });

    try {
      const worker = new Worker(
        new URL('../features/simulation/worker/avr-sim.worker.ts', import.meta.url),
        { type: 'module' }
      );
      activeWorker = worker;

      const flushRxBuffer = (virtualTimeMs: number) => {
        if (!rxLineBuffer) return;
        const text = rxLineBuffer;
        rxLineBuffer = '';
        set((state) => ({
          serialLogs: appendSerialLine(state.serialLogs, 'rx', text, virtualTimeMs),
        }));
      };

      worker.onmessage = (ev: MessageEvent<WorkerOutboundMessage>) => {
        const msg = ev.data;
        if (msg.type === 'snapshot') {
          set({
            status: msg.snapshot.status,
            snapshot: msg.snapshot,
          });
        } else if (msg.type === 'serial-rx') {
          rxLineBuffer += msg.text;
          if (rxLineBuffer.includes('\n') || rxLineBuffer.length >= 96) {
            const lines = rxLineBuffer.split(/\r?\n/);
            rxLineBuffer = lines.pop() ?? '';
            for (const line of lines) {
              if (line.length > 0) {
                set((state) => ({
                  serialLogs: appendSerialLine(state.serialLogs, 'rx', line, msg.virtualTimeMs),
                }));
              }
            }
          }
          if (rxFlushTimer !== null) clearTimeout(rxFlushTimer);
          rxFlushTimer = setTimeout(() => {
            flushRxBuffer(msg.virtualTimeMs);
          }, 80);
        } else if (msg.type === 'event') {
          set((state) => ({
            events: appendEventItem(state.events, msg.event),
          }));
        } else if (msg.type === 'error') {
          set({
            status: 'error',
            errorMessage: msg.message,
          });
        }
      };

      worker.onerror = (err) => {
        set({
          status: 'error',
          errorMessage: err.message || 'Simulation worker crashed.',
        });
      };

      worker.postMessage({
        type: 'load-and-start',
        board,
        hex: hexText,
        firmwareLabel,
        firmwareSource: useCustom ? firmwareSource : 'sample-hex',
        speedMultiplier,
        circuitNodesJson: JSON.stringify(nodes),
        circuitWiresJson: JSON.stringify(wires),
        overrides: interactiveOverrides,
      });
    } catch (err) {
      set({
        status: 'error',
        errorMessage:
          err instanceof Error ? err.message : 'Unable to start AVR Web Worker.',
      });
    }
  },

  pauseSimulation: () => {
    activeWorker?.postMessage({ type: 'pause' });
    set({ status: 'paused' });
  },

  resumeSimulation: () => {
    activeWorker?.postMessage({ type: 'resume' });
    set({ status: 'running' });
  },

  stopSimulation: () => {
    if (activeWorker) {
      activeWorker.postMessage({ type: 'stop' });
      terminateWorker();
    }
    set((state) => ({
      status: 'stopped',
      snapshot: state.snapshot ? { ...state.snapshot, status: 'stopped' } : null,
      events: appendEventItem(state.events, {
        id: `evt-stop-${Date.now()}`,
        cycle: state.snapshot?.cycles ?? 0,
        virtualTimeMs: state.snapshot?.virtualTimeMs ?? 0,
        level: 'info',
        source: 'cpu',
        message: 'Simulation stopped.',
      }),
    }));
  },

  resetSimulation: () => {
    if (!activeWorker) return;
    set({ serialLogs: [] });
    activeWorker.postMessage({ type: 'reset' });
  },

  setSpeedMultiplier: (speed) => {
    const safeSpeed = Math.max(0.25, Math.min(2, speed));
    set({ speedMultiplier: safeSpeed });
    activeWorker?.postMessage({ type: 'set-speed', speedMultiplier: safeSpeed });
  },

  selectSampleFirmware: (sampleId, board, nodes, wires) => {
    set({
      selectedSampleId: sampleId,
      firmwareSource: 'sample-hex',
      customHex: null,
      customFirmwareLabel: null,
      errorMessage: null,
    });
    const currentStatus = get().status;
    if ((currentStatus === 'running' || currentStatus === 'paused') && board && nodes && wires) {
      get().startSimulation(board, nodes, wires);
    }
  },

  loadCompiledHex: (hexText, label) => {
    set((state) => ({
      customHex: hexText,
      customFirmwareLabel: label,
      firmwareSource: 'compiled-artifact',
      errorMessage: null,
      events: appendEventItem(state.events, {
        id: `evt-hex-${Date.now()}`,
        cycle: state.snapshot?.cycles ?? 0,
        virtualTimeMs: state.snapshot?.virtualTimeMs ?? 0,
        level: 'info',
        source: 'bridge',
        message: `Loaded compiled HEX "${label}" into simulator.`,
      }),
    }));
  },

  loadUploadedHex: (hexText, fileName, board) => {
    try {
      const cap = getBoardSimulationCapability(board);
      const maxFlash = cap.board === 'arduino-mega' ? 256 * 1024 : 32 * 1024;
      const parsed = parseIntelHex(hexText, maxFlash);
      set((state) => ({
        customHex: hexText,
        customFirmwareLabel: fileName,
        firmwareSource: 'uploaded-hex',
        errorMessage: null,
        events: appendEventItem(state.events, {
          id: `evt-up-${Date.now()}`,
          cycle: 0,
          virtualTimeMs: 0,
          level: 'info',
          source: 'bridge',
          message: `Parsed "${fileName}" (${parsed.byteLength} bytes program flash).`,
        }),
      }));
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid Intel HEX file.';
      set({ errorMessage: message });
      return { ok: false, error: message };
    }
  },

  sendSerialInput: (text) => {
    const clean = text;
    if (!clean) return;
    set((state) => ({
      serialLogs: appendSerialLine(
        state.serialLogs,
        'tx',
        clean.replace(/\r?\n$/, ''),
        state.snapshot?.virtualTimeMs ?? 0
      ),
    }));
    activeWorker?.postMessage({ type: 'serial-tx', text: clean });
  },

  clearSerialLogs: () => set({ serialLogs: [] }),

  setButtonPressed: (instanceId, pressed) => {
    set((state) => {
      const nextOverrides: SimulationInteractiveOverrides = {
        ...state.interactiveOverrides,
        pressedButtons: {
          ...state.interactiveOverrides.pressedButtons,
          [instanceId]: pressed,
        },
      };
      activeWorker?.postMessage({ type: 'update-overrides', overrides: nextOverrides });
      return { interactiveOverrides: nextOverrides };
    });
  },

  setPotentiometerRatio: (instanceId, ratio) => {
    const clamped = Math.max(0, Math.min(1, ratio));
    set((state) => {
      const nextOverrides: SimulationInteractiveOverrides = {
        ...state.interactiveOverrides,
        potentiometers: {
          ...state.interactiveOverrides.potentiometers,
          [instanceId]: clamped,
        },
      };
      activeWorker?.postMessage({ type: 'update-overrides', overrides: nextOverrides });
      return { interactiveOverrides: nextOverrides };
    });
  },

  setSonarDistanceCm: (instanceId, distanceCm) => {
    const clamped = Math.max(2, Math.min(400, Math.round(distanceCm)));
    set((state) => {
      const nextOverrides: SimulationInteractiveOverrides = {
        ...state.interactiveOverrides,
        ultrasonicDistancesCm: {
          ...state.interactiveOverrides.ultrasonicDistancesCm,
          [instanceId]: clamped,
        },
      };
      activeWorker?.postMessage({ type: 'update-overrides', overrides: nextOverrides });
      return { interactiveOverrides: nextOverrides };
    });
  },

  setTemperatureC: (instanceId, tempC) => {
    const clamped = Math.max(-20, Math.min(85, Number(tempC.toFixed(1))));
    set((state) => {
      const nextOverrides: SimulationInteractiveOverrides = {
        ...state.interactiveOverrides,
        temperaturesC: {
          ...state.interactiveOverrides.temperaturesC,
          [instanceId]: clamped,
        },
      };
      activeWorker?.postMessage({ type: 'update-overrides', overrides: nextOverrides });
      return { interactiveOverrides: nextOverrides };
    });
  },

  syncCircuit: (nodes, wires) => {
    const st = get().status;
    if (!activeWorker || (st !== 'running' && st !== 'paused')) return;
    activeWorker.postMessage({
      type: 'update-circuit',
      circuitNodesJson: JSON.stringify(nodes),
      circuitWiresJson: JSON.stringify(wires),
    });
  },
}));
