import type {
  AllowedBuildFlag,
  BuildLifecycleState,
  CompilerIsolationCapabilities,
  OptimizationLevel,
} from '@/features/compiler/types/compiler.types';
import type { CompileSourceFile } from '@/server/compiler/core/compiler.interface';
import { DisabledCompilerIsolationProvider } from './disabled-compiler.provider';
import { ContainerCompilerIsolationProvider } from './container-compiler.provider';
import { LocalIsolatedWorkerProvider } from './local-isolated-worker.provider';

export interface CompilerWorkerExecutionRequest {
  buildId: string;
  fqbn: string;
  mainFile?: string;
  files: CompileSourceFile[];
  optimization: OptimizationLevel;
  buildFlags?: AllowedBuildFlag[];
  verbose: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  onLog?: (line: string, stream?: 'stdout' | 'stderr' | 'system') => void;
  onStage?: (stage: BuildLifecycleState) => void;
}

export interface CompilerWorkerExecutionResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  resourceLimitExceeded?: boolean;
  outputDir: string | null;
  artifactFiles: string[];
  stdout: string;
  stderr: string;
  failureCode?: string;
  failureReason?: string;
  isolationProvider: string;
  /**
   * Optional cleanup callback invoked by the adapter after validated artifacts
   * have been copied into the controlled artifact store.
   */
  cleanup?: () => Promise<void>;
}

export interface CompilerIsolationProvider {
  readonly providerId: string;
  probeCapabilities(): Promise<CompilerIsolationCapabilities>;
  execute(request: CompilerWorkerExecutionRequest): Promise<CompilerWorkerExecutionResult>;
}

export class CompilerIsolationUnavailableError extends Error {
  readonly status = 503 as const;
  readonly code = 'COMPILER_ISOLATION_UNAVAILABLE' as const;
  readonly capabilities: CompilerIsolationCapabilities;

  constructor(capabilities: CompilerIsolationCapabilities, message?: string) {
    super(
      message ||
        capabilities.reason ||
        'Firmware compilation is disabled because no verified isolation runtime is available.'
    );
    this.name = 'CompilerIsolationUnavailableError';
    this.capabilities = capabilities;
  }
}

/**
 * Resolves the active CompilerIsolationProvider.
 *
 * SECURITY INVARIANT:
 * - Default is ALWAYS `DisabledCompilerIsolationProvider` (fail-closed).
 * - `container` selects `ContainerCompilerIsolationProvider` (verifies Docker/OCI daemon & image).
 * - `local-isolated` selects `LocalIsolatedWorkerProvider` ONLY with explicit opt-in AND
 *   independent verification of OS-level isolation (`bwrap` or `nsjail`).
 * - `shell: false` alone is NEVER considered isolation.
 * - `MockCompilerIsolationProvider` is NEVER selectable via this default factory.
 */
export function resolveDefaultCompilerIsolationProvider(
  env: Record<string, string | undefined> = process.env
): CompilerIsolationProvider {
  const mode = env.ORIV_COMPILER_ISOLATION_MODE?.trim().toLowerCase();

  if (mode === 'container') {
    return new ContainerCompilerIsolationProvider({ env });
  }

  if (
    mode === 'local-isolated' &&
    env.ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED?.trim() === '1'
  ) {
    return new LocalIsolatedWorkerProvider({ env });
  }

  return new DisabledCompilerIsolationProvider();
}
