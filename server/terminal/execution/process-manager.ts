import {
  type IsolationExecutionResult,
  type IsolationOutputChunkEvent,
  IsolationUnavailableError,
  type TerminalIsolationProvider,
} from './isolation-provider';
import type { TerminalCommandMetadata, TerminalResourceLimits } from '../types';

export interface StartManagedProcessInput {
  executionId: string;
  userId: string;
  provider: TerminalIsolationProvider;
  command: TerminalCommandMetadata;
  workspaceHostDir: string;
  cwdRelative: string;
  env: Readonly<Record<string, string>>;
  resourceLimits: TerminalResourceLimits;
  externalSignal?: AbortSignal;
  onOutput?: (chunk: IsolationOutputChunkEvent) => void;
  workspaceCleanup?: () => Promise<void>;
  killGraceMs?: number;
}

export interface ManagedProcessCancelResult {
  found: boolean;
  alreadyCancelled: boolean;
  settled: boolean;
}

interface ActiveManagedProcess {
  executionId: string;
  userId: string;
  abortController: AbortController;
  cancelRequested: boolean;
  cancelReason: string | null;
  killGraceMs: number;
  settled: boolean;
  promise: Promise<IsolationExecutionResult>;
  forceResolveCancelled?: (result: IsolationExecutionResult) => void;
}

const DEFAULT_KILL_GRACE_MS = 2_500;

export class TerminalProcessManager {
  private readonly active = new Map<string, ActiveManagedProcess>();
  private readonly cleanupHooks = new Map<string, () => Promise<void>>();

  hasActiveProcess(executionId: string): boolean {
    return this.active.has(executionId);
  }

  getActiveCount(): number {
    return this.active.size;
  }

  listActiveExecutionIds(): string[] {
    return Array.from(this.active.keys());
  }

  startProcess(input: StartManagedProcessInput): Promise<IsolationExecutionResult> {
    if (this.active.has(input.executionId)) {
      throw new Error(`Process for execution "${input.executionId}" is already active.`);
    }

    const abortController = new AbortController();
    const startedAtMs = Date.now();
    const killGraceMs = Math.max(50, input.killGraceMs ?? DEFAULT_KILL_GRACE_MS);

    if (input.workspaceCleanup) {
      this.cleanupHooks.set(input.executionId, input.workspaceCleanup);
    }

    const onExternalAbort = () => {
      if (!abortController.signal.aborted) {
        abortController.abort(input.externalSignal?.reason);
      }
    };

    if (input.externalSignal) {
      if (input.externalSignal.aborted) {
        onExternalAbort();
      } else {
        input.externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const record: ActiveManagedProcess = {
      executionId: input.executionId,
      userId: input.userId,
      abortController,
      cancelRequested: false,
      cancelReason: null,
      killGraceMs,
      settled: false,
      promise: Promise.resolve({} as IsolationExecutionResult),
    };

    const runPromise = new Promise<IsolationExecutionResult>((resolve, reject) => {
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const finish = (outcome: { type: 'resolve'; value: IsolationExecutionResult } | { type: 'reject'; error: unknown }) => {
        if (record.settled) return;
        record.settled = true;
        if (input.externalSignal) {
          input.externalSignal.removeEventListener('abort', onExternalAbort);
        }
        this.active.delete(input.executionId);

        const cleanup = this.cleanupHooks.get(input.executionId);
        this.cleanupHooks.delete(input.executionId);

        Promise.resolve(cleanup ? cleanup() : undefined)
          .catch(() => undefined)
          .finally(() => {
            if (outcome.type === 'resolve') {
              resolve(outcome.value);
            } else {
              reject(outcome.error);
            }
          });
      };

      record.forceResolveCancelled = (result) => {
        finish({ type: 'resolve', value: result });
      };

      void input.provider
        .execute({
          executionId: input.executionId,
          command: input.command,
          workspaceHostDir: input.workspaceHostDir,
          cwdRelative: input.cwdRelative,
          env: input.env,
          resourceLimits: input.resourceLimits,
          signal: abortController.signal,
          onOutput: (chunk) => {
            const bytes = Buffer.byteLength(chunk.text, 'utf8');
            if (chunk.stream === 'stdout') stdoutBytes += bytes;
            if (chunk.stream === 'stderr') stderrBytes += bytes;
            input.onOutput?.(chunk);
          },
        })
        .then((res) => {
          finish({ type: 'resolve', value: res });
        })
        .catch((err) => {
          if (err instanceof IsolationUnavailableError) {
            finish({ type: 'reject', error: err });
            return;
          }

          if (record.cancelRequested || abortController.signal.aborted) {
            const abortReason =
              record.cancelReason ??
              (typeof abortController.signal.reason === 'string'
                ? abortController.signal.reason
                : 'Execution cancelled.');
            finish({
              type: 'resolve',
              value: {
                ok: false,
                status: 'CANCELLED',
                exitCode: null,
                failureCode: 'EXECUTION_CANCELLED',
                failureReason: abortReason,
                stdoutBytes,
                stderrBytes,
                truncated: false,
                cpuTimeMs: null,
                peakMemoryBytes: null,
                durationMs: Math.max(1, Date.now() - startedAtMs),
              },
            });
            return;
          }

          // Unexpected worker crash: resolve safely into FAILED rather than crashing host
          finish({
            type: 'resolve',
            value: {
              ok: false,
              status: 'FAILED',
              exitCode: null,
              failureCode: 'WORKER_CRASH',
              failureReason:
                err instanceof Error
                  ? `Isolated worker failed unexpectedly: ${err.message}`
                  : 'Isolated worker failed unexpectedly.',
              stdoutBytes,
              stderrBytes,
              truncated: false,
              cpuTimeMs: null,
              peakMemoryBytes: null,
              durationMs: Math.max(1, Date.now() - startedAtMs),
            },
          });
        });
    });

    record.promise = runPromise;
    this.active.set(input.executionId, record);
    return runPromise;
  }

  async cancelProcess(
    executionId: string,
    reason = 'Execution cancelled by user.'
  ): Promise<ManagedProcessCancelResult> {
    const record = this.active.get(executionId);
    if (!record) {
      return { found: false, alreadyCancelled: false, settled: true };
    }

    if (record.cancelRequested) {
      await record.promise.catch(() => undefined);
      return { found: true, alreadyCancelled: true, settled: true };
    }

    record.cancelRequested = true;
    record.cancelReason = reason;
    if (!record.abortController.signal.aborted) {
      record.abortController.abort(reason);
    }

    // Grace deadline prevents a hung sandbox provider from stalling termination
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const gracePromise = new Promise<'grace_timeout'>((resolve) => {
      graceTimer = setTimeout(() => resolve('grace_timeout'), record.killGraceMs);
    });

    const race = await Promise.race([
      record.promise.then(() => 'settled' as const).catch(() => 'settled' as const),
      gracePromise,
    ]);
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }

    if (race === 'grace_timeout' && !record.settled) {
      record.forceResolveCancelled?.({
        ok: false,
        status: 'CANCELLED',
        exitCode: null,
        failureCode: 'EXECUTION_CANCEL_FORCED',
        failureReason: `${reason} (forced cleanup after termination grace timeout)`,
        stdoutBytes: 0,
        stderrBytes: 0,
        truncated: false,
        cpuTimeMs: null,
        peakMemoryBytes: null,
        durationMs: record.killGraceMs,
      });
    }

    return { found: true, alreadyCancelled: false, settled: true };
  }

  async cancelAll(reason = 'Server shutting down terminal workers.'): Promise<number> {
    const ids = Array.from(this.active.keys());
    await Promise.all(ids.map((id) => this.cancelProcess(id, reason)));
    return ids.length;
  }
}

export const defaultTerminalProcessManager = new TerminalProcessManager();
