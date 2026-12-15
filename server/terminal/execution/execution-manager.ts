import crypto from 'node:crypto';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
} from '@/server/filesystem/types';
import type { ProjectsDataStore } from '@/server/projects/types';
import {
  TERMINAL_FINAL_STATUSES,
  TERMINAL_LIMITS,
  type CreateTerminalExecutionRequest,
  type TerminalActor,
  type TerminalCommandMetadata,
  type TerminalExecutionRecord,
  type TerminalExecutionStatus,
  type TerminalIsolationCapabilities,
  type TerminalOutputStreamKind,
  type TerminalResourceLimits,
} from '../types';
import {
  validateAndResolveCommand,
  TerminalCommandValidationError,
} from '../security/command-validator';
import {
  buildIsolatedExecutionEnv,
  EnvironmentSecurityError,
} from '../security/environment-builder';
import {
  authorizeTerminalExecutionAccess,
  authorizeTerminalExecutionStart,
} from '../security/permissions';
import { WorkspacePathSecurityError } from '../security/workspace-path-validator';
import {
  IsolationUnavailableError,
  resolveDefaultIsolationProvider,
  type IsolationExecutionResult,
  type TerminalIsolationProvider,
} from './isolation-provider';
import {
  defaultTerminalExecutionRegistry,
  TerminalExecutionRegistry,
} from './execution-registry';
import {
  defaultTerminalProcessManager,
  TerminalProcessManager,
} from './process-manager';
import {
  materializeProjectWorkspace,
  WorkspaceMaterializationError,
} from './workspace-materializer';

export class TerminalExecutionError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 500 | 503;
  readonly code: string;

  constructor(
    status: 400 | 403 | 404 | 409 | 413 | 429 | 500 | 503,
    code: string,
    message: string
  ) {
    super(message);
    this.name = 'TerminalExecutionError';
    this.status = status;
    this.code = code;
  }
}

export interface ExecutionStreamSink {
  emitStatus(record: TerminalExecutionRecord): void;
  emitOutput(input: {
    executionId: string;
    status: TerminalExecutionStatus;
    stream: TerminalOutputStreamKind;
    text: string;
  }): { totalBytes: number; truncated: boolean };
  emitComplete(record: TerminalExecutionRecord): void;
}

export interface ExecutionHistorySink {
  recordCompletedExecution(
    record: TerminalExecutionRecord,
    actor: TerminalActor,
    outputPreview: string
  ): Promise<void>;
}

export interface ExecutionQueueCoordinator {
  enqueue(input: {
    executionId: string;
    userId: string;
    run: () => Promise<void>;
    onCancel?: () => void;
  }): { ok: true } | { ok: false; code: 'TERMINAL_QUEUE_FULL' | 'TERMINAL_CONCURRENCY_LIMIT'; error: string };
  cancelQueued(executionId: string): boolean;
  releaseActiveSlot?(userId: string, executionId: string): void;
  onUserSlotAvailable?(userId: string): void;
}

export interface ExecutionResourceMonitor {
  attachExecution(input: {
    executionId: string;
    timeoutMs: number;
    maxOutputBytes: number;
    abortController: AbortController;
  }): {
    recordOutputBytes: (bytes: number) => boolean;
    getFailureReason: () => { status: 'TIMED_OUT' | 'RESOURCE_LIMIT_EXCEEDED'; code: string; reason: string } | null;
    dispose: () => void;
  };
}

export interface TerminalExecutionManagerDeps {
  projectsStore: ProjectsDataStore;
  vfsStore: VfsDataStore;
  storage: VfsContentStorageAdapter;
  isolationProvider?: TerminalIsolationProvider;
  registry?: TerminalExecutionRegistry;
  processManager?: TerminalProcessManager;
  queueCoordinator?: ExecutionQueueCoordinator;
  resourceMonitor?: ExecutionResourceMonitor;
  streamSink?: ExecutionStreamSink;
  historySink?: ExecutionHistorySink;
  baseTempDir?: string;
  killGraceMs?: number;
  nowMs?: () => number;
}

interface QueuedExecutionTask {
  executionId: string;
  actor: TerminalActor;
  command: TerminalCommandMetadata;
  cwd: string;
  resourceLimits: TerminalResourceLimits;
  projectId: string;
  workspaceId: string | null;
  cancelled: boolean;
  promise: Promise<void>;
  resolveCompletion: () => void;
}

function createExecutionId(): string {
  return `exec_${crypto.randomBytes(12).toString('hex')}`;
}

export function assertMandatoryIsolationCapabilities(
  capabilities: TerminalIsolationCapabilities
): void {
  if (!capabilities.available) {
    throw new IsolationUnavailableError(capabilities);
  }
  const missing: string[] = [];
  if (!capabilities.filesystemIsolation) missing.push('filesystemIsolation');
  if (!capabilities.networkIsolation) missing.push('networkIsolation');
  if (!capabilities.cpuLimitEnforced) missing.push('cpuLimitEnforced');
  if (!capabilities.memoryLimitEnforced) missing.push('memoryLimitEnforced');
  if (!capabilities.processCountLimitEnforced) missing.push('processCountLimitEnforced');

  if (missing.length > 0) {
    throw new IsolationUnavailableError(
      {
        ...capabilities,
        available: false,
        reason: `Isolation provider lacks mandatory enforcement capabilities: ${missing.join(', ')}.`,
      },
      `Isolation provider cannot guarantee required limits: ${missing.join(', ')}.`
    );
  }
}

export class TerminalExecutionManager {
  private readonly projectsStore: ProjectsDataStore;
  private readonly vfsStore: VfsDataStore;
  private readonly storage: VfsContentStorageAdapter;
  private readonly isolationProvider: TerminalIsolationProvider;
  private readonly registry: TerminalExecutionRegistry;
  private readonly processManager: TerminalProcessManager;
  private readonly queueCoordinator?: ExecutionQueueCoordinator;
  private readonly resourceMonitor?: ExecutionResourceMonitor;
  private readonly streamSink?: ExecutionStreamSink;
  private readonly historySink?: ExecutionHistorySink;
  private readonly baseTempDir?: string;
  private readonly killGraceMs?: number;
  private readonly nowMs: () => number;

  // Bounded process-local fallback queue when no external QueueManager is injected
  private readonly queuedTasks: QueuedExecutionTask[] = [];
  private readonly completionPromises = new Map<string, Promise<void>>();
  private readonly completionResolvers = new Map<string, () => void>();
  private readonly queuedById = new Map<string, QueuedExecutionTask>();
  private readonly userCancelledIds = new Set<string>();
  private draining = false;

  constructor(deps: TerminalExecutionManagerDeps) {
    this.projectsStore = deps.projectsStore;
    this.vfsStore = deps.vfsStore;
    this.storage = deps.storage;
    this.isolationProvider = deps.isolationProvider ?? resolveDefaultIsolationProvider();
    this.registry = deps.registry ?? defaultTerminalExecutionRegistry;
    this.processManager = deps.processManager ?? defaultTerminalProcessManager;
    this.queueCoordinator = deps.queueCoordinator;
    this.resourceMonitor = deps.resourceMonitor;
    this.streamSink = deps.streamSink;
    this.historySink = deps.historySink;
    this.baseTempDir = deps.baseTempDir;
    this.killGraceMs = deps.killGraceMs;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  async getCapabilities(): Promise<TerminalIsolationCapabilities> {
    return this.isolationProvider.probeCapabilities();
  }

  async startExecution(
    actor: TerminalActor,
    rawInput: CreateTerminalExecutionRequest
  ): Promise<{ execution: TerminalExecutionRecord; created: boolean }> {
    let resolved: ReturnType<typeof validateAndResolveCommand>;
    try {
      resolved = validateAndResolveCommand(rawInput);
    } catch (err) {
      if (
        err instanceof TerminalCommandValidationError ||
        err instanceof WorkspacePathSecurityError
      ) {
        throw new TerminalExecutionError(400, 'TERMINAL_INVALID_COMMAND', err.message);
      }
      throw new TerminalExecutionError(400, 'TERMINAL_INVALID_COMMAND', 'Invalid terminal command.');
    }

    if (rawInput.idempotencyKey) {
      const existing = this.registry.findByIdempotencyKey(
        actor.uid,
        rawInput.projectId,
        rawInput.idempotencyKey
      );
      if (existing) {
        return { execution: existing, created: false };
      }
    }

    const auth = await authorizeTerminalExecutionStart(
      this.projectsStore,
      actor,
      rawInput.projectId
    );
    if (!auth.ok) {
      const mappedCode =
        auth.status === 403 ? 'TERMINAL_EXECUTION_FORBIDDEN' : auth.code;
      throw new TerminalExecutionError(auth.status, mappedCode, auth.error);
    }

    // Probe isolation provider before enqueueing or materializing any workspace
    const capabilities = await this.isolationProvider.probeCapabilities();
    assertMandatoryIsolationCapabilities(capabilities);

    // Check per-user queue limit (Step 6 QueueManager overrides or uses registry count)
    const queuedCount = this.registry.countQueuedForUser(actor.uid);
    if (queuedCount >= TERMINAL_LIMITS.MAX_QUEUED_EXECUTIONS_PER_USER) {
      throw new TerminalExecutionError(
        429,
        'TERMINAL_QUEUE_FULL',
        `User already has ${queuedCount} queued execution(s); maximum allowed is ${TERMINAL_LIMITS.MAX_QUEUED_EXECUTIONS_PER_USER}.`
      );
    }

    const executionId = createExecutionId();
    const createdAtIso = new Date(this.nowMs()).toISOString();

    const resourceLimits: TerminalResourceLimits = {
      timeoutMs: resolved.timeoutMs,
      maxOutputBytes: TERMINAL_LIMITS.MAX_OUTPUT_BYTES,
      maxMemoryBytes: TERMINAL_LIMITS.DEFAULT_MEMORY_LIMIT_BYTES,
      maxCpus: TERMINAL_LIMITS.DEFAULT_CPU_LIMIT,
      maxPids: TERMINAL_LIMITS.DEFAULT_PID_LIMIT,
    };

    const initialRecord: TerminalExecutionRecord = {
      executionId,
      projectId: auth.project.projectId,
      workspaceId: auth.project.workspaceId ?? null,
      userId: actor.uid,
      command: resolved.command,
      cwd: resolved.cwd,
      status: 'QUEUED',
      exitCode: null,
      failureCode: null,
      failureReason: null,
      isolation: capabilities,
      resourceLimits,
      resourceUsage: {
        cpuTimeMs: null,
        peakMemoryBytes: null,
        outputBytes: 0,
        enforcedByProvider: {
          cpu: capabilities.cpuLimitEnforced,
          memory: capabilities.memoryLimitEnforced,
          pids: capabilities.processCountLimitEnforced,
          networkDisabled: capabilities.networkIsolation,
          filesystemConfined: capabilities.filesystemIsolation,
        },
      },
      outputBytes: 0,
      outputTruncated: false,
      createdAt: createdAtIso,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    };

    const registered = this.registry.register(initialRecord, {
      idempotencyKey: rawInput.idempotencyKey ?? null,
    });
    this.streamSink?.emitStatus(registered);

    let resolveCompletion!: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    this.completionPromises.set(executionId, completionPromise);
    this.completionResolvers.set(executionId, resolveCompletion);

    const task: QueuedExecutionTask = {
      executionId,
      actor,
      command: resolved.command,
      cwd: resolved.cwd,
      resourceLimits,
      projectId: auth.project.projectId,
      workspaceId: auth.project.workspaceId ?? null,
      cancelled: false,
      promise: completionPromise,
      resolveCompletion,
    };

    if (this.queueCoordinator) {
      const enqueued = this.queueCoordinator.enqueue({
        executionId,
        userId: actor.uid,
        run: () => this.executeTask(task),
        onCancel: () => {
          task.cancelled = true;
          this.finalizeQueuedCancellation(executionId, 'Execution cancelled while queued.');
          task.resolveCompletion();
        },
      });
      if (!enqueued.ok) {
        // Roll back registry entry on queue rejection
        if (this.registry.getRecord(executionId)?.status === 'QUEUED') {
          this.registry.transition(executionId, 'FAILED', {
            failureCode: enqueued.code,
            failureReason: enqueued.error,
            completedAt: new Date(this.nowMs()).toISOString(),
          });
        }
        resolveCompletion();
        this.completionPromises.delete(executionId);
        this.completionResolvers.delete(executionId);
        throw new TerminalExecutionError(429, enqueued.code, enqueued.error);
      }
    } else {
      this.queuedTasks.push(task);
      this.queuedById.set(executionId, task);
      queueMicrotask(() => {
        void this.drainDefaultQueue();
      });
    }

    return { execution: registered, created: true };
  }

  private async drainDefaultQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queuedTasks.length > 0) {
        // Find next queued task whose owner has < MAX_CONCURRENT_EXECUTIONS_PER_USER active
        const nextIndex = this.queuedTasks.findIndex((task) => {
          if (task.cancelled) return true;
          return (
            this.registry.countActiveForUser(task.actor.uid) <
            TERMINAL_LIMITS.MAX_CONCURRENT_EXECUTIONS_PER_USER
          );
        });

        if (nextIndex === -1) {
          break;
        }

        const [task] = this.queuedTasks.splice(nextIndex, 1);
        this.queuedById.delete(task.executionId);
        if (!task || task.cancelled) {
          task?.resolveCompletion();
          continue;
        }

        void this.executeTask(task).finally(() => {
          queueMicrotask(() => {
            void this.drainDefaultQueue();
          });
        });
      }
    } finally {
      this.draining = false;
    }
  }

  private finalizeQueuedCancellation(executionId: string, reason: string): TerminalExecutionRecord | null {
    const existing = this.registry.getRecord(executionId);
    if (!existing || TERMINAL_FINAL_STATUSES.has(existing.status)) {
      return existing;
    }
    const completedAt = new Date(this.nowMs()).toISOString();
    const updated = this.registry.transition(executionId, 'CANCELLED', {
      exitCode: null,
      failureCode: 'EXECUTION_CANCELLED',
      failureReason: reason,
      completedAt,
      durationMs: 0,
    });
    this.streamSink?.emitComplete(updated);
    this.completionResolvers.get(executionId)?.();
    this.completionResolvers.delete(executionId);
    this.completionPromises.delete(executionId);
    this.userCancelledIds.delete(executionId);
    return updated;
  }

  private async executeTask(task: QueuedExecutionTask): Promise<void> {
    const { executionId, actor, command, cwd, resourceLimits, projectId } = task;
    let outputPreview = '';
    const monitorAbort = new AbortController();
    let monitorHandle: ReturnType<ExecutionResourceMonitor['attachExecution']> | null = null;
    let workspaceCleanup: (() => Promise<void>) | undefined;

    try {
      const current = this.registry.getRecord(executionId);
      if (!current || TERMINAL_FINAL_STATUSES.has(current.status) || task.cancelled) {
        return;
      }

      const startedAtMs = this.nowMs();
      const startedRecord = this.registry.transition(executionId, 'STARTING', {
        startedAt: new Date(startedAtMs).toISOString(),
      });
      this.streamSink?.emitStatus(startedRecord);

      // Re-verify project authorization before workspace materialization
      const freshAuth = await authorizeTerminalExecutionStart(
        this.projectsStore,
        actor,
        projectId
      );
      if (!freshAuth.ok) {
        const failed = this.registry.transition(executionId, 'FAILED', {
          failureCode: freshAuth.status === 403 ? 'TERMINAL_EXECUTION_FORBIDDEN' : freshAuth.code,
          failureReason: freshAuth.error,
          completedAt: new Date(this.nowMs()).toISOString(),
          durationMs: Math.max(0, this.nowMs() - startedAtMs),
        });
        this.streamSink?.emitComplete(failed);
        return;
      }

      const materialized = await materializeProjectWorkspace({
        executionId,
        project: freshAuth.project,
        vfsStore: this.vfsStore,
        storage: this.storage,
        cwdRelative: cwd,
        baseTempDir: this.baseTempDir,
      });
      workspaceCleanup = materialized.cleanup;

      // Re-check cancellation right after materialization
      if (task.cancelled || this.registry.getRecord(executionId)?.status === 'CANCELLED') {
        await workspaceCleanup();
        return;
      }

      const isolatedEnv = buildIsolatedExecutionEnv();
      const runningRecord = this.registry.transition(executionId, 'RUNNING');
      this.streamSink?.emitStatus(runningRecord);

      if (this.resourceMonitor) {
        monitorHandle = this.resourceMonitor.attachExecution({
          executionId,
          timeoutMs: resourceLimits.timeoutMs,
          maxOutputBytes: resourceLimits.maxOutputBytes,
          abortController: monitorAbort,
        });
      }

      const providerResult: IsolationExecutionResult = await this.processManager.startProcess({
        executionId,
        userId: actor.uid,
        provider: this.isolationProvider,
        command,
        workspaceHostDir: materialized.workspaceHostDir,
        cwdRelative: materialized.cwdRelative,
        env: isolatedEnv,
        resourceLimits,
        externalSignal: monitorAbort.signal,
        workspaceCleanup,
        killGraceMs: this.killGraceMs,
        onOutput: (chunk) => {
          const chunkBytes = Buffer.byteLength(chunk.text, 'utf8');
          const allowedByMonitor = monitorHandle
            ? monitorHandle.recordOutputBytes(chunkBytes)
            : true;

          if (!allowedByMonitor) {
            this.registry.updateOutputStats(executionId, {
              outputBytes: this.registry.getRecord(executionId)?.outputBytes ?? 0,
              outputTruncated: true,
            });
            return;
          }

          if (this.streamSink) {
            const emitted = this.streamSink.emitOutput({
              executionId,
              status: 'RUNNING',
              stream: chunk.stream,
              text: chunk.text,
            });
            this.registry.updateOutputStats(executionId, {
              outputBytes: emitted.totalBytes,
              outputTruncated: emitted.truncated,
            });
          } else {
            const cur = this.registry.getRecord(executionId);
            const nextBytes = (cur?.outputBytes ?? 0) + chunkBytes;
            const capped = nextBytes > resourceLimits.maxOutputBytes;
            this.registry.updateOutputStats(executionId, {
              outputBytes: Math.min(nextBytes, resourceLimits.maxOutputBytes),
              outputTruncated: capped || (cur?.outputTruncated ?? false),
            });
          }

          if (outputPreview.length < TERMINAL_LIMITS.MAX_HISTORY_OUTPUT_PREVIEW_BYTES) {
            outputPreview += chunk.text.slice(
              0,
              TERMINAL_LIMITS.MAX_HISTORY_OUTPUT_PREVIEW_BYTES - outputPreview.length
            );
          }
        },
      });

      const monitorOverride = monitorHandle?.getFailureReason();
      let finalStatus: TerminalExecutionStatus = providerResult.status;
      let failureCode = providerResult.failureCode;
      let failureReason = providerResult.failureReason;

      if (this.userCancelledIds.has(executionId)) {
        finalStatus = 'CANCELLED';
        failureCode = 'EXECUTION_CANCELLED';
        failureReason = failureReason ?? 'Execution cancelled by user.';
      } else if (monitorOverride) {
        finalStatus = monitorOverride.status;
        failureCode = monitorOverride.code;
        failureReason = monitorOverride.reason;
      }

      const completedAtMs = this.nowMs();
      const latestRecord = this.registry.getRecord(executionId);
      if (latestRecord && !TERMINAL_FINAL_STATUSES.has(latestRecord.status)) {
        const totalOutputBytes = Math.max(
          latestRecord.outputBytes,
          providerResult.stdoutBytes + providerResult.stderrBytes
        );
        const finalized = this.registry.transition(executionId, finalStatus, {
          exitCode: providerResult.exitCode,
          failureCode,
          failureReason,
          outputBytes: Math.min(totalOutputBytes, resourceLimits.maxOutputBytes),
          outputTruncated: latestRecord.outputTruncated || providerResult.truncated,
          completedAt: new Date(completedAtMs).toISOString(),
          durationMs: Math.max(providerResult.durationMs, completedAtMs - startedAtMs),
          resourceUsage: {
            cpuTimeMs: providerResult.cpuTimeMs,
            peakMemoryBytes: providerResult.peakMemoryBytes,
            outputBytes: Math.min(totalOutputBytes, resourceLimits.maxOutputBytes),
          },
        });
        this.streamSink?.emitComplete(finalized);
        await this.historySink
          ?.recordCompletedExecution(finalized, actor, outputPreview)
          .catch(() => undefined);
      }
    } catch (err) {
      const current = this.registry.getRecord(executionId);
      if (current && !TERMINAL_FINAL_STATUSES.has(current.status)) {
        let code = 'TERMINAL_EXECUTION_FAILED';
        let message = err instanceof Error ? err.message : 'Terminal execution failed.';
        if (err instanceof IsolationUnavailableError) {
          code = err.code;
          message = err.message;
        } else if (
          err instanceof WorkspaceMaterializationError ||
          err instanceof WorkspacePathSecurityError ||
          err instanceof EnvironmentSecurityError
        ) {
          code = err.code;
          message = err.message;
        }
        const failed = this.registry.transition(executionId, 'FAILED', {
          exitCode: null,
          failureCode: code,
          failureReason: message,
          completedAt: new Date(this.nowMs()).toISOString(),
          durationMs: current.startedAt
            ? Math.max(0, this.nowMs() - Date.parse(current.startedAt))
            : 0,
        });
        this.streamSink?.emitComplete(failed);
        await this.historySink
          ?.recordCompletedExecution(failed, actor, outputPreview)
          .catch(() => undefined);
      }
    } finally {
      monitorHandle?.dispose();
      await workspaceCleanup?.().catch(() => undefined);
      this.userCancelledIds.delete(executionId);
      this.queueCoordinator?.releaseActiveSlot?.(actor.uid, executionId);
      this.completionResolvers.get(executionId)?.();
      this.completionResolvers.delete(executionId);
      this.completionPromises.delete(executionId);
    }
  }

  async getExecution(
    actor: TerminalActor,
    executionId: string
  ): Promise<TerminalExecutionRecord> {
    const entry = this.registry.getEntry(executionId);
    if (!entry) {
      throw new TerminalExecutionError(
        404,
        'TERMINAL_EXECUTION_NOT_FOUND',
        `Terminal execution "${executionId}" was not found.`
      );
    }

    const auth = await authorizeTerminalExecutionAccess(
      this.projectsStore,
      actor,
      entry.record,
      'READ'
    );
    if (!auth.ok) {
      throw new TerminalExecutionError(
        auth.status,
        auth.status === 403 ? 'TERMINAL_EXECUTION_FORBIDDEN' : auth.code,
        auth.error
      );
    }

    return entry.record;
  }

  async cancelExecution(
    actor: TerminalActor,
    executionId: string,
    reason = 'Execution cancelled by user.'
  ): Promise<{ execution: TerminalExecutionRecord; alreadyTerminal: boolean }> {
    const entry = this.registry.getEntry(executionId);
    if (!entry) {
      throw new TerminalExecutionError(
        404,
        'TERMINAL_EXECUTION_NOT_FOUND',
        `Terminal execution "${executionId}" was not found.`
      );
    }

    const auth = await authorizeTerminalExecutionAccess(
      this.projectsStore,
      actor,
      entry.record,
      'CANCEL'
    );
    if (!auth.ok) {
      throw new TerminalExecutionError(
        auth.status,
        auth.status === 403 ? 'TERMINAL_EXECUTION_FORBIDDEN' : auth.code,
        auth.error
      );
    }

    if (TERMINAL_FINAL_STATUSES.has(entry.record.status)) {
      return { execution: entry.record, alreadyTerminal: true };
    }

    this.userCancelledIds.add(executionId);

    // Case 1: Queued task not yet started
    const queuedTask = this.queuedById.get(executionId);
    if (queuedTask) {
      queuedTask.cancelled = true;
      const idx = this.queuedTasks.indexOf(queuedTask);
      if (idx >= 0) this.queuedTasks.splice(idx, 1);
      this.queuedById.delete(executionId);
      const updated = this.finalizeQueuedCancellation(executionId, reason)!;
      return { execution: updated, alreadyTerminal: false };
    }

    if (this.queueCoordinator?.cancelQueued(executionId)) {
      const updated = this.finalizeQueuedCancellation(executionId, reason)!;
      return { execution: updated, alreadyTerminal: false };
    }

    // Case 2: Running or starting process
    if (this.processManager.hasActiveProcess(executionId)) {
      await this.processManager.cancelProcess(executionId, reason);
      await this.waitForExecution(executionId);
      const finalRecord = this.registry.getRecord(executionId);
      if (finalRecord) {
        return { execution: finalRecord, alreadyTerminal: false };
      }
    }

    // Case 3: Starting (between STARTING and startProcess)
    const latest = this.registry.getRecord(executionId);
    if (latest && !TERMINAL_FINAL_STATUSES.has(latest.status)) {
      const updated = this.finalizeQueuedCancellation(executionId, reason)!;
      return { execution: updated, alreadyTerminal: false };
    }

    return {
      execution: latest ?? entry.record,
      alreadyTerminal: true,
    };
  }

  async waitForExecution(executionId: string): Promise<TerminalExecutionRecord | null> {
    const promise = this.completionPromises.get(executionId);
    if (promise) {
      await promise;
    }
    return this.registry.getRecord(executionId);
  }

  async shutdown(): Promise<void> {
    for (const task of this.queuedTasks.splice(0, this.queuedTasks.length)) {
      task.cancelled = true;
      this.queuedById.delete(task.executionId);
      this.finalizeQueuedCancellation(task.executionId, 'Terminal engine shutting down.');
    }
    await this.processManager.cancelAll('Terminal engine shutting down.');
  }
}
