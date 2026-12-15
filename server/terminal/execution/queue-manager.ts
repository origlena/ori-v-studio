import { TERMINAL_LIMITS } from '../types';
import type { ExecutionQueueCoordinator } from './execution-manager';

export interface QueueManagerOptions {
  maxConcurrentPerUser?: number;
  maxQueuedPerUser?: number;
  maxGlobalConcurrent?: number;
  maxGlobalQueued?: number;
}

interface QueuedWorkItem {
  executionId: string;
  userId: string;
  run: () => Promise<void>;
  onCancel?: () => void;
  cancelled: boolean;
}

/**
 * Per-user fair FIFO execution queue & concurrency governor.
 * Guarantees accurate active/queued slot accounting across normal completion,
 * worker crashes, and cancellations.
 */
export class TerminalQueueManager implements ExecutionQueueCoordinator {
  private readonly maxConcurrentPerUser: number;
  private readonly maxQueuedPerUser: number;
  private readonly maxGlobalConcurrent: number;
  private readonly maxGlobalQueued: number;

  private readonly queue: QueuedWorkItem[] = [];
  private readonly activeByUser = new Map<string, Set<string>>();
  private readonly queuedById = new Map<string, QueuedWorkItem>();
  private totalActive = 0;
  private draining = false;

  constructor(options: QueueManagerOptions = {}) {
    this.maxConcurrentPerUser = Math.max(
      1,
      options.maxConcurrentPerUser ?? TERMINAL_LIMITS.MAX_CONCURRENT_EXECUTIONS_PER_USER
    );
    this.maxQueuedPerUser = Math.max(
      1,
      options.maxQueuedPerUser ?? TERMINAL_LIMITS.MAX_QUEUED_EXECUTIONS_PER_USER
    );
    this.maxGlobalConcurrent = Math.max(this.maxConcurrentPerUser, options.maxGlobalConcurrent ?? 32);
    this.maxGlobalQueued = Math.max(this.maxQueuedPerUser, options.maxGlobalQueued ?? 128);
  }

  getActiveCount(userId?: string): number {
    if (userId) {
      return this.activeByUser.get(userId)?.size ?? 0;
    }
    return this.totalActive;
  }

  getQueuedCount(userId?: string): number {
    if (!userId) return this.queue.filter((q) => !q.cancelled).length;
    let count = 0;
    for (const item of this.queue) {
      if (!item.cancelled && item.userId === userId) {
        count += 1;
      }
    }
    return count;
  }

  enqueue(input: {
    executionId: string;
    userId: string;
    run: () => Promise<void>;
    onCancel?: () => void;
  }): { ok: true } | { ok: false; code: 'TERMINAL_QUEUE_FULL' | 'TERMINAL_CONCURRENCY_LIMIT'; error: string } {
    if (this.queuedById.has(input.executionId)) {
      return {
        ok: false,
        code: 'TERMINAL_QUEUE_FULL',
        error: `Execution "${input.executionId}" is already queued.`,
      };
    }

    const userActive = this.getActiveCount(input.userId);
    const userQueued = this.getQueuedCount(input.userId);

    if (userQueued >= this.maxQueuedPerUser) {
      return {
        ok: false,
        code: 'TERMINAL_QUEUE_FULL',
        error: `Queue limit reached: at most ${this.maxQueuedPerUser} pending execution(s) allowed per user.`,
      };
    }

    if (this.getQueuedCount() >= this.maxGlobalQueued) {
      return {
        ok: false,
        code: 'TERMINAL_QUEUE_FULL',
        error: 'Global terminal execution queue is full. Please retry shortly.',
      };
    }

    // If concurrency is already full AND queue slots are tight, queue up to maxQueuedPerUser;
    // surface helpful code if queue capacity is 0 or exhausted.
    const item: QueuedWorkItem = {
      executionId: input.executionId,
      userId: input.userId,
      run: input.run,
      onCancel: input.onCancel,
      cancelled: false,
    };

    // Note: even when userActive >= maxConcurrentPerUser, queuing is allowed up to maxQueuedPerUser.
    // The runner only promotes items once userActive < maxConcurrentPerUser.
    void userActive;

    this.queue.push(item);
    this.queuedById.set(input.executionId, item);

    queueMicrotask(() => {
      void this.drain();
    });

    return { ok: true };
  }

  cancelQueued(executionId: string): boolean {
    const item = this.queuedById.get(executionId);
    if (!item || item.cancelled) return false;
    item.cancelled = true;
    const idx = this.queue.indexOf(item);
    if (idx >= 0) {
      this.queue.splice(idx, 1);
    }
    this.queuedById.delete(executionId);
    try {
      item.onCancel?.();
    } catch {
      // ignore cancel callback failure
    }
    return true;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0 && this.totalActive < this.maxGlobalConcurrent) {
        const idx = this.queue.findIndex((item) => {
          if (item.cancelled) return true;
          return this.getActiveCount(item.userId) < this.maxConcurrentPerUser;
        });

        if (idx === -1) break;

        const [item] = this.queue.splice(idx, 1);
        if (!item) continue;
        this.queuedById.delete(item.executionId);
        if (item.cancelled) continue;

        this.markActive(item.userId, item.executionId);

        Promise.resolve()
          .then(() => item.run())
          .catch(() => undefined)
          .finally(() => {
            this.releaseActiveSlot(item.userId, item.executionId);
          });
      }
    } finally {
      this.draining = false;
    }
  }

  releaseActiveSlot(userId: string, executionId: string): void {
    const released = this.markInactive(userId, executionId);
    if (released) {
      queueMicrotask(() => {
        void this.drain();
      });
    }
  }

  private markActive(userId: string, executionId: string): void {
    this.totalActive += 1;
    let set = this.activeByUser.get(userId);
    if (!set) {
      set = new Set();
      this.activeByUser.set(userId, set);
    }
    set.add(executionId);
  }

  private markInactive(userId: string, executionId: string): boolean {
    const set = this.activeByUser.get(userId);
    if (set && set.delete(executionId)) {
      this.totalActive = Math.max(0, this.totalActive - 1);
      if (set.size === 0) {
        this.activeByUser.delete(userId);
      }
      return true;
    }
    return false;
  }

  clear(): void {
    for (const item of this.queue.splice(0, this.queue.length)) {
      item.cancelled = true;
      this.queuedById.delete(item.executionId);
      item.onCancel?.();
    }
    this.activeByUser.clear();
    this.totalActive = 0;
  }
}

export const defaultTerminalQueueManager = new TerminalQueueManager();
