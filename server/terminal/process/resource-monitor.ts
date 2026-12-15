import {
  TERMINAL_LIMITS,
  type TerminalIsolationCapabilities,
  type TerminalResourceLimits,
  type TerminalResourceUsage,
} from '../types';
import { IsolationUnavailableError } from '../execution/isolation-provider';
import type { ExecutionResourceMonitor } from '../execution/execution-manager';

export interface ResourceMonitorFailure {
  status: 'TIMED_OUT' | 'RESOURCE_LIMIT_EXCEEDED';
  code: 'TERMINAL_EXECUTION_TIMEOUT' | 'TERMINAL_RESOURCE_LIMIT_EXCEEDED';
  reason: string;
}

export interface AttachedExecutionMonitor {
  recordOutputBytes: (bytes: number) => boolean;
  getFailureReason: () => ResourceMonitorFailure | null;
  getObservedOutputBytes: () => number;
  dispose: () => void;
}

export interface ResourceMonitorOptions {
  maxDurationCapMs?: number;
  maxOutputCapBytes?: number;
}

/**
 * Enforces execution duration timeout and output byte limits on the server side,
 * while strictly delegating CPU/memory/PID enforcement verification to the
 * underlying isolation provider (never claiming JS timers enforce CPU or RAM).
 */
export class TerminalResourceMonitor implements ExecutionResourceMonitor {
  private readonly maxDurationCapMs: number;
  private readonly maxOutputCapBytes: number;
  private readonly activeMonitors = new Map<string, () => void>();

  constructor(options: ResourceMonitorOptions = {}) {
    this.maxDurationCapMs = Math.min(
      options.maxDurationCapMs ?? TERMINAL_LIMITS.MAX_EXECUTION_DURATION_MS,
      TERMINAL_LIMITS.MAX_EXECUTION_DURATION_MS
    );
    this.maxOutputCapBytes = Math.min(
      options.maxOutputCapBytes ?? TERMINAL_LIMITS.MAX_OUTPUT_BYTES,
      TERMINAL_LIMITS.MAX_OUTPUT_BYTES
    );
  }

  /**
   * Verifies that the selected isolation provider genuinely enforces CPU, memory,
   * PID, network, and filesystem bounds before allowing execution.
   */
  verifyProviderLimitsOrThrow(capabilities: TerminalIsolationCapabilities): void {
    if (
      !capabilities.available ||
      !capabilities.cpuLimitEnforced ||
      !capabilities.memoryLimitEnforced ||
      !capabilities.processCountLimitEnforced ||
      !capabilities.networkIsolation ||
      !capabilities.filesystemIsolation
    ) {
      throw new IsolationUnavailableError(
        {
          ...capabilities,
          available: false,
          reason:
            capabilities.reason ||
            'Isolation provider does not verify mandatory CPU, memory, PID, network, and filesystem limits.',
        },
        'Execution refused: verified isolation provider limits (CPU/memory/PID/network/FS) are unavailable.'
      );
    }
  }

  buildNormalizedLimits(requestedTimeoutMs?: number): TerminalResourceLimits {
    const rawTimeout = requestedTimeoutMs ?? TERMINAL_LIMITS.DEFAULT_EXECUTION_DURATION_MS;
    const boundedTimeout = Math.max(
      TERMINAL_LIMITS.MIN_EXECUTION_DURATION_MS,
      Math.min(rawTimeout, this.maxDurationCapMs)
    );
    return {
      timeoutMs: boundedTimeout,
      maxOutputBytes: this.maxOutputCapBytes,
      maxMemoryBytes: TERMINAL_LIMITS.DEFAULT_MEMORY_LIMIT_BYTES,
      maxCpus: TERMINAL_LIMITS.DEFAULT_CPU_LIMIT,
      maxPids: TERMINAL_LIMITS.DEFAULT_PID_LIMIT,
    };
  }

  buildReportedUsage(
    capabilities: TerminalIsolationCapabilities,
    stats: {
      cpuTimeMs: number | null;
      peakMemoryBytes: number | null;
      outputBytes: number;
    }
  ): TerminalResourceUsage {
    return {
      cpuTimeMs: stats.cpuTimeMs,
      peakMemoryBytes: stats.peakMemoryBytes,
      outputBytes: Math.min(stats.outputBytes, this.maxOutputCapBytes),
      enforcedByProvider: {
        cpu: capabilities.cpuLimitEnforced,
        memory: capabilities.memoryLimitEnforced,
        pids: capabilities.processCountLimitEnforced,
        networkDisabled: capabilities.networkIsolation,
        filesystemConfined: capabilities.filesystemIsolation,
      },
    };
  }

  getActiveMonitorCount(): number {
    return this.activeMonitors.size;
  }

  attachExecution(input: {
    executionId: string;
    timeoutMs: number;
    maxOutputBytes: number;
    abortController: AbortController;
  }): AttachedExecutionMonitor {
    const effectiveTimeoutMs = Math.max(
      50,
      Math.min(input.timeoutMs, this.maxDurationCapMs)
    );
    const effectiveOutputCap = Math.max(
      64,
      Math.min(input.maxOutputBytes, this.maxOutputCapBytes)
    );

    let outputBytes = 0;
    let failure: ResourceMonitorFailure | null = null;
    let disposed = false;

    const triggerAbort = (reason: ResourceMonitorFailure) => {
      if (failure || disposed) return;
      failure = reason;
      if (!input.abortController.signal.aborted) {
        input.abortController.abort(reason.reason);
      }
    };

    const timeoutTimer = setTimeout(() => {
      triggerAbort({
        status: 'TIMED_OUT',
        code: 'TERMINAL_EXECUTION_TIMEOUT',
        reason: `Execution exceeded maximum allowed duration of ${effectiveTimeoutMs}ms.`,
      });
    }, effectiveTimeoutMs);

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timeoutTimer);
      this.activeMonitors.delete(input.executionId);
    };

    this.activeMonitors.set(input.executionId, dispose);

    return {
      recordOutputBytes: (bytes: number) => {
        if (disposed) return false;
        const safeBytes = Math.max(0, Math.floor(bytes));
        if (outputBytes + safeBytes > effectiveOutputCap) {
          outputBytes = effectiveOutputCap;
          triggerAbort({
            status: 'RESOURCE_LIMIT_EXCEEDED',
            code: 'TERMINAL_RESOURCE_LIMIT_EXCEEDED',
            reason: `Execution output exceeded ${effectiveOutputCap} byte cap.`,
          });
          return false;
        }
        outputBytes += safeBytes;
        return true;
      },
      getFailureReason: () => failure,
      getObservedOutputBytes: () => outputBytes,
      dispose,
    };
  }

  disposeAll(): void {
    for (const dispose of Array.from(this.activeMonitors.values())) {
      dispose();
    }
    this.activeMonitors.clear();
  }
}

export const defaultTerminalResourceMonitor = new TerminalResourceMonitor();
