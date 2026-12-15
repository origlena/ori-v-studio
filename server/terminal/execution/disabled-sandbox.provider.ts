import type { TerminalIsolationCapabilities } from '../types';
import {
  type IsolationExecutionRequest,
  type IsolationExecutionResult,
  IsolationUnavailableError,
  type TerminalIsolationProvider,
} from './isolation-provider';

/**
 * Safe fail-closed default provider when no verified container or OS namespace
 * isolation runtime is configured and probed healthy.
 *
 * Unsandboxed Node.js `child_process` spawning or `prlimit` wrappers are
 * explicitly prohibited.
 */
export class DisabledSandboxIsolationProvider implements TerminalIsolationProvider {
  readonly providerId = 'disabled-sandbox';
  private readonly customReason?: string;

  constructor(reason?: string) {
    this.customReason = reason;
  }

  async probeCapabilities(): Promise<TerminalIsolationCapabilities> {
    return {
      providerId: this.providerId,
      isolationLevel: 'NONE_DISABLED',
      available: false,
      filesystemIsolation: false,
      networkIsolation: false,
      cpuLimitEnforced: false,
      memoryLimitEnforced: false,
      processCountLimitEnforced: false,
      reason:
        this.customReason ??
        'Isolated terminal execution is disabled: no verified container/sandbox runtime (e.g. hardened Docker runner with network/CPU/memory/PID isolation) is active. Unsandboxed child_process fallback is prohibited.',
    };
  }

  async execute(request: IsolationExecutionRequest): Promise<IsolationExecutionResult> {
    void request;
    const capabilities = await this.probeCapabilities();
    throw new IsolationUnavailableError(capabilities);
  }
}
