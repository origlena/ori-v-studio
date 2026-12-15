import {
  TERMINAL_FINAL_STATUSES,
  TERMINAL_LIMITS,
  type TerminalExecutionRecord,
  type TerminalExecutionStatus,
  type TerminalOutputChunk,
  type TerminalOutputStreamKind,
} from './types';
import type { ExecutionStreamSink } from './execution/execution-manager';

export type SseTerminalEventName =
  | 'execution.started'
  | 'execution.stdout'
  | 'execution.stderr'
  | 'execution.completed'
  | 'execution.failed'
  | 'execution.cancelled'
  | 'execution.timed_out'
  | 'execution.resource_limit_exceeded'
  | 'execution.heartbeat';

export interface StoredExecutionStreamEvent {
  seq: number;
  event: SseTerminalEventName;
  executionId: string;
  status: TerminalExecutionStatus;
  chunk?: TerminalOutputChunk;
  exitCode?: number | null;
  failureCode?: string | null;
  failureReason?: string | null;
  outputTruncated?: boolean;
  timestamp: string;
}

export interface OutputStreamServiceOptions {
  maxOutputBytes?: number;
  maxChunksPerExecution?: number;
  maxBufferedExecutions?: number;
  maxSubscribersPerExecution?: number;
  completedTtlMs?: number;
  nowMs?: () => number;
}

export class SubscriberLimitExceededError extends Error {
  readonly status = 429 as const;
  readonly code = 'TERMINAL_STREAM_SUBSCRIBER_LIMIT' as const;

  constructor(executionId: string) {
    super(`Maximum concurrent stream subscribers reached for execution "${executionId}".`);
    this.name = 'SubscriberLimitExceededError';
  }
}

interface ExecutionBufferState {
  executionId: string;
  ownerUid: string;
  lastStatus: TerminalExecutionStatus;
  events: StoredExecutionStreamEvent[];
  nextSeq: number;
  outputBytes: number;
  outputChunkCount: number;
  outputTruncated: boolean;
  truncationNotified: boolean;
  completed: boolean;
  createdAtMs: number;
  completedAtMs: number | null;
  subscribers: Set<(event: StoredExecutionStreamEvent) => void>;
}

export function mapTerminalStatusToSseEvent(
  status: TerminalExecutionStatus
): SseTerminalEventName {
  switch (status) {
    case 'COMPLETED':
      return 'execution.completed';
    case 'FAILED':
      return 'execution.failed';
    case 'CANCELLED':
      return 'execution.cancelled';
    case 'TIMED_OUT':
      return 'execution.timed_out';
    case 'RESOURCE_LIMIT_EXCEEDED':
      return 'execution.resource_limit_exceeded';
    default:
      return 'execution.started';
  }
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let sliced = buf.subarray(0, maxBytes).toString('utf8');
  // Trim trailing U+FFFD replacement char if multi-byte boundary was split
  while (sliced.endsWith('\uFFFD') && sliced.length > 0) {
    sliced = sliced.slice(0, -1);
  }
  return sliced;
}

export function formatSseEventFrame(event: StoredExecutionStreamEvent): string {
  return `id: ${event.seq}\nevent: ${event.event}\ndata: ${JSON.stringify(event)}\n\n`;
}

export class TerminalOutputStreamService implements ExecutionStreamSink {
  private readonly buffers = new Map<string, ExecutionBufferState>();
  private readonly maxOutputBytes: number;
  private readonly maxChunksPerExecution: number;
  private readonly maxBufferedExecutions: number;
  private readonly maxSubscribersPerExecution: number;
  private readonly completedTtlMs: number;
  private readonly nowMs: () => number;

  constructor(options: OutputStreamServiceOptions = {}) {
    this.maxOutputBytes = Math.max(256, options.maxOutputBytes ?? TERMINAL_LIMITS.MAX_OUTPUT_BYTES);
    this.maxChunksPerExecution = Math.max(
      16,
      options.maxChunksPerExecution ?? TERMINAL_LIMITS.MAX_OUTPUT_CHUNKS_PER_EXECUTION
    );
    this.maxBufferedExecutions = Math.max(
      10,
      options.maxBufferedExecutions ?? TERMINAL_LIMITS.MAX_IN_MEMORY_EXECUTIONS
    );
    this.maxSubscribersPerExecution = Math.max(1, options.maxSubscribersPerExecution ?? 16);
    this.completedTtlMs = Math.max(1_000, options.completedTtlMs ?? 30 * 60 * 1000);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private getOrCreateBuffer(
    executionId: string,
    ownerUid = '',
    status: TerminalExecutionStatus = 'QUEUED'
  ): ExecutionBufferState {
    const now = this.nowMs();
    this.pruneExpired(now);

    const existing = this.buffers.get(executionId);
    if (existing) {
      if (ownerUid && !existing.ownerUid) {
        existing.ownerUid = ownerUid;
      }
      return existing;
    }

    this.evictIfFull();

    const created: ExecutionBufferState = {
      executionId,
      ownerUid,
      lastStatus: status,
      events: [],
      nextSeq: 1,
      outputBytes: 0,
      outputChunkCount: 0,
      outputTruncated: false,
      truncationNotified: false,
      completed: false,
      createdAtMs: now,
      completedAtMs: null,
      subscribers: new Set(),
    };

    this.buffers.set(executionId, created);
    return created;
  }

  private pushEvent(
    buffer: ExecutionBufferState,
    partial: Omit<StoredExecutionStreamEvent, 'seq' | 'executionId' | 'timestamp'> & {
      timestamp?: string;
    }
  ): StoredExecutionStreamEvent {
    const evt: StoredExecutionStreamEvent = {
      seq: buffer.nextSeq++,
      executionId: buffer.executionId,
      timestamp: partial.timestamp ?? new Date(this.nowMs()).toISOString(),
      event: partial.event,
      status: partial.status,
      ...(partial.chunk ? { chunk: partial.chunk } : {}),
      ...(partial.exitCode !== undefined ? { exitCode: partial.exitCode } : {}),
      ...(partial.failureCode !== undefined ? { failureCode: partial.failureCode } : {}),
      ...(partial.failureReason !== undefined ? { failureReason: partial.failureReason } : {}),
      ...(partial.outputTruncated !== undefined ? { outputTruncated: partial.outputTruncated } : {}),
    };

    buffer.events.push(evt);
    // Keep total event array bounded even when system/status events accumulate
    const hardEventCap = this.maxChunksPerExecution + 64;
    if (buffer.events.length > hardEventCap) {
      buffer.events.splice(0, buffer.events.length - hardEventCap);
    }

    for (const listener of Array.from(buffer.subscribers)) {
      try {
        listener(evt);
      } catch {
        buffer.subscribers.delete(listener);
      }
    }

    return evt;
  }

  emitStatus(record: TerminalExecutionRecord): void {
    const buffer = this.getOrCreateBuffer(record.executionId, record.userId, record.status);
    buffer.lastStatus = record.status;

    if (record.status === 'RUNNING') {
      this.pushEvent(buffer, {
        event: 'execution.started',
        status: record.status,
        timestamp: record.startedAt ?? new Date(this.nowMs()).toISOString(),
      });
    }
  }

  emitOutput(input: {
    executionId: string;
    status: TerminalExecutionStatus;
    stream: TerminalOutputStreamKind;
    text: string;
  }): { totalBytes: number; truncated: boolean } {
    const buffer = this.getOrCreateBuffer(input.executionId, '', input.status);
    buffer.lastStatus = input.status;

    if (buffer.completed || !input.text) {
      return { totalBytes: buffer.outputBytes, truncated: buffer.outputTruncated };
    }

    if (
      buffer.outputTruncated ||
      buffer.outputBytes >= this.maxOutputBytes ||
      buffer.outputChunkCount >= this.maxChunksPerExecution
    ) {
      buffer.outputTruncated = true;
      return { totalBytes: buffer.outputBytes, truncated: true };
    }

    const remainingBytes = this.maxOutputBytes - buffer.outputBytes;
    const rawBytes = Buffer.byteLength(input.text, 'utf8');
    let acceptedText = input.text;
    let didTruncate = false;

    if (rawBytes > remainingBytes) {
      acceptedText = truncateUtf8ToBytes(input.text, remainingBytes);
      didTruncate = true;
    }

    if (acceptedText.length > 0) {
      const acceptedBytes = Buffer.byteLength(acceptedText, 'utf8');
      const seq = buffer.nextSeq;
      const chunk: TerminalOutputChunk = {
        seq,
        stream: input.stream,
        data: acceptedText,
        byteLength: acceptedBytes,
        timestamp: new Date(this.nowMs()).toISOString(),
      };
      buffer.outputBytes += acceptedBytes;
      buffer.outputChunkCount += 1;

      this.pushEvent(buffer, {
        event: input.stream === 'stderr' ? 'execution.stderr' : 'execution.stdout',
        status: input.status,
        chunk,
        outputTruncated: didTruncate || buffer.outputTruncated,
        timestamp: chunk.timestamp,
      });
    }

    if (
      didTruncate ||
      buffer.outputBytes >= this.maxOutputBytes ||
      buffer.outputChunkCount >= this.maxChunksPerExecution
    ) {
      buffer.outputTruncated = true;
      if (!buffer.truncationNotified) {
        buffer.truncationNotified = true;
        const noticeText = `\n[output truncated at ${this.maxOutputBytes} byte buffer limit]\n`;
        const noticeChunk: TerminalOutputChunk = {
          seq: buffer.nextSeq,
          stream: 'system',
          data: noticeText,
          byteLength: Buffer.byteLength(noticeText, 'utf8'),
          timestamp: new Date(this.nowMs()).toISOString(),
        };
        this.pushEvent(buffer, {
          event: 'execution.stderr',
          status: input.status,
          chunk: noticeChunk,
          outputTruncated: true,
          timestamp: noticeChunk.timestamp,
        });
      }
    }

    return {
      totalBytes: buffer.outputBytes,
      truncated: buffer.outputTruncated,
    };
  }

  emitComplete(record: TerminalExecutionRecord): void {
    const buffer = this.getOrCreateBuffer(record.executionId, record.userId, record.status);
    if (buffer.completed) return;

    buffer.lastStatus = record.status;
    buffer.completed = true;
    buffer.completedAtMs = this.nowMs();
    buffer.outputTruncated = buffer.outputTruncated || record.outputTruncated;

    const eventName = mapTerminalStatusToSseEvent(record.status);
    this.pushEvent(buffer, {
      event: eventName,
      status: record.status,
      exitCode: record.exitCode,
      failureCode: record.failureCode,
      failureReason: record.failureReason,
      outputTruncated: buffer.outputTruncated,
      timestamp: record.completedAt ?? new Date(this.nowMs()).toISOString(),
    });
  }

  getEventsAfter(executionId: string, afterSeq = 0): StoredExecutionStreamEvent[] {
    const buffer = this.buffers.get(executionId);
    if (!buffer) return [];
    const safeCursor = Math.max(0, Math.floor(afterSeq));
    return buffer.events
      .filter((evt) => evt.seq > safeCursor)
      .map((evt) => ({
        ...evt,
        ...(evt.chunk ? { chunk: { ...evt.chunk } } : {}),
      }));
  }

  getSnapshot(executionId: string): {
    outputBytes: number;
    outputTruncated: boolean;
    completed: boolean;
    lastSeq: number;
    subscriberCount: number;
    combinedOutputText: string;
  } | null {
    const buffer = this.buffers.get(executionId);
    if (!buffer) return null;
    const combinedOutputText = buffer.events
      .filter((e) => e.chunk !== undefined)
      .map((e) => e.chunk!.data)
      .join('');
    return {
      outputBytes: buffer.outputBytes,
      outputTruncated: buffer.outputTruncated,
      completed: buffer.completed,
      lastSeq: buffer.nextSeq - 1,
      subscriberCount: buffer.subscribers.size,
      combinedOutputText,
    };
  }

  subscribe(
    executionId: string,
    listener: (event: StoredExecutionStreamEvent) => void,
    options?: {
      afterSeq?: number;
      ownerUid?: string;
      initialStatus?: TerminalExecutionStatus;
    }
  ): { unsubscribe: () => void; completed: boolean } {
    const buffer = this.getOrCreateBuffer(
      executionId,
      options?.ownerUid ?? '',
      options?.initialStatus ?? 'QUEUED'
    );

    if (buffer.subscribers.size >= this.maxSubscribersPerExecution) {
      throw new SubscriberLimitExceededError(executionId);
    }

    let lastDeliveredSeq = Math.max(0, Math.floor(options?.afterSeq ?? 0));

    // Register live subscriber before replay, deduplicating strictly by monotonic seq
    const wrapped = (evt: StoredExecutionStreamEvent) => {
      if (evt.seq <= lastDeliveredSeq) return;
      lastDeliveredSeq = evt.seq;
      listener({
        ...evt,
        ...(evt.chunk ? { chunk: { ...evt.chunk } } : {}),
      });
    };

    const replay = this.getEventsAfter(executionId, lastDeliveredSeq);
    for (const evt of replay) {
      wrapped(evt);
    }

    buffer.subscribers.add(wrapped);

    const unsubscribe = () => {
      buffer.subscribers.delete(wrapped);
    };

    return {
      unsubscribe,
      completed: buffer.completed,
    };
  }

  getSubscriberCount(executionId: string): number {
    return this.buffers.get(executionId)?.subscribers.size ?? 0;
  }

  isTerminalEvent(event: StoredExecutionStreamEvent): boolean {
    return (
      event.event === 'execution.completed' ||
      event.event === 'execution.failed' ||
      event.event === 'execution.cancelled' ||
      event.event === 'execution.timed_out' ||
      event.event === 'execution.resource_limit_exceeded' ||
      TERMINAL_FINAL_STATUSES.has(event.status)
    );
  }

  pruneExpired(now = this.nowMs()): number {
    let removed = 0;
    for (const [id, buffer] of this.buffers.entries()) {
      if (
        buffer.completed &&
        buffer.completedAtMs !== null &&
        buffer.subscribers.size === 0 &&
        now - buffer.completedAtMs >= this.completedTtlMs
      ) {
        this.buffers.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  private evictIfFull(): void {
    while (this.buffers.size >= this.maxBufferedExecutions) {
      let candidateId: string | null = null;
      let oldestAt = Infinity;

      for (const [id, buf] of this.buffers.entries()) {
        if (buf.completed && buf.subscribers.size === 0 && (buf.completedAtMs ?? buf.createdAtMs) < oldestAt) {
          oldestAt = buf.completedAtMs ?? buf.createdAtMs;
          candidateId = id;
        }
      }

      if (!candidateId) {
        const firstKey = this.buffers.keys().next().value as string | undefined;
        if (!firstKey) break;
        candidateId = firstKey;
      }
      this.buffers.delete(candidateId);
    }
  }

  clear(): void {
    for (const buf of this.buffers.values()) {
      buf.subscribers.clear();
    }
    this.buffers.clear();
  }
}

export const defaultTerminalOutputStreamService = new TerminalOutputStreamService();
