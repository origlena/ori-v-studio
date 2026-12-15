import type {
  TerminalCommandMetadata,
  TerminalIsolationCapabilities,
  TerminalResourceLimits,
} from '../types';
import { DisabledSandboxIsolationProvider } from './disabled-sandbox.provider';
import { ContainerSandboxIsolationProvider } from './container-sandbox.provider';

export interface IsolationOutputChunkEvent {
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

export interface IsolationExecutionRequest {
  executionId: string;
  command: TerminalCommandMetadata;
  workspaceHostDir: string;
  cwdRelative: string;
  env: Readonly<Record<string, string>>;
  resourceLimits: TerminalResourceLimits;
  signal: AbortSignal;
  onOutput?: (chunk: IsolationOutputChunkEvent) => void;
}

export type IsolationTerminalOutcome =
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT'
  | 'RESOURCE_LIMIT_EXCEEDED';

export interface IsolationExecutionResult {
  ok: boolean;
  status: IsolationTerminalOutcome;
  exitCode: number | null;
  failureCode: string | null;
  failureReason: string | null;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  cpuTimeMs: number | null;
  peakMemoryBytes: number | null;
  durationMs: number;
}

export interface TerminalIsolationProvider {
  readonly providerId: string;
  probeCapabilities(): Promise<TerminalIsolationCapabilities>;
  execute(request: IsolationExecutionRequest): Promise<IsolationExecutionResult>;
}

export class IsolationUnavailableError extends Error {
  readonly status = 503 as const;
  readonly code = 'TERMINAL_ISOLATION_UNAVAILABLE' as const;
  readonly capabilities: TerminalIsolationCapabilities;

  constructor(capabilities: TerminalIsolationCapabilities, message?: string) {
    super(
      message ||
        capabilities.reason ||
        'Terminal execution is disabled because no verified isolation sandbox is available.'
    );
    this.name = 'IsolationUnavailableError';
    this.capabilities = capabilities;
  }
}

export function resolveDefaultIsolationProvider(
  env: Record<string, string | undefined> = process.env
): TerminalIsolationProvider {
  const mode = env.ORIV_TERMINAL_SANDBOX_MODE?.trim().toLowerCase();
  if (mode === 'container') {
    return new ContainerSandboxIsolationProvider({ env });
  }
  // Safe fail-closed default: NEVER execute commands in an unsandboxed child_process,
  // and NEVER register MockIsolationProvider via the default production factory.
  return new DisabledSandboxIsolationProvider();
}
