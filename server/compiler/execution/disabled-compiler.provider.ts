import type { CompilerIsolationCapabilities } from '@/features/compiler/types/compiler.types';
import {
  CompilerIsolationUnavailableError,
  type CompilerIsolationProvider,
  type CompilerWorkerExecutionRequest,
  type CompilerWorkerExecutionResult,
} from './isolation-provider';

/**
 * Default fail-closed compiler isolation provider.
 * Refuses to execute untrusted C/C++ compiler invocations on the application host
 * when no verified Linux container or OS-level sandbox runtime is configured.
 */
export class DisabledCompilerIsolationProvider implements CompilerIsolationProvider {
  readonly providerId = 'disabled-compiler-isolation';

  private readonly reason: string;

  constructor(reason?: string) {
    this.reason =
      reason ||
      'Firmware compilation execution is disabled by default (fail-closed) because no verified container or OS-level compiler isolation sandbox is configured. Configure ORIV_COMPILER_ISOLATION_MODE=container with a verified Docker/OCI worker image to enable isolated compilation.';
  }

  async probeCapabilities(): Promise<CompilerIsolationCapabilities> {
    return {
      available: false,
      providerId: this.providerId,
      mode: 'disabled',
      runtimeBinary: null,
      verifiedIsolation: false,
      networkIsolated: false,
      filesystemIsolated: false,
      resourceLimitsEnforced: false,
      reason: this.reason,
    };
  }

  async execute(
    _request: CompilerWorkerExecutionRequest
  ): Promise<CompilerWorkerExecutionResult> {
    const caps = await this.probeCapabilities();
    throw new CompilerIsolationUnavailableError(caps);
  }
}
