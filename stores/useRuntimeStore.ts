'use client';

import { create } from 'zustand';
import { TargetBoard, type ProjectRecord } from '@/types';
import type { BuildJobRecord } from '@/features/compiler/types/compiler.types';
import { fetchFirmwareArtifactBytes } from '@/features/compiler/services/compiler-client';
import { getBoardRuntimeCapability } from '@/src/runtime/core/board-support';
import { detectFirmwareFormat } from '@/src/runtime/core/firmware-loader';
import { BrowserRuntimeController } from '@/src/runtime/core/runtime-controller';
import type {
  EmulatorDiagnosticsSnapshot,
  EmulatorRuntimeState,
  FirmwareFormat,
  FirmwareImage,
} from '@/src/runtime/core/types';
import type { CircuitEvaluationSnapshot } from '@/src/runtime/circuit/circuit-runtime-bridge';
import { localFirmwareCache } from '@/src/runtime/storage/local-runtime-cache';

export type HonestRuntimeUiStatus =
  | 'Idle'
  | 'Build queued'
  | 'Compiling'
  | 'Compilation failed'
  | 'Firmware ready'
  | 'Initializing emulator'
  | 'Running'
  | 'Paused'
  | 'Stopped'
  | 'Unsupported target'
  | 'Runtime error';

export interface SerialLogEntry {
  id: string;
  timestamp: string;
  direction: 'rx' | 'tx' | 'system';
  text: string;
}

export interface LoadedFirmwareMeta {
  fileName: string;
  format: FirmwareFormat;
  sizeBytes: number;
  sha256?: string;
  buildId?: string;
}

const MAX_SERIAL_LINES = 400;

interface RuntimeStoreState {
  activeProjectId: string | null;
  activeBoard: TargetBoard | null;
  uiStatus: HonestRuntimeUiStatus;
  statusDetail: string | null;
  runtimeState: EmulatorRuntimeState | null;
  diagnostics: EmulatorDiagnosticsSnapshot | null;
  circuitSnapshot: CircuitEvaluationSnapshot | null;
  loadedFirmware: LoadedFirmwareMeta | null;
  serialLogs: SerialLogEntry[];
  partialSerialLine: string;
  baudRate: number;
  isBusy: boolean;

  syncBuildStatus: (build: BuildJobRecord | null) => void;
  syncProjectCircuit: (project: ProjectRecord) => Promise<void>;
  runCompiledBuild: (
    build: BuildJobRecord,
    project: ProjectRecord,
    isDemoMode: boolean
  ) => Promise<boolean>;
  loadLocalFirmware: (
    fileName: string,
    bytes: Uint8Array,
    project: ProjectRecord,
    autoStart?: boolean
  ) => Promise<boolean>;
  start: () => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  reset: () => Promise<void>;
  stop: () => Promise<void>;
  disposeRuntime: () => Promise<void>;
  setPeripheralInput: (
    instanceId: string,
    inputKey: string,
    value: boolean | number | string
  ) => void;
  sendSerialText: (text: string) => void;
  setBaudRate: (baud: number) => void;
  clearSerial: () => void;
}

let controller: BrowserRuntimeController | null = null;
let cachedLastFirmware: FirmwareImage | null = null;

function nowTime(): string {
  return new Date().toTimeString().slice(0, 8);
}

function makeSerialEntry(direction: SerialLogEntry['direction'], text: string): SerialLogEntry {
  return {
    id: `ser-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: nowTime(),
    direction,
    text,
  };
}

function mapEmulatorStateToUiStatus(
  state: EmulatorRuntimeState | null,
  loadedFirmware: LoadedFirmwareMeta | null,
  board: TargetBoard | null
): HonestRuntimeUiStatus {
  if (board && !getBoardRuntimeCapability(board).browserExecutionSupported) {
    return 'Unsupported target';
  }
  if (!state) {
    return loadedFirmware ? 'Firmware ready' : 'Idle';
  }
  switch (state.status) {
    case 'initializing':
      return 'Initializing emulator';
    case 'ready':
      return 'Firmware ready';
    case 'running':
      return 'Running';
    case 'paused':
      return 'Paused';
    case 'stopped':
      return 'Stopped';
    case 'unsupported_target':
      return 'Unsupported target';
    case 'runtime_error':
      return 'Runtime error';
    case 'idle':
    default:
      return loadedFirmware ? 'Firmware ready' : 'Idle';
  }
}

export const useRuntimeStore = create<RuntimeStoreState>((set, get) => {
  const getOrCreateController = (): BrowserRuntimeController => {
    if (controller) return controller;
    controller = new BrowserRuntimeController({
      onSnapshot: (state, diagnostics, circuit) => {
        set((prev) => ({
          runtimeState: state,
          diagnostics,
          circuitSnapshot: circuit ?? prev.circuitSnapshot,
          uiStatus: mapEmulatorStateToUiStatus(state, prev.loadedFirmware, prev.activeBoard),
          statusDetail: state.error ?? diagnostics.unsupportedReason ?? prev.statusDetail,
        }));
      },
      onSerialTx: (text) => {
        set((prev) => {
          const combined = prev.partialSerialLine + text;
          const parts = combined.split(/\r?\n/);
          const remainder = parts.pop() ?? '';
          const appended = parts.map((line) => makeSerialEntry('rx', line));
          const nextLogs = [...prev.serialLogs, ...appended];
          return {
            serialLogs:
              nextLogs.length > MAX_SERIAL_LINES
                ? nextLogs.slice(nextLogs.length - MAX_SERIAL_LINES)
                : nextLogs,
            partialSerialLine: remainder.slice(-1024),
          };
        });
      },
      onWatchdog: (reason) => {
        set((prev) => ({
          uiStatus: 'Stopped',
          statusDetail: reason,
          serialLogs: [
            ...prev.serialLogs.slice(-(MAX_SERIAL_LINES - 1)),
            makeSerialEntry('system', `[watchdog] ${reason}`),
          ],
        }));
      },
      onError: (_code, message, fatal) => {
        set((prev) => ({
          uiStatus: fatal ? 'Runtime error' : prev.uiStatus,
          statusDetail: message,
          serialLogs: [
            ...prev.serialLogs.slice(-(MAX_SERIAL_LINES - 1)),
            makeSerialEntry('system', `[runtime error] ${message}`),
          ],
        }));
      },
      onWorkerCrash: (reason) => {
        set((prev) => ({
          uiStatus: 'Runtime error',
          statusDetail: `Worker crashed: ${reason}. Reset or re-run to recover.`,
          isBusy: false,
          serialLogs: [
            ...prev.serialLogs.slice(-(MAX_SERIAL_LINES - 1)),
            makeSerialEntry('system', `[worker crash] ${reason}`),
          ],
        }));
      },
    });
    return controller;
  };

  return {
    activeProjectId: null,
    activeBoard: null,
    uiStatus: 'Idle',
    statusDetail: null,
    runtimeState: null,
    diagnostics: null,
    circuitSnapshot: null,
    loadedFirmware: null,
    serialLogs: [],
    partialSerialLine: '',
    baudRate: 115200,
    isBusy: false,

    syncBuildStatus: (build) => {
      const { uiStatus, activeBoard } = get();
      if (uiStatus === 'Running' || uiStatus === 'Paused' || uiStatus === 'Initializing emulator') {
        return;
      }
      if (!build) return;
      if (build.lifecycleState === 'QUEUED') {
        set({ uiStatus: 'Build queued', statusDetail: `Build ${build.buildId} queued` });
      } else if (
        build.lifecycleState === 'PREPARING' ||
        build.lifecycleState === 'INSTALLING_DEPENDENCIES' ||
        build.lifecycleState === 'COMPILING' ||
        build.lifecycleState === 'LINKING' ||
        build.lifecycleState === 'PACKAGING'
      ) {
        set({ uiStatus: 'Compiling', statusDetail: `Stage: ${build.lifecycleState}` });
      } else if (
        build.lifecycleState === 'FAILED' ||
        build.lifecycleState === 'TIMED_OUT' ||
        build.lifecycleState === 'RESOURCE_LIMIT_EXCEEDED'
      ) {
        set({
          uiStatus: 'Compilation failed',
          statusDetail: build.failureReason || 'Compilation failed.',
        });
      } else if (build.lifecycleState === 'COMPLETED') {
        const cap = activeBoard ? getBoardRuntimeCapability(activeBoard) : null;
        if (cap && !cap.browserExecutionSupported) {
          set({
            uiStatus: 'Unsupported target',
            statusDetail: cap.notes,
          });
        } else {
          set({
            uiStatus: 'Firmware ready',
            statusDetail: `Compiled build ${build.buildId} ready for browser execution.`,
          });
        }
      }
    },

    syncProjectCircuit: async (project) => {
      const prevProjectId = get().activeProjectId;
      const prevBoard = get().activeBoard;
      const switched = prevProjectId !== project.id || prevBoard !== project.board;

      if (switched) {
        if (controller) {
          controller.terminateImmediately();
          controller = null;
        }
        cachedLastFirmware = null;
        const cap = getBoardRuntimeCapability(project.board);
        set({
          activeProjectId: project.id,
          activeBoard: project.board,
          runtimeState: null,
          diagnostics: null,
          circuitSnapshot: null,
          loadedFirmware: null,
          serialLogs: [],
          partialSerialLine: '',
          uiStatus: cap.browserExecutionSupported ? 'Idle' : 'Unsupported target',
          statusDetail: cap.browserExecutionSupported ? null : cap.notes,
        });

        if (typeof Worker !== 'undefined' && cap.browserExecutionSupported) {
          try {
            const ctrl = getOrCreateController();
            await ctrl.initializeBoard({ board: project.board });
            await ctrl.setCircuit(project.board, project.circuitNodes, project.wires);
          } catch (err) {
            set({
              uiStatus: 'Runtime error',
              statusDetail: err instanceof Error ? err.message : 'Failed to initialize runtime worker.',
            });
          }
        }
        return;
      }

      if (controller && typeof Worker !== 'undefined') {
        try {
          await controller.setCircuit(project.board, project.circuitNodes, project.wires);
        } catch {
          // Non-fatal if worker was terminated
        }
      }
    },

    runCompiledBuild: async (build, project, isDemoMode) => {
      const cap = getBoardRuntimeCapability(project.board);
      if (!cap.browserExecutionSupported) {
        set({
          uiStatus: 'Unsupported target',
          statusDetail: cap.notes,
        });
        return false;
      }

      const executableArtifact =
        build.artifacts.find((a) => cap.supportedFormats.includes(detectFirmwareFormat(a.fileName, new Uint8Array()))) ??
        build.artifacts.find((a) => a.isPrimary);

      if (!executableArtifact) {
        set({
          uiStatus: 'Runtime error',
          statusDetail: `No browser-runnable firmware artifact (${cap.supportedFormats.join(', ')}) found in build ${build.buildId}.`,
        });
        return false;
      }

      set({
        isBusy: true,
        uiStatus: 'Initializing emulator',
        statusDetail: `Fetching verified ${executableArtifact.fileName}...`,
      });

      try {
        let firmware = localFirmwareCache.get(
          build.buildId,
          executableArtifact.fileName,
          executableArtifact.sha256
        );
        if (!firmware) {
          const fetched = await fetchFirmwareArtifactBytes(
            build.buildId,
            executableArtifact.fileName,
            isDemoMode,
            executableArtifact.sha256
          );
          firmware = {
            format: detectFirmwareFormat(executableArtifact.fileName, fetched.bytes),
            board: project.board,
            processorId: build.processorId,
            fileName: executableArtifact.fileName,
            data: fetched.bytes,
            sha256: fetched.sha256 ?? executableArtifact.sha256,
            buildId: build.buildId,
          };
          localFirmwareCache.set(build.buildId, firmware);
        }

        cachedLastFirmware = firmware;
        const ctrl = getOrCreateController();
        await ctrl.initializeBoard({
          board: project.board,
          processorId: build.processorId,
        });
        await ctrl.setCircuit(project.board, project.circuitNodes, project.wires);
        const loadRes = await ctrl.loadFirmware(firmware);
        if (!loadRes.ok) {
          set({
            isBusy: false,
            uiStatus: 'Runtime error',
            statusDetail: loadRes.error || 'Failed to load firmware image.',
          });
          return false;
        }

        set({
          loadedFirmware: {
            fileName: firmware.fileName,
            format: firmware.format,
            sizeBytes: firmware.data.byteLength,
            sha256: firmware.sha256,
            buildId: firmware.buildId,
          },
          serialLogs: [
            makeSerialEntry(
              'system',
              `Loaded ${firmware.fileName} (${loadRes.programBytesLoaded} bytes) onto ${cap.displayName}.`
            ),
          ],
          partialSerialLine: '',
        });

        const startAck = await ctrl.start();
        set({
          isBusy: false,
          uiStatus: startAck.ok ? 'Running' : 'Runtime error',
          statusDetail: startAck.ok ? null : startAck.error || 'Failed to start emulator.',
        });
        return startAck.ok;
      } catch (err) {
        set({
          isBusy: false,
          uiStatus: 'Runtime error',
          statusDetail: err instanceof Error ? err.message : 'Failed to start compiled firmware.',
        });
        return false;
      }
    },

    loadLocalFirmware: async (fileName, bytes, project, autoStart = true) => {
      const cap = getBoardRuntimeCapability(project.board);
      if (!cap.browserExecutionSupported) {
        set({ uiStatus: 'Unsupported target', statusDetail: cap.notes });
        return false;
      }

      const format = detectFirmwareFormat(fileName, bytes);
      if (!cap.supportedFormats.includes(format)) {
        set({
          uiStatus: 'Runtime error',
          statusDetail: `Board ${cap.displayName} expects ${cap.supportedFormats.join(' / ')}, not .${format}.`,
        });
        return false;
      }

      set({
        isBusy: true,
        uiStatus: 'Initializing emulator',
        statusDetail: `Loading ${fileName}...`,
      });

      try {
        const firmware: FirmwareImage = {
          format,
          board: project.board,
          fileName,
          data: bytes,
        };
        cachedLastFirmware = firmware;
        const ctrl = getOrCreateController();
        await ctrl.initializeBoard({ board: project.board });
        await ctrl.setCircuit(project.board, project.circuitNodes, project.wires);
        const loadRes = await ctrl.loadFirmware(firmware);
        if (!loadRes.ok) {
          set({
            isBusy: false,
            uiStatus: 'Runtime error',
            statusDetail: loadRes.error || 'Invalid firmware binary.',
          });
          return false;
        }

        set({
          loadedFirmware: {
            fileName,
            format,
            sizeBytes: bytes.byteLength,
          },
          serialLogs: [
            makeSerialEntry(
              'system',
              `Loaded local firmware ${fileName} (${loadRes.programBytesLoaded} bytes) onto ${cap.displayName}.`
            ),
          ],
          partialSerialLine: '',
        });

        if (autoStart) {
          const ack = await ctrl.start();
          set({
            isBusy: false,
            uiStatus: ack.ok ? 'Running' : 'Runtime error',
            statusDetail: ack.ok ? null : ack.error || 'Failed to start.',
          });
          return ack.ok;
        }

        set({ isBusy: false, uiStatus: 'Firmware ready', statusDetail: null });
        return true;
      } catch (err) {
        set({
          isBusy: false,
          uiStatus: 'Runtime error',
          statusDetail: err instanceof Error ? err.message : 'Failed to load local firmware.',
        });
        return false;
      }
    },

    start: async () => {
      const { activeBoard } = get();
      if (activeBoard && !getBoardRuntimeCapability(activeBoard).browserExecutionSupported) {
        set({
          uiStatus: 'Unsupported target',
          statusDetail: getBoardRuntimeCapability(activeBoard).notes,
        });
        return;
      }
      if (!controller && cachedLastFirmware && activeBoard) {
        const ctrl = getOrCreateController();
        await ctrl.initializeBoard({ board: activeBoard, processorId: cachedLastFirmware.processorId });
        await ctrl.loadFirmware(cachedLastFirmware);
      }
      if (!controller) return;
      const ack = await controller.start();
      set({
        uiStatus: ack.ok ? 'Running' : 'Runtime error',
        statusDetail: ack.ok ? null : ack.error || 'No firmware loaded.',
      });
    },

    pause: async () => {
      if (!controller) return;
      await controller.pause();
      set({ uiStatus: 'Paused' });
    },

    resume: async () => {
      if (!controller) return;
      const ack = await controller.resume();
      set({ uiStatus: ack.ok ? 'Running' : 'Paused' });
    },

    reset: async () => {
      if (!controller) return;
      await controller.reset();
      set((prev) => ({
        partialSerialLine: '',
        serialLogs: [
          ...prev.serialLogs.slice(-(MAX_SERIAL_LINES - 1)),
          makeSerialEntry('system', 'MCU hardware reset executed.'),
        ],
      }));
    },

    stop: async () => {
      if (!controller) return;
      await controller.stop();
      set({ uiStatus: 'Stopped' });
    },

    disposeRuntime: async () => {
      if (controller) {
        await controller.dispose();
        controller = null;
      }
      cachedLastFirmware = null;
      set({
        runtimeState: null,
        diagnostics: null,
        circuitSnapshot: null,
        loadedFirmware: null,
        uiStatus: 'Idle',
        statusDetail: null,
      });
    },

    setPeripheralInput: (instanceId, inputKey, value) => {
      controller?.setInput(instanceId, inputKey, value);
    },

    sendSerialText: (text) => {
      if (!controller || !text) return;
      controller.sendSerialText(text);
      set((prev) => ({
        serialLogs: [
          ...prev.serialLogs.slice(-(MAX_SERIAL_LINES - 1)),
          makeSerialEntry('tx', text.replace(/[\r\n]+$/, '')),
        ],
      }));
    },

    setBaudRate: (baudRate) => set({ baudRate }),

    clearSerial: () => set({ serialLogs: [], partialSerialLine: '' }),
  };
});
