import type { TargetBoard } from '@/types';
import type {
  AllowedBuildFlag,
  CompilerDiagnostic,
  FirmwareArtifactMetadata,
  OptimizationLevel,
} from '@/features/compiler/types/compiler.types';

export type LocalRuntimeConnectionState =
  | 'disconnected'
  | 'pairing'
  | 'connected'
  | 'detecting'
  | 'error'
  | 'mobile-unsupported';

export interface LocalRuntimeHealth {
  ok: boolean;
  service: 'ori-v-local-runtime';
  version: string;
  bindAddress: string;
  port: number;
  platform: string;
  arch: string;
  nodeVersion: string;
  paired: boolean;
  arduinoCliFound: boolean;
  arduinoCliVersion: string | null;
}

export interface DetectedCoreInfo {
  id: string;
  installedVersion: string;
  latestVersion?: string;
  name: string;
}

export interface DetectedLibraryInfo {
  name: string;
  version: string;
}

export interface LocalToolchainDetectionResult {
  detectedAt: string;
  platform: string;
  arch: string;
  arduinoCli: {
    installed: boolean;
    version: string | null;
    binaryName: string | null;
  };
  cores: DetectedCoreInfo[];
  libraries: DetectedLibraryInfo[];
  notes: string[];
}

export interface LocalCompileRequest {
  projectId: string;
  board: TargetBoard;
  fqbn: string;
  mainFile: string;
  files: Array<{ path: string; content: string }>;
  libraries?: Array<{ name: string; version: string }>;
  optimization?: OptimizationLevel;
  buildFlags?: AllowedBuildFlag[];
  verbose?: boolean;
}

export interface LocalCompileArtifactPayload {
  fileName: string;
  extension: FirmwareArtifactMetadata['extension'];
  sizeBytes: number;
  sha256: string;
  isPrimary: boolean;
  validated: boolean;
  contentType?: string;
  expiresAt?: string;
  /** Base64 encoded or raw UTF-8 text (e.g. Intel HEX for AVR) */
  hexText?: string;
  base64Content?: string;
}

export interface BuildMemoryUsageSummary {
  flashBytes: number;
  flashMaxBytes: number;
  flashPercent: number;
  ramBytes: number;
  ramMaxBytes: number;
  ramPercent: number;
}

export interface LocalCompileResponse {
  ok: boolean;
  durationMs: number;
  fqbn: string;
  toolchainVersion: string;
  errorCount: number;
  warningCount: number;
  diagnostics: CompilerDiagnostic[];
  memoryUsage?: BuildMemoryUsageSummary;
  artifacts: LocalCompileArtifactPayload[];
  primaryHexText?: string;
  logs: string[];
  failureCode?: string;
  failureReason?: string;
}

export const DEFAULT_LOCAL_RUNTIME_PORT = 41720;
export const DEFAULT_LOCAL_RUNTIME_BASE_URL = `http://127.0.0.1:${DEFAULT_LOCAL_RUNTIME_PORT}`;
