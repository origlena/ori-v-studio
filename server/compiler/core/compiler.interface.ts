import type { TargetBoard } from '@/types';
import type {
  AllowedBuildFlag,
  BuildLifecycleState,
  CompilerArchitecture,
  CompilerDiagnostic,
  FirmwareArtifactMetadata,
  MemoryUsageReport,
  OptimizationLevel,
  ProjectLibraryDependency,
  ResolvedLibraryRecord,
} from '@/features/compiler/types/compiler.types';
import type { CompilerIsolationProvider } from '@/server/compiler/execution/isolation-provider';
import type { ArtifactStorageAdapter } from '@/server/compiler/artifacts/storage-adapter';

export interface CompileSourceFile {
  path: string;
  content: string;
}

export interface CompileRequest {
  buildId: string;
  projectId: string;
  userId: string;
  board: TargetBoard;
  fqbn: string;
  processorId: string;
  mcu?: string;
  clockFrequency?: string;
  flashSize?: string;
  flashMode?: string;
  mainFile?: string;
  files: CompileSourceFile[];
  libraries: ProjectLibraryDependency[];
  optimization: OptimizationLevel;
  buildFlags?: AllowedBuildFlag[];
  verbose: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  isolationProvider?: CompilerIsolationProvider;
  storageAdapter?: ArtifactStorageAdapter;
  onLog?: (line: string, stream?: 'stdout' | 'stderr' | 'system') => void;
  onStageChange?: (stage: BuildLifecycleState) => void;
  onDiagnostic?: (diagnostic: CompilerDiagnostic) => void;
}

export interface CompileResult {
  ok: boolean;
  status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  lifecycleState: BuildLifecycleState;
  toolchainVersion: string;
  durationMs: number;
  diagnostics: CompilerDiagnostic[];
  artifacts: FirmwareArtifactMetadata[];
  memoryUsage?: MemoryUsageReport;
  resolvedLibraries?: ResolvedLibraryRecord[];
  logs: string[];
  failureReason?: string;
  failureCode?: string;
  isolationProvider?: string;
}

export interface PlatformProbeResult {
  installed: boolean;
  platformId: string;
  installedVersion: string | null;
  compilerVersion: string | null;
  statusMessage: string;
}

export interface CompilerAdapter {
  readonly architecture: CompilerArchitecture;
  readonly platformId: string;
  probe(): Promise<PlatformProbeResult>;
  compile(request: CompileRequest): Promise<CompileResult>;
}
