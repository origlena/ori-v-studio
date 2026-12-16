'use client';

import { create } from 'zustand';
import { TargetBoard } from '@/types';
import {
  SUPPORTED_BOARD_TOOLCHAINS,
  getSupportedBoardToolchain,
  isTerminalLifecycleState,
  lifecycleStateToLegacyStatus,
  type AllowedBuildFlag,
  type BuildJobRecord,
  type BuildStreamEvent,
  type CompilerDiagnostic,
  type CompilerEnvironmentStatus,
  type CreateBuildRequestInput,
  type OptimizationLevel,
} from '@/features/compiler/types/compiler.types';
import {
  fetchBuildJobStatus,
  fetchCompilerEnvironment,
  requestBuildCancellation,
  streamBuildEvents,
  submitBuildJob,
} from '@/features/compiler/services/compiler-client';
import {
  loadMergedProjectBuildHistory,
  persistCompletedBuildHistory,
} from '@/features/compiler/services/build-service';

export interface EditorRevealRequest {
  file: string;
  line: number;
  column: number;
  nonce: number;
}

interface CompilerState {
  environment: CompilerEnvironmentStatus | null;
  environmentLoading: boolean;
  activeBuild: BuildJobRecord | null;
  inspectedBuild: BuildJobRecord | null;
  buildHistory: BuildJobRecord[];
  historyLoading: boolean;
  processorIdByBoard: Partial<Record<TargetBoard, string>>;
  clockFrequencyByBoard: Partial<Record<TargetBoard, string>>;
  flashSizeByBoard: Partial<Record<TargetBoard, string>>;
  flashModeByBoard: Partial<Record<TargetBoard, string>>;
  optimization: OptimizationLevel;
  buildFlags: AllowedBuildFlag[];
  verbose: boolean;
  errorBanner: string | null;
  errorCode: string | null;
  editorRevealRequest: EditorRevealRequest | null;
  pollingBuildId: string | null;
  streamConnected: boolean;

  loadEnvironment: (isDemoMode?: boolean) => Promise<void>;
  setProcessorId: (board: TargetBoard, processorId: string) => void;
  setClockFrequency: (board: TargetBoard, clockFrequency: string) => void;
  setFlashSize: (board: TargetBoard, flashSize: string) => void;
  setFlashMode: (board: TargetBoard, flashMode: string) => void;
  setOptimization: (opt: OptimizationLevel) => void;
  toggleBuildFlag: (flag: AllowedBuildFlag) => void;
  setVerbose: (verbose: boolean) => void;
  loadHistory: (userId: string, projectId: string, isDemoMode: boolean) => Promise<void>;
  startBuild: (
    payload: CreateBuildRequestInput,
    options: {
      isDemoMode: boolean;
      onLogLine?: (level: 'info' | 'warning' | 'error' | 'system', message: string) => void;
      onComplete?: (build: BuildJobRecord) => void;
    }
  ) => Promise<BuildJobRecord | null>;
  cancelActiveBuild: (isDemoMode: boolean) => Promise<void>;
  recordCompletedBuild: (build: BuildJobRecord, isDemoMode: boolean) => Promise<void>;
  inspectBuildRecord: (build: BuildJobRecord | null) => void;
  clearDiagnostics: () => void;
  requestEditorJump: (diagnostic: CompilerDiagnostic) => void;
  clearErrorBanner: () => void;
}

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let activeStreamController: AbortController | null = null;

function stopActiveMonitors() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (activeStreamController) {
    activeStreamController.abort();
    activeStreamController = null;
  }
}

export const useCompilerStore = create<CompilerState>((set, get) => ({
  environment: null,
  environmentLoading: false,
  activeBuild: null,
  inspectedBuild: null,
  buildHistory: [],
  historyLoading: false,
  processorIdByBoard: {
    [TargetBoard.ARDUINO_UNO]: SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_UNO].defaultProcessorId,
    [TargetBoard.ARDUINO_NANO]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_NANO].defaultProcessorId,
    [TargetBoard.ARDUINO_MEGA]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_MEGA].defaultProcessorId,
    [TargetBoard.ESP32_DEVKIT]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ESP32_DEVKIT].defaultProcessorId,
  },
  clockFrequencyByBoard: {
    [TargetBoard.ARDUINO_UNO]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_UNO].defaultClockFrequency,
    [TargetBoard.ARDUINO_NANO]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_NANO].defaultClockFrequency,
    [TargetBoard.ARDUINO_MEGA]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_MEGA].defaultClockFrequency,
    [TargetBoard.ESP32_DEVKIT]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ESP32_DEVKIT].defaultClockFrequency,
  },
  flashSizeByBoard: {
    [TargetBoard.ARDUINO_UNO]: SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_UNO].defaultFlashSize,
    [TargetBoard.ARDUINO_NANO]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_NANO].defaultFlashSize,
    [TargetBoard.ARDUINO_MEGA]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ARDUINO_MEGA].defaultFlashSize,
    [TargetBoard.ESP32_DEVKIT]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ESP32_DEVKIT].defaultFlashSize,
  },
  flashModeByBoard: {
    [TargetBoard.ESP32_DEVKIT]:
      SUPPORTED_BOARD_TOOLCHAINS[TargetBoard.ESP32_DEVKIT].defaultFlashMode,
  },
  optimization: 'Os',
  buildFlags: [],
  verbose: false,
  errorBanner: null,
  errorCode: null,
  editorRevealRequest: null,
  pollingBuildId: null,
  streamConnected: false,

  loadEnvironment: async (isDemoMode = true) => {
    set({ environmentLoading: true });
    try {
      const environment = await fetchCompilerEnvironment(isDemoMode);
      set({ environment, environmentLoading: false });
    } catch {
      set({ environmentLoading: false });
    }
  },

  setProcessorId: (board, processorId) =>
    set((state) => ({
      processorIdByBoard: { ...state.processorIdByBoard, [board]: processorId },
    })),

  setClockFrequency: (board, clockFrequency) =>
    set((state) => ({
      clockFrequencyByBoard: { ...state.clockFrequencyByBoard, [board]: clockFrequency },
    })),

  setFlashSize: (board, flashSize) =>
    set((state) => ({
      flashSizeByBoard: { ...state.flashSizeByBoard, [board]: flashSize },
    })),

  setFlashMode: (board, flashMode) =>
    set((state) => ({
      flashModeByBoard: { ...state.flashModeByBoard, [board]: flashMode },
    })),

  setOptimization: (optimization) => set({ optimization }),

  toggleBuildFlag: (flag) =>
    set((state) => {
      const exists = state.buildFlags.includes(flag);
      return {
        buildFlags: exists
          ? state.buildFlags.filter((f) => f !== flag)
          : [...state.buildFlags, flag],
      };
    }),

  setVerbose: (verbose) => set({ verbose }),

  loadHistory: async (userId, projectId, isDemoMode) => {
    set({ historyLoading: true });
    try {
      const history = await loadMergedProjectBuildHistory(userId, projectId, isDemoMode);
      set((state) => ({
        buildHistory: history,
        historyLoading: false,
        inspectedBuild:
          state.inspectedBuild && state.inspectedBuild.projectId === projectId
            ? state.inspectedBuild
            : history[0] ?? null,
      }));
    } catch {
      set({ historyLoading: false });
    }
  },

  startBuild: async (payload, options) => {
    stopActiveMonitors();
    const boardInfo = getSupportedBoardToolchain(payload.board);
    set({
      errorBanner: null,
      errorCode: null,
      streamConnected: false,
    });

    options.onLogLine?.(
      'system',
      `Submitting firmware build for ${boardInfo?.displayName ?? payload.board} (${payload.files.length} file(s))...`
    );

    const submitted = await submitBuildJob(payload, options.isDemoMode);
    if (!submitted.ok) {
      const failedSynthetic: BuildJobRecord = {
        buildId: `rejected_${Date.now().toString(36)}`,
        projectId: payload.projectId,
        userId: options.isDemoMode ? 'demo-user' : '',
        board: payload.board,
        fqbn: boardInfo?.defaultFqbn ?? payload.board,
        processorId: payload.processorId ?? boardInfo?.defaultProcessorId ?? 'default',
        mcu: boardInfo?.mcu,
        clockFrequency: payload.clockFrequency ?? boardInfo?.defaultClockFrequency,
        flashSize: payload.flashSize ?? boardInfo?.defaultFlashSize,
        architecture: boardInfo?.architecture ?? 'unsupported',
        toolchainVersion:
          submitted.code === 'TOOLCHAIN_UNAVAILABLE'
            ? `${boardInfo?.platformId ?? payload.board} (not installed)`
            : submitted.code === 'COMPILER_ISOLATION_UNAVAILABLE'
            ? `${boardInfo?.platformId ?? payload.board} (isolation disabled)`
            : 'validation',
        status: 'failed',
        lifecycleState:
          submitted.code === 'RESOURCE_LIMIT_EXCEEDED' ? 'RESOURCE_LIMIT_EXCEEDED' : 'FAILED',
        durationMs: 0,
        errorCount: 1,
        warningCount: 0,
        diagnostics: [
          {
            id: 'diag-submit-error',
            severity: 'error',
            file: payload.mainFile || payload.files[0]?.path || 'sketch.ino',
            line: 1,
            column: 1,
            message: submitted.error,
            code: submitted.code || 'BUILD_REJECTED',
          },
        ],
        artifacts: [],
        libraries: payload.libraries ?? [],
        logs: [`[compiler] ${submitted.error}`],
        failureReason: submitted.error,
        failureCode: submitted.code,
        createdAt: new Date().toISOString(),
      };

      set({
        activeBuild: failedSynthetic,
        inspectedBuild: failedSynthetic,
        errorBanner: submitted.error,
        errorCode: submitted.code ?? 'BUILD_REJECTED',
        pollingBuildId: null,
        streamConnected: false,
      });

      options.onLogLine?.('error', submitted.error);
      options.onComplete?.(failedSynthetic);
      return failedSynthetic;
    }

    const initialBuild = submitted.build;
    set((state) => ({
      activeBuild: initialBuild,
      inspectedBuild: initialBuild,
      pollingBuildId: initialBuild.buildId,
      buildHistory: [
        initialBuild,
        ...state.buildHistory.filter((b) => b.buildId !== initialBuild.buildId),
      ].slice(0, 30),
    }));

    const finalizeBuild = async (latest: BuildJobRecord) => {
      stopActiveMonitors();
      set((state) => ({
        activeBuild: latest,
        inspectedBuild:
          state.inspectedBuild?.buildId === latest.buildId || !state.inspectedBuild
            ? latest
            : state.inspectedBuild,
        pollingBuildId: null,
        streamConnected: false,
        buildHistory: [
          latest,
          ...state.buildHistory.filter((b) => b.buildId !== latest.buildId),
        ].slice(0, 30),
      }));

      await persistCompletedBuildHistory(latest, options.isDemoMode);

      if (latest.lifecycleState === 'COMPLETED') {
        const primary = latest.artifacts.find((a) => a.isPrimary) ?? latest.artifacts[0];
        options.onLogLine?.(
          'info',
          `Build ${latest.buildId} completed in ${(latest.durationMs / 1000).toFixed(2)}s — artifact ${
            primary?.fileName ?? 'firmware'
          } (${primary?.sizeBytes ?? 0} B) verified.`
        );
      } else if (latest.lifecycleState === 'CANCELLED') {
        options.onLogLine?.('warning', `Build ${latest.buildId} cancelled.`);
      } else {
        options.onLogLine?.(
          'error',
          `Build ${latest.buildId} ${latest.lifecycleState}: ${
            latest.failureReason || `${latest.errorCount} error(s)`
          }`
        );
      }
      options.onComplete?.(latest);
    };

    const applyStreamEvent = (event: BuildStreamEvent) => {
      if (get().pollingBuildId !== initialBuild.buildId) return;

      if (event.type === 'done' && event.build) {
        void finalizeBuild(event.build);
        return;
      }

      set((state) => {
        const current = state.activeBuild;
        if (!current || current.buildId !== initialBuild.buildId) return state;

        let nextBuild = current;
        if (event.type === 'status' && event.lifecycleState) {
          nextBuild = {
            ...current,
            lifecycleState: event.lifecycleState,
            status: event.status ?? lifecycleStateToLegacyStatus(event.lifecycleState),
          };
        } else if (event.type === 'log' && event.line) {
          const nextLogs =
            current.logs.length < 1000 && current.logs[current.logs.length - 1] !== event.line
              ? [...current.logs, event.line]
              : current.logs;
          nextBuild = { ...current, logs: nextLogs };
        } else if (event.type === 'diagnostic' && event.diagnostic) {
          const exists = current.diagnostics.some((d) => d.id === event.diagnostic?.id);
          if (!exists) {
            const nextDiags = [...current.diagnostics, event.diagnostic];
            nextBuild = {
              ...current,
              diagnostics: nextDiags,
              errorCount: nextDiags.filter((d) => d.severity === 'error').length,
              warningCount: nextDiags.filter((d) => d.severity === 'warning').length,
            };
          }
        } else if (event.type === 'artifact' && event.artifacts) {
          nextBuild = {
            ...current,
            artifacts: event.artifacts,
            reportAvailable: event.artifacts.some((a) => a.fileName === 'build-report.json'),
          };
        }

        return {
          activeBuild: nextBuild,
          inspectedBuild:
            state.inspectedBuild?.buildId === nextBuild.buildId ? nextBuild : state.inspectedBuild,
        };
      });
    };

    const startFallbackPolling = () => {
      const pollOnce = async () => {
        if (get().pollingBuildId !== initialBuild.buildId) return;
        try {
          const latest = await fetchBuildJobStatus(initialBuild.buildId, options.isDemoMode);
          if (isTerminalLifecycleState(latest.lifecycleState)) {
            await finalizeBuild(latest);
            return;
          }
          set((state) => ({
            activeBuild: latest,
            inspectedBuild:
              state.inspectedBuild?.buildId === latest.buildId || !state.inspectedBuild
                ? latest
                : state.inspectedBuild,
            buildHistory: [
              latest,
              ...state.buildHistory.filter((b) => b.buildId !== latest.buildId),
            ].slice(0, 30),
          }));
          pollTimer = setTimeout(() => void pollOnce(), 600);
        } catch (err) {
          stopActiveMonitors();
          const message =
            err instanceof Error ? err.message : 'Lost connection while polling build.';
          set({ pollingBuildId: null, streamConnected: false, errorBanner: message });
          options.onLogLine?.('error', message);
        }
      };
      pollTimer = setTimeout(() => void pollOnce(), 350);
    };

    // Prefer SSE live streaming with automatic `afterSeq` reconnect, falling back to polling if SSE fails
    const controller = new AbortController();
    activeStreamController = controller;

    void (async () => {
      let lastSeq = 0;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (controller.signal.aborted || get().pollingBuildId !== initialBuild.buildId) return;
        try {
          set({ streamConnected: true });
          const res = await streamBuildEvents(initialBuild.buildId, {
            isDemoMode: options.isDemoMode,
            afterSeq: lastSeq,
            signal: controller.signal,
            onEvent: applyStreamEvent,
          });
          lastSeq = res.lastSeq;
          if (res.completedCleanly || get().pollingBuildId !== initialBuild.buildId) {
            return;
          }
        } catch {
          if (controller.signal.aborted || get().pollingBuildId !== initialBuild.buildId) return;
        }
      }
      set({ streamConnected: false });
      startFallbackPolling();
    })();

    return initialBuild;
  },

  cancelActiveBuild: async (isDemoMode) => {
    const active = get().activeBuild;
    if (!active || isTerminalLifecycleState(active.lifecycleState)) return;
    stopActiveMonitors();
    try {
      const cancelled = await requestBuildCancellation(active.buildId, isDemoMode);
      set((state) => ({
        activeBuild: cancelled,
        inspectedBuild:
          state.inspectedBuild?.buildId === cancelled.buildId ? cancelled : state.inspectedBuild,
        pollingBuildId: null,
        streamConnected: false,
        buildHistory: [
          cancelled,
          ...state.buildHistory.filter((b) => b.buildId !== cancelled.buildId),
        ].slice(0, 30),
      }));
      await persistCompletedBuildHistory(cancelled, isDemoMode);
    } catch (err) {
      set({
        errorBanner: err instanceof Error ? err.message : 'Failed to cancel build.',
        pollingBuildId: null,
        streamConnected: false,
      });
    }
  },

  recordCompletedBuild: async (build, isDemoMode) => {
    stopActiveMonitors();
    set((state) => ({
      activeBuild: build,
      inspectedBuild: build,
      pollingBuildId: null,
      streamConnected: false,
      errorBanner: build.lifecycleState === 'COMPLETED' ? null : build.failureReason ?? null,
      errorCode: build.lifecycleState === 'COMPLETED' ? null : build.failureCode ?? null,
      buildHistory: [
        build,
        ...state.buildHistory.filter((b) => b.buildId !== build.buildId),
      ].slice(0, 30),
    }));
    await persistCompletedBuildHistory(build, isDemoMode);
  },

  inspectBuildRecord: (build) => set({ inspectedBuild: build }),

  clearDiagnostics: () =>
    set((state) => ({
      inspectedBuild: state.inspectedBuild
        ? { ...state.inspectedBuild, diagnostics: [], errorCount: 0, warningCount: 0 }
        : null,
      errorBanner: null,
      errorCode: null,
    })),

  requestEditorJump: (diagnostic) =>
    set({
      editorRevealRequest: {
        file: diagnostic.file,
        line: diagnostic.line,
        column: diagnostic.column,
        nonce: Date.now(),
      },
    }),

  clearErrorBanner: () => set({ errorBanner: null, errorCode: null }),
}));
