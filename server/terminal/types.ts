import type { ProjectActor } from '@/server/projects/types';

export type TerminalActor = ProjectActor;

export const TERMINAL_LIMITS = {
  MAX_EXECUTION_DURATION_MS: 60_000,
  MIN_EXECUTION_DURATION_MS: 1_000,
  DEFAULT_EXECUTION_DURATION_MS: 30_000,
  MAX_CONCURRENT_EXECUTIONS_PER_USER: 2,
  MAX_QUEUED_EXECUTIONS_PER_USER: 5,
  MAX_OUTPUT_BYTES: 1 * 1024 * 1024, // 1 MiB
  MAX_OUTPUT_CHUNKS_PER_EXECUTION: 4096,
  MAX_COMMAND_LINE_LENGTH: 512,
  MAX_COMMAND_ARG_LENGTH: 256,
  MAX_COMMAND_ARGS: 16,
  MAX_WORKDIR_PATH_LENGTH: 180,
  MAX_IN_MEMORY_EXECUTIONS: 200,
  MAX_IN_MEMORY_HISTORY_PER_USER: 100,
  MAX_HISTORY_OUTPUT_PREVIEW_BYTES: 4096,
  DEFAULT_CPU_LIMIT: 1.0,
  DEFAULT_MEMORY_LIMIT_BYTES: 256 * 1024 * 1024,
  DEFAULT_PID_LIMIT: 32,
  DEFAULT_WORKSPACE_DISK_BYTES: 32 * 1024 * 1024,
  DEFAULT_HISTORY_LIMIT: 25,
  MAX_HISTORY_QUERY_LIMIT: 100,
} as const;

export type TerminalExecutionStatus =
  | 'QUEUED'
  | 'STARTING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT'
  | 'RESOURCE_LIMIT_EXCEEDED';

export const TERMINAL_EXECUTION_STATUSES: readonly [
  TerminalExecutionStatus,
  ...TerminalExecutionStatus[],
] = [
  'QUEUED',
  'STARTING',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'RESOURCE_LIMIT_EXCEEDED',
];

export const TERMINAL_FINAL_STATUSES = new Set<TerminalExecutionStatus>([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'RESOURCE_LIMIT_EXCEEDED',
]);

export type TerminalCommandId =
  | 'workspace.ls'
  | 'workspace.cat'
  | 'workspace.tree'
  | 'workspace.pwd'
  | 'workspace.grep'
  | 'workspace.stat'
  | 'node.version'
  | 'node.check'
  | 'typescript.typecheck'
  | 'python.syntax'
  | 'arduino.verify';

export const TERMINAL_COMMAND_IDS: readonly [TerminalCommandId, ...TerminalCommandId[]] = [
  'workspace.ls',
  'workspace.cat',
  'workspace.tree',
  'workspace.pwd',
  'workspace.grep',
  'workspace.stat',
  'node.version',
  'node.check',
  'typescript.typecheck',
  'python.syntax',
  'arduino.verify',
];

export interface TerminalCommandMetadata {
  commandId: TerminalCommandId;
  executable: string;
  baseArgs: readonly string[];
  args: readonly string[];
  displayCommand: string;
  requiresWriteProjectPermission: boolean;
}

export type TerminalIsolationLevel =
  | 'NONE_DISABLED'
  | 'CONTAINER_SANDBOX'
  | 'MOCK_TEST_PROVIDER';

export interface TerminalIsolationCapabilities {
  providerId: string;
  isolationLevel: TerminalIsolationLevel;
  available: boolean;
  filesystemIsolation: boolean;
  networkIsolation: boolean;
  cpuLimitEnforced: boolean;
  memoryLimitEnforced: boolean;
  processCountLimitEnforced: boolean;
  reason: string;
}

export interface TerminalResourceLimits {
  timeoutMs: number;
  maxOutputBytes: number;
  maxMemoryBytes: number;
  maxCpus: number;
  maxPids: number;
}

export interface TerminalResourceUsage {
  cpuTimeMs: number | null;
  peakMemoryBytes: number | null;
  outputBytes: number;
  enforcedByProvider: {
    cpu: boolean;
    memory: boolean;
    pids: boolean;
    networkDisabled: boolean;
    filesystemConfined: boolean;
  };
}

export type TerminalOutputStreamKind = 'stdout' | 'stderr' | 'system';

export interface TerminalOutputChunk {
  seq: number;
  stream: TerminalOutputStreamKind;
  data: string;
  byteLength: number;
  timestamp: string;
}

export interface TerminalExecutionRecord {
  executionId: string;
  projectId: string;
  workspaceId: string | null;
  userId: string;
  command: TerminalCommandMetadata;
  cwd: string;
  status: TerminalExecutionStatus;
  exitCode: number | null;
  failureCode: string | null;
  failureReason: string | null;
  isolation: TerminalIsolationCapabilities;
  resourceLimits: TerminalResourceLimits;
  resourceUsage: TerminalResourceUsage;
  outputBytes: number;
  outputTruncated: boolean;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
}

export interface TerminalExecutionHistoryEntry {
  executionId: string;
  projectId: string;
  workspaceId: string | null;
  userId: string;
  commandId: TerminalCommandId;
  displayCommand: string;
  cwd: string;
  status: TerminalExecutionStatus;
  exitCode: number | null;
  failureCode: string | null;
  durationMs: number | null;
  outputBytes: number;
  outputTruncated: boolean;
  outputPreview: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface CreateTerminalExecutionRequest {
  projectId: string;
  commandId?: TerminalCommandId;
  args?: string[];
  commandLine?: string;
  cwd?: string;
  timeoutMs?: number;
  idempotencyKey?: string;
}

export interface CancelTerminalExecutionRequest {
  reason?: string;
}

export interface ListTerminalHistoryQuery {
  projectId?: string;
  status?: TerminalExecutionStatus;
  limit?: number;
}

export type TerminalStreamEventType = 'status' | 'output' | 'complete' | 'error' | 'heartbeat';

export interface TerminalStreamEvent {
  type: TerminalStreamEventType;
  executionId: string;
  status: TerminalExecutionStatus;
  seq?: number;
  chunk?: TerminalOutputChunk;
  exitCode?: number | null;
  failureCode?: string | null;
  failureReason?: string | null;
  outputTruncated?: boolean;
  timestamp: string;
}
