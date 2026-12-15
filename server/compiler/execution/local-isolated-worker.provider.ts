import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { CompilerIsolationCapabilities } from '@/features/compiler/types/compiler.types';
import { spawnIsolatedCompileWorker } from '@/workers/compile-worker/launcher';
import {
  CompilerIsolationUnavailableError,
  type CompilerIsolationProvider,
  type CompilerWorkerExecutionRequest,
  type CompilerWorkerExecutionResult,
} from './isolation-provider';

const execFileAsync = promisify(execFile);

export interface LocalIsolatedWorkerProviderOptions {
  env?: Record<string, string | undefined>;
}

/**
 * Local OS-sandboxed compiler provider (opt-in ONLY).
 *
 * SECURITY INVARIANT:
 * - `shell: false` alone is NOT isolation.
 * - Requires BOTH explicit opt-in (`ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED=1`) AND
 *   independent detection of a real Linux OS sandbox binary (`bwrap` or `nsjail`).
 * - If neither `bwrap` nor `nsjail` is verified on the host, this provider FAILS CLOSED
 *   with COMPILER_ISOLATION_UNAVAILABLE and never spawns an unsandboxed child process.
 */
export class LocalIsolatedWorkerProvider implements CompilerIsolationProvider {
  readonly providerId = 'local-isolated-compiler-worker';

  private readonly env: Record<string, string | undefined>;

  constructor(options?: LocalIsolatedWorkerProviderOptions) {
    this.env = options?.env ?? process.env;
  }

  private async detectOsSandboxBinary(): Promise<'bwrap' | 'nsjail' | null> {
    for (const candidate of ['bwrap', 'nsjail'] as const) {
      try {
        await execFileAsync(candidate, ['--version'], { timeout: 2_500 });
        return candidate;
      } catch {
        // Try next sandbox binary
      }
    }
    return null;
  }

  async probeCapabilities(): Promise<CompilerIsolationCapabilities> {
    const optedIn = this.env.ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED?.trim() === '1';
    if (!optedIn) {
      return {
        available: false,
        providerId: this.providerId,
        mode: 'local-isolated',
        runtimeBinary: null,
        verifiedIsolation: false,
        networkIsolated: false,
        filesystemIsolated: false,
        resourceLimitsEnforced: false,
        reason:
          'Local isolated compiler provider requires explicit opt-in (ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED=1) and a verified OS sandbox binary (bwrap or nsjail).',
      };
    }

    const sandboxBinary = await this.detectOsSandboxBinary();
    if (!sandboxBinary) {
      return {
        available: false,
        providerId: this.providerId,
        mode: 'local-isolated',
        runtimeBinary: null,
        verifiedIsolation: false,
        networkIsolated: false,
        filesystemIsolated: false,
        resourceLimitsEnforced: false,
        reason:
          'No verified Linux OS sandbox binary (bwrap or nsjail) is installed on this host. Unsandboxed Node.js child_process execution (shell: false alone) is strictly prohibited.',
      };
    }

    return {
      available: true,
      providerId: this.providerId,
      mode: 'local-isolated',
      runtimeBinary: sandboxBinary,
      verifiedIsolation: true,
      networkIsolated: true,
      filesystemIsolated: true,
      resourceLimitsEnforced: true,
      reason: `Verified local OS isolation active via ${sandboxBinary}.`,
    };
  }

  async execute(
    request: CompilerWorkerExecutionRequest
  ): Promise<CompilerWorkerExecutionResult> {
    const caps = await this.probeCapabilities();
    if (!caps.available || !caps.runtimeBinary) {
      throw new CompilerIsolationUnavailableError(caps);
    }

    const result = await spawnIsolatedCompileWorker({
      buildId: request.buildId,
      fqbn: request.fqbn,
      mainFile: request.mainFile,
      files: request.files,
      optimization: request.optimization,
      buildFlags: request.buildFlags,
      verbose: request.verbose,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      sandboxBinary: caps.runtimeBinary as 'bwrap' | 'nsjail',
      onEvent: (event) => {
        if (event.type === 'log') {
          request.onLog?.(event.line, event.stream);
        } else if (event.type === 'stage' && event.stage) {
          request.onStage?.(event.stage);
        }
      },
    });

    return {
      ok: result.ok,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      resourceLimitExceeded: result.resourceLimitExceeded,
      outputDir: result.outputDir,
      artifactFiles: result.artifactFiles,
      stdout: result.stdout,
      stderr: result.stderr,
      failureCode: result.failureCode,
      failureReason: result.failureReason,
      isolationProvider: this.providerId,
    };
  }
}
