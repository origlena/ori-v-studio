import type { TerminalIsolationCapabilities } from '../types';
import {
  type IsolationExecutionRequest,
  type IsolationExecutionResult,
  IsolationUnavailableError,
  type TerminalIsolationProvider,
} from './isolation-provider';

export class MockIsolationProviderNotAllowedError extends Error {
  readonly code = 'MOCK_PROVIDER_FORBIDDEN_IN_PRODUCTION' as const;
  readonly status = 500 as const;

  constructor(message = 'MockIsolationProvider is strictly restricted to automated tests.') {
    super(message);
    this.name = 'MockIsolationProviderNotAllowedError';
  }
}

export interface MockIsolationBehavior {
  available?: boolean;
  capabilities?: Partial<TerminalIsolationCapabilities>;
  executeHandler?: (request: IsolationExecutionRequest) => Promise<IsolationExecutionResult>;
}

/**
 * Test-only deterministic isolation provider.
 * Explicitly blocks instantiation in production runtimes unless an isolated
 * test harness context passes `allowInTestHarness: true` with NODE_ENV !== 'production'.
 */
export class MockIsolationProvider implements TerminalIsolationProvider {
  readonly providerId = 'mock-test-isolation';
  readonly recordedRequests: IsolationExecutionRequest[] = [];
  private readonly behavior: MockIsolationBehavior;

  constructor(
    behavior: MockIsolationBehavior = {},
    options?: {
      env?: Record<string, string | undefined>;
      allowInTestHarness?: boolean;
    }
  ) {
    const env = options?.env ?? process.env;
    const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
    const isTestRuntime =
      nodeEnv === 'test' || Boolean(env.NODE_TEST_CONTEXT) || Boolean(options?.allowInTestHarness);

    if (nodeEnv === 'production' || !isTestRuntime) {
      throw new MockIsolationProviderNotAllowedError();
    }

    this.behavior = behavior;
  }

  async probeCapabilities(): Promise<TerminalIsolationCapabilities> {
    const available = this.behavior.available ?? true;
    return {
      providerId: this.providerId,
      isolationLevel: 'MOCK_TEST_PROVIDER',
      available,
      filesystemIsolation: available,
      networkIsolation: available,
      cpuLimitEnforced: available,
      memoryLimitEnforced: available,
      processCountLimitEnforced: available,
      reason: available
        ? 'Mock isolation provider active for automated regression tests.'
        : 'Mock isolation provider configured unavailable.',
      ...(this.behavior.capabilities ?? {}),
    };
  }

  async execute(request: IsolationExecutionRequest): Promise<IsolationExecutionResult> {
    const capabilities = await this.probeCapabilities();
    if (!capabilities.available) {
      throw new IsolationUnavailableError(capabilities);
    }

    this.recordedRequests.push(request);

    if (this.behavior.executeHandler) {
      return this.behavior.executeHandler(request);
    }

    const startMs = Date.now();
    const text = `[mock:${request.command.commandId}] ${request.command.displayCommand}\n`;
    request.onOutput?.({ stream: 'stdout', text });
    const bytes = Buffer.byteLength(text, 'utf8');

    return {
      ok: true,
      status: 'COMPLETED',
      exitCode: 0,
      failureCode: null,
      failureReason: null,
      stdoutBytes: bytes,
      stderrBytes: 0,
      truncated: false,
      cpuTimeMs: 5,
      peakMemoryBytes: 8 * 1024 * 1024,
      durationMs: Math.max(1, Date.now() - startMs),
    };
  }
}
