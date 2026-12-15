import type { ProjectsDataStore } from '@/server/projects/types';
import {
  TERMINAL_FINAL_STATUSES,
  type TerminalActor,
  type TerminalExecutionRecord,
} from './types';
import { authorizeTerminalExecutionAccess } from './security/permissions';
import {
  defaultTerminalOutputStreamService,
  formatSseEventFrame,
  mapTerminalStatusToSseEvent,
  SubscriberLimitExceededError,
  type StoredExecutionStreamEvent,
  type TerminalOutputStreamService,
} from './output-stream.service';

export class TerminalStreamSessionError extends Error {
  readonly status: 403 | 404 | 429;
  readonly code: string;

  constructor(status: 403 | 404 | 429, code: string, message: string) {
    super(message);
    this.name = 'TerminalStreamSessionError';
    this.status = status;
    this.code = code;
  }
}

export interface StreamSessionManagerOptions {
  outputStream?: TerminalOutputStreamService;
  maxStreamsPerUser?: number;
  maxGlobalStreams?: number;
  heartbeatIntervalMs?: number;
  nowMs?: () => number;
}

export function resolveStreamReplayCursor(options: {
  afterSeqQuery?: number | null;
  lastEventIdHeader?: string | null;
}): number {
  if (
    typeof options.afterSeqQuery === 'number' &&
    Number.isInteger(options.afterSeqQuery) &&
    options.afterSeqQuery >= 0
  ) {
    return options.afterSeqQuery;
  }

  if (options.lastEventIdHeader) {
    const parsed = Number.parseInt(options.lastEventIdHeader.trim(), 10);
    if (Number.isInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }

  return 0;
}

export class TerminalStreamSessionManager {
  private readonly outputStream: TerminalOutputStreamService;
  private readonly maxStreamsPerUser: number;
  private readonly maxGlobalStreams: number;
  private readonly heartbeatIntervalMs: number;
  private readonly nowMs: () => number;

  private readonly activeStreamsByUser = new Map<string, Set<string>>();
  private totalActiveStreams = 0;
  private sessionSeq = 0;

  constructor(options: StreamSessionManagerOptions = {}) {
    this.outputStream = options.outputStream ?? defaultTerminalOutputStreamService;
    this.maxStreamsPerUser = Math.max(1, options.maxStreamsPerUser ?? 10);
    this.maxGlobalStreams = Math.max(5, options.maxGlobalStreams ?? 200);
    this.heartbeatIntervalMs = Math.max(500, options.heartbeatIntervalMs ?? 15_000);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  getActiveSessionCount(userId?: string): number {
    if (userId) {
      return this.activeStreamsByUser.get(userId)?.size ?? 0;
    }
    return this.totalActiveStreams;
  }

  async openExecutionStream(input: {
    actor: TerminalActor;
    projectsStore: ProjectsDataStore;
    execution: TerminalExecutionRecord;
    afterSeq?: number;
    signal?: AbortSignal;
    heartbeatIntervalMs?: number;
  }): Promise<{ stream: ReadableStream<Uint8Array>; sessionId: string }> {
    const auth = await authorizeTerminalExecutionAccess(
      input.projectsStore,
      input.actor,
      input.execution,
      'READ'
    );
    if (!auth.ok) {
      throw new TerminalStreamSessionError(
        auth.status === 409 ? 403 : auth.status,
        auth.status === 403 ? 'TERMINAL_EXECUTION_FORBIDDEN' : auth.code,
        auth.error
      );
    }

    const userSessions = this.activeStreamsByUser.get(input.actor.uid);
    if ((userSessions?.size ?? 0) >= this.maxStreamsPerUser) {
      throw new TerminalStreamSessionError(
        429,
        'TERMINAL_STREAM_USER_LIMIT_EXCEEDED',
        `Too many active terminal SSE connections (${this.maxStreamsPerUser} max per user).`
      );
    }
    if (this.totalActiveStreams >= this.maxGlobalStreams) {
      throw new TerminalStreamSessionError(
        429,
        'TERMINAL_STREAM_CAPACITY_EXCEEDED',
        'Server terminal stream capacity reached; close unused terminal tabs and retry.'
      );
    }

    const sessionId = `stream_${++this.sessionSeq}_${input.execution.executionId}`;
    this.totalActiveStreams += 1;
    if (userSessions) {
      userSessions.add(sessionId);
    } else {
      this.activeStreamsByUser.set(input.actor.uid, new Set([sessionId]));
    }

    const encoder = new TextEncoder();
    const afterSeq = Math.max(0, Math.floor(input.afterSeq ?? 0));
    const heartbeatMs = Math.max(100, input.heartbeatIntervalMs ?? this.heartbeatIntervalMs);
    const outputStream = this.outputStream;
    const execution = input.execution;

    let cleanedUp = false;
    let unsubscribeFn: (() => void) | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (unsubscribeFn) {
        unsubscribeFn();
        unsubscribeFn = null;
      }
      if (input.signal) {
        input.signal.removeEventListener('abort', onAbort);
      }
      const set = this.activeStreamsByUser.get(input.actor.uid);
      if (set) {
        set.delete(sessionId);
        if (set.size === 0) {
          this.activeStreamsByUser.delete(input.actor.uid);
        }
      }
      this.totalActiveStreams = Math.max(0, this.totalActiveStreams - 1);
    };

    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

    const closeStream = () => {
      cleanup();
      if (controllerRef) {
        try {
          controllerRef.close();
        } catch {
          // Already closed
        }
        controllerRef = null;
      }
    };

    const onAbort = () => {
      closeStream();
    };

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controllerRef = controller;

        if (input.signal?.aborted) {
          closeStream();
          return;
        }
        input.signal?.addEventListener('abort', onAbort, { once: true });

        const enqueueEvent = (evt: StoredExecutionStreamEvent) => {
          if (cleanedUp || !controllerRef) return;
          try {
            controllerRef.enqueue(encoder.encode(formatSseEventFrame(evt)));
            if (outputStream.isTerminalEvent(evt)) {
              closeStream();
            }
          } catch {
            closeStream();
          }
        };

        try {
          const sub = outputStream.subscribe(execution.executionId, enqueueEvent, {
            afterSeq,
            ownerUid: execution.userId,
            initialStatus: execution.status,
          });
          unsubscribeFn = sub.unsubscribe;

          if (sub.completed) {
            closeStream();
            return;
          }

          // If execution already terminated before stream buffer saw it, emit terminal synthesis
          if (TERMINAL_FINAL_STATUSES.has(execution.status)) {
            const synthetic: StoredExecutionStreamEvent = {
              seq: Math.max(afterSeq + 1, 1),
              event: mapTerminalStatusToSseEvent(execution.status),
              executionId: execution.executionId,
              status: execution.status,
              exitCode: execution.exitCode,
              failureCode: execution.failureCode,
              failureReason: execution.failureReason,
              outputTruncated: execution.outputTruncated,
              timestamp: execution.completedAt ?? new Date(this.nowMs()).toISOString(),
            };
            enqueueEvent(synthetic);
            return;
          }

          heartbeatTimer = setInterval(() => {
            if (cleanedUp || !controllerRef) return;
            try {
              const heartbeatPayload = {
                event: 'execution.heartbeat',
                executionId: execution.executionId,
                status: execution.status,
                timestamp: new Date(this.nowMs()).toISOString(),
              };
              controllerRef.enqueue(
                encoder.encode(
                  `event: execution.heartbeat\ndata: ${JSON.stringify(heartbeatPayload)}\n\n`
                )
              );
            } catch {
              closeStream();
            }
          }, heartbeatMs);
          if (typeof heartbeatTimer.unref === 'function') {
            heartbeatTimer.unref();
          }
        } catch (err) {
          cleanup();
          if (err instanceof SubscriberLimitExceededError) {
            controller.error(
              new TerminalStreamSessionError(429, err.code, err.message)
            );
            return;
          }
          controller.error(err);
        }
      },
      cancel: () => {
        cleanup();
      },
    });

    return { stream, sessionId };
  }
}

export const defaultTerminalStreamSessionManager = new TerminalStreamSessionManager();
