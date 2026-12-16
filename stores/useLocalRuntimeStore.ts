'use client';

import { create } from 'zustand';
import {
  DEFAULT_LOCAL_RUNTIME_PORT,
  type LocalCompileRequest,
  type LocalCompileResponse,
  type LocalRuntimeConnectionState,
  type LocalRuntimeHealth,
  type LocalToolchainDetectionResult,
} from '@/features/local-runtime/types';
import {
  disconnectLocalRuntime,
  exchangePairingCode,
  executeLocalCompile,
  fetchLocalToolchains,
  isMobileOrTouchUnsupportedDevice,
  probeLocalRuntimeHealth,
  requestLocalPairingChallenge,
  resolveLocalCompileFqbn,
} from '@/features/local-runtime/local-runtime-client';
import type { BuildJobRecord, CreateBuildRequestInput } from '@/features/compiler/types/compiler.types';

const TOKEN_STORAGE_KEY = 'ori_v_local_runtime_token';
const PORT_STORAGE_KEY = 'ori_v_local_runtime_port';

function readInitialPort(): number {
  if (typeof window === 'undefined') return DEFAULT_LOCAL_RUNTIME_PORT;
  const raw = window.localStorage.getItem(PORT_STORAGE_KEY);
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535
    ? parsed
    : DEFAULT_LOCAL_RUNTIME_PORT;
}

function readStoredToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function persistSessionToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (token) {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restriction
  }
}

interface LocalRuntimeState {
  port: number;
  connectionState: LocalRuntimeConnectionState;
  token: string | null;
  health: LocalRuntimeHealth | null;
  detection: LocalToolchainDetectionResult | null;
  errorMessage: string | null;
  lastArtifactHexByProject: Record<string, string>;

  initFromDevice: () => void;
  setPort: (port: number) => void;
  probeHealth: () => Promise<boolean>;
  requestChallenge: () => Promise<void>;
  pairWithCode: (code: string) => Promise<boolean>;
  detectToolchains: () => Promise<LocalToolchainDetectionResult | null>;
  disconnect: () => Promise<void>;
  compileProjectLocally: (
    payload: CreateBuildRequestInput
  ) => Promise<{ build: BuildJobRecord; primaryHexText?: string }>;
}

export const useLocalRuntimeStore = create<LocalRuntimeState>((set, get) => ({
  port: DEFAULT_LOCAL_RUNTIME_PORT,
  connectionState: 'disconnected',
  token: null,
  health: null,
  detection: null,
  errorMessage: null,
  lastArtifactHexByProject: {},

  initFromDevice: () => {
    if (isMobileOrTouchUnsupportedDevice()) {
      set({ connectionState: 'mobile-unsupported', token: null, health: null, detection: null });
      return;
    }
    const port = readInitialPort();
    const existingToken = readStoredToken();
    set({ port, token: existingToken });
    if (existingToken) {
      void get().probeHealth();
    }
  },

  setPort: (port) => {
    const safePort =
      Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_LOCAL_RUNTIME_PORT;
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(PORT_STORAGE_KEY, String(safePort));
      } catch {
        // Ignore storage error
      }
    }
    set({ port: safePort });
  },

  probeHealth: async () => {
    if (isMobileOrTouchUnsupportedDevice()) {
      set({ connectionState: 'mobile-unsupported' });
      return false;
    }
    const { port, token } = get();
    try {
      const health = await probeLocalRuntimeHealth(port, token);
      if (health.paired && token) {
        set({ health, connectionState: 'connected', errorMessage: null });
        if (!get().detection) {
          void get().detectToolchains();
        }
      } else {
        persistSessionToken(null);
        set({ health, token: null, connectionState: 'disconnected', errorMessage: null });
      }
      return true;
    } catch {
      set({ health: null, connectionState: 'disconnected' });
      return false;
    }
  },

  requestChallenge: async () => {
    if (isMobileOrTouchUnsupportedDevice()) {
      set({ connectionState: 'mobile-unsupported' });
      return;
    }
    set({ errorMessage: null });
    try {
      await requestLocalPairingChallenge(get().port);
    } catch (err) {
      set({
        errorMessage:
          err instanceof Error
            ? err.message
            : 'Could not reach ORI V Local Runtime on 127.0.0.1.',
      });
    }
  },

  pairWithCode: async (code) => {
    if (isMobileOrTouchUnsupportedDevice()) {
      set({ connectionState: 'mobile-unsupported' });
      return false;
    }
    const port = get().port;
    set({ connectionState: 'pairing', errorMessage: null });
    try {
      const { token } = await exchangePairingCode(port, code);
      persistSessionToken(token);
      set({ token, connectionState: 'detecting' });
      const [health, detection] = await Promise.all([
        probeLocalRuntimeHealth(port, token),
        fetchLocalToolchains(port, token),
      ]);
      set({
        health,
        detection,
        connectionState: 'connected',
        errorMessage: null,
      });
      return true;
    } catch (err) {
      persistSessionToken(null);
      set({
        token: null,
        connectionState: 'error',
        errorMessage:
          err instanceof Error
            ? err.message
            : 'Failed to pair with ORI V Local Runtime.',
      });
      return false;
    }
  },

  detectToolchains: async () => {
    const { port, token } = get();
    if (!token || isMobileOrTouchUnsupportedDevice()) return null;
    set({ connectionState: 'detecting', errorMessage: null });
    try {
      const detection = await fetchLocalToolchains(port, token);
      set({ detection, connectionState: 'connected', errorMessage: null });
      return detection;
    } catch (err) {
      set({
        connectionState: 'error',
        errorMessage:
          err instanceof Error ? err.message : 'Local toolchain detection failed.',
      });
      return null;
    }
  },

  disconnect: async () => {
    const { port, token } = get();
    if (token) {
      await disconnectLocalRuntime(port, token);
    }
    persistSessionToken(null);
    set({
      token: null,
      detection: null,
      connectionState: isMobileOrTouchUnsupportedDevice() ? 'mobile-unsupported' : 'disconnected',
      errorMessage: null,
    });
  },

  compileProjectLocally: async (payload) => {
    const { port, token } = get();
    if (!token) {
      throw new Error('ORI V Local Runtime is not paired.');
    }

    const resolved = resolveLocalCompileFqbn(payload.board, payload.processorId, {
      clockFrequency: payload.clockFrequency,
      flashSize: payload.flashSize,
      flashMode: payload.flashMode,
    });

    const requestBody: LocalCompileRequest = {
      projectId: payload.projectId,
      board: payload.board,
      fqbn: resolved.fqbn,
      mainFile: payload.mainFile || payload.files[0]?.path || 'sketch.ino',
      files: payload.files,
      libraries: payload.libraries,
      optimization: payload.optimization,
      buildFlags: payload.buildFlags,
      verbose: payload.verbose,
    };

    const response: LocalCompileResponse = await executeLocalCompile(port, token, requestBody);
    const nowIso = new Date().toISOString();
    const buildId = `local_${Date.now().toString(36)}`;
    const primaryHexText =
      response.primaryHexText ??
      response.artifacts.find((a) => a.extension === '.hex' && a.hexText)?.hexText;

    if (primaryHexText) {
      set((state) => ({
        lastArtifactHexByProject: {
          ...state.lastArtifactHexByProject,
          [payload.projectId]: primaryHexText,
        },
      }));
    }

    const mappedBuild: BuildJobRecord = {
      buildId,
      projectId: payload.projectId,
      userId: 'local-workstation',
      board: payload.board,
      fqbn: response.fqbn,
      processorId: payload.processorId || 'default',
      mcu: resolved.mcu,
      clockFrequency: payload.clockFrequency,
      flashSize: payload.flashSize,
      flashMode: payload.flashMode,
      architecture: resolved.architecture,
      toolchainVersion: response.toolchainVersion,
      status: response.ok ? 'succeeded' : 'failed',
      lifecycleState: response.ok ? 'COMPLETED' : 'FAILED',
      durationMs: response.durationMs,
      errorCount: response.errorCount,
      warningCount: response.warningCount,
      diagnostics: response.diagnostics,
      artifacts: response.artifacts.map((a) => ({
        fileName: a.fileName,
        extension: a.extension,
        sizeBytes: a.sizeBytes,
        sha256: a.sha256,
        contentType: a.extension === '.hex' ? 'text/plain' : 'application/octet-stream',
        isPrimary: a.isPrimary,
        validated: a.validated,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      })),
      memoryUsage: response.memoryUsage,
      libraries: payload.libraries ?? [],
      logs: response.logs,
      failureCode: response.failureCode,
      failureReason: response.failureReason,
      isolationProvider: 'ori-v-local-runtime',
      createdAt: nowIso,
      startedAt: nowIso,
      completedAt: nowIso,
    };

    return { build: mappedBuild, primaryHexText };
  },
}));
