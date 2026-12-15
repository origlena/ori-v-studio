import {
  TERMINAL_FINAL_STATUSES,
  TERMINAL_LIMITS,
  type TerminalExecutionRecord,
  type TerminalExecutionStatus,
  type TerminalResourceUsage,
} from '../types';

export class ExecutionStateTransitionError extends Error {
  readonly status = 409 as const;
  readonly code = 'INVALID_STATE_TRANSITION' as const;

  constructor(executionId: string, from: TerminalExecutionStatus, to: TerminalExecutionStatus) {
    super(`Invalid execution state transition for ${executionId}: ${from} -> ${to}.`);
    this.name = 'ExecutionStateTransitionError';
  }
}

const VALID_TRANSITIONS: Readonly<Record<TerminalExecutionStatus, readonly TerminalExecutionStatus[]>> = {
  QUEUED: ['STARTING', 'CANCELLED', 'FAILED'],
  STARTING: [
    'RUNNING',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'RESOURCE_LIMIT_EXCEEDED',
  ],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'RESOURCE_LIMIT_EXCEEDED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
  TIMED_OUT: [],
  RESOURCE_LIMIT_EXCEEDED: [],
};

export function isValidExecutionTransition(
  from: TerminalExecutionStatus,
  to: TerminalExecutionStatus
): boolean {
  return VALID_TRANSITIONS[from].includes(to);
}

export interface TerminalRegistryEntry {
  record: TerminalExecutionRecord;
  ownerUid: string;
  idempotencyKey: string | null;
  createdAtMs: number;
  completedAtMs: number | null;
}

export interface ExecutionRegistryOptions {
  maxEntries?: number;
  completedTtlMs?: number;
  nowMs?: () => number;
}

function cloneRecord(record: TerminalExecutionRecord): TerminalExecutionRecord {
  return {
    ...record,
    command: {
      ...record.command,
      baseArgs: [...record.command.baseArgs],
      args: [...record.command.args],
    },
    isolation: { ...record.isolation },
    resourceLimits: { ...record.resourceLimits },
    resourceUsage: {
      ...record.resourceUsage,
      enforcedByProvider: { ...record.resourceUsage.enforcedByProvider },
    },
  };
}

export class TerminalExecutionRegistry {
  private readonly entries = new Map<string, TerminalRegistryEntry>();
  private readonly maxEntries: number;
  private readonly completedTtlMs: number;
  private readonly nowMs: () => number;

  constructor(options: ExecutionRegistryOptions = {}) {
    this.maxEntries = Math.max(10, options.maxEntries ?? TERMINAL_LIMITS.MAX_IN_MEMORY_EXECUTIONS);
    this.completedTtlMs = Math.max(1_000, options.completedTtlMs ?? 30 * 60 * 1000);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  register(
    record: TerminalExecutionRecord,
    options?: { idempotencyKey?: string | null }
  ): TerminalExecutionRecord {
    const now = this.nowMs();
    this.pruneExpired(now);
    this.evictIfFull();

    if (this.entries.has(record.executionId)) {
      throw new Error(`Duplicate executionId "${record.executionId}" in registry.`);
    }

    const stored: TerminalRegistryEntry = {
      record: cloneRecord(record),
      ownerUid: record.userId,
      idempotencyKey: options?.idempotencyKey ?? null,
      createdAtMs: now,
      completedAtMs: TERMINAL_FINAL_STATUSES.has(record.status) ? now : null,
    };

    this.entries.set(record.executionId, stored);
    return cloneRecord(stored.record);
  }

  getEntry(executionId: string): TerminalRegistryEntry | null {
    this.pruneExpired(this.nowMs());
    const found = this.entries.get(executionId);
    if (!found) return null;
    return {
      ...found,
      record: cloneRecord(found.record),
    };
  }

  getRecord(executionId: string): TerminalExecutionRecord | null {
    return this.getEntry(executionId)?.record ?? null;
  }

  findByIdempotencyKey(
    userId: string,
    projectId: string,
    idempotencyKey: string
  ): TerminalExecutionRecord | null {
    this.pruneExpired(this.nowMs());
    for (const entry of this.entries.values()) {
      if (
        entry.ownerUid === userId &&
        entry.record.projectId === projectId &&
        entry.idempotencyKey === idempotencyKey
      ) {
        return cloneRecord(entry.record);
      }
    }
    return null;
  }

  transition(
    executionId: string,
    nextStatus: TerminalExecutionStatus,
    patch?: {
      exitCode?: number | null;
      failureCode?: string | null;
      failureReason?: string | null;
      outputBytes?: number;
      outputTruncated?: boolean;
      startedAt?: string | null;
      completedAt?: string | null;
      durationMs?: number | null;
      resourceUsage?: Partial<TerminalResourceUsage>;
    }
  ): TerminalExecutionRecord {
    const entry = this.entries.get(executionId);
    if (!entry) {
      throw new Error(`Execution "${executionId}" not found in registry.`);
    }

    const currentStatus = entry.record.status;
    if (!isValidExecutionTransition(currentStatus, nextStatus)) {
      throw new ExecutionStateTransitionError(executionId, currentStatus, nextStatus);
    }

    const now = this.nowMs();
    const updatedUsage: TerminalResourceUsage = patch?.resourceUsage
      ? {
          ...entry.record.resourceUsage,
          ...patch.resourceUsage,
          enforcedByProvider: {
            ...entry.record.resourceUsage.enforcedByProvider,
            ...(patch.resourceUsage.enforcedByProvider ?? {}),
          },
        }
      : entry.record.resourceUsage;

    const nextRecord: TerminalExecutionRecord = {
      ...entry.record,
      status: nextStatus,
      exitCode: patch?.exitCode !== undefined ? patch.exitCode : entry.record.exitCode,
      failureCode: patch?.failureCode !== undefined ? patch.failureCode : entry.record.failureCode,
      failureReason:
        patch?.failureReason !== undefined ? patch.failureReason : entry.record.failureReason,
      outputBytes: patch?.outputBytes !== undefined ? patch.outputBytes : entry.record.outputBytes,
      outputTruncated:
        patch?.outputTruncated !== undefined
          ? patch.outputTruncated
          : entry.record.outputTruncated,
      startedAt: patch?.startedAt !== undefined ? patch.startedAt : entry.record.startedAt,
      completedAt: patch?.completedAt !== undefined ? patch.completedAt : entry.record.completedAt,
      durationMs: patch?.durationMs !== undefined ? patch.durationMs : entry.record.durationMs,
      resourceUsage: updatedUsage,
    };

    entry.record = nextRecord;
    if (TERMINAL_FINAL_STATUSES.has(nextStatus)) {
      entry.completedAtMs = now;
    }

    return cloneRecord(nextRecord);
  }

  updateOutputStats(
    executionId: string,
    stats: { outputBytes: number; outputTruncated?: boolean }
  ): TerminalExecutionRecord | null {
    const entry = this.entries.get(executionId);
    if (!entry) return null;
    entry.record = {
      ...entry.record,
      outputBytes: stats.outputBytes,
      outputTruncated: stats.outputTruncated ?? entry.record.outputTruncated,
      resourceUsage: {
        ...entry.record.resourceUsage,
        outputBytes: stats.outputBytes,
      },
    };
    return cloneRecord(entry.record);
  }

  listForUser(
    userId: string,
    filters?: { projectId?: string; status?: TerminalExecutionStatus }
  ): TerminalExecutionRecord[] {
    this.pruneExpired(this.nowMs());
    const items: TerminalExecutionRecord[] = [];
    for (const entry of this.entries.values()) {
      if (entry.ownerUid !== userId) continue;
      if (filters?.projectId && entry.record.projectId !== filters.projectId) continue;
      if (filters?.status && entry.record.status !== filters.status) continue;
      items.push(cloneRecord(entry.record));
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  countActiveForUser(userId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (
        entry.ownerUid === userId &&
        (entry.record.status === 'STARTING' || entry.record.status === 'RUNNING')
      ) {
        count += 1;
      }
    }
    return count;
  }

  countQueuedForUser(userId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.ownerUid === userId && entry.record.status === 'QUEUED') {
        count += 1;
      }
    }
    return count;
  }

  pruneExpired(now = this.nowMs()): number {
    let removed = 0;
    for (const [id, entry] of this.entries.entries()) {
      if (
        entry.completedAtMs !== null &&
        TERMINAL_FINAL_STATUSES.has(entry.record.status) &&
        now - entry.completedAtMs >= this.completedTtlMs
      ) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  private evictIfFull(): void {
    while (this.entries.size >= this.maxEntries) {
      let oldestCompletedId: string | null = null;
      let oldestCompletedAt = Infinity;

      for (const [id, entry] of this.entries.entries()) {
        if (entry.completedAtMs !== null && entry.completedAtMs < oldestCompletedAt) {
          oldestCompletedAt = entry.completedAtMs;
          oldestCompletedId = id;
        }
      }

      if (oldestCompletedId) {
        this.entries.delete(oldestCompletedId);
        continue;
      }

      // If all entries are non-terminal, drop oldest created entry to stay bounded
      const firstKey = this.entries.keys().next().value as string | undefined;
      if (!firstKey) break;
      this.entries.delete(firstKey);
    }
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export const defaultTerminalExecutionRegistry = new TerminalExecutionRegistry();
