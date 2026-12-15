'use client';

import { getFirebaseClientServices } from '@/lib/firebase/client';
import type {
  CancelTerminalExecutionRequest,
  CreateTerminalExecutionRequest,
  TerminalExecutionHistoryEntry,
  TerminalExecutionRecord,
  TerminalExecutionStatus,
  TerminalIsolationCapabilities,
  TerminalOutputChunk,
} from '@/server/terminal/types';

export interface TerminalClientStreamEvent {
  seq: number;
  event: string;
  executionId: string;
  status: TerminalExecutionStatus;
  chunk?: TerminalOutputChunk;
  exitCode?: number | null;
  failureCode?: string | null;
  failureReason?: string | null;
  outputTruncated?: boolean;
  timestamp: string;
}

export type TerminalApiResult<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      capabilities?: TerminalIsolationCapabilities;
    };

async function buildTerminalAuthHeaders(includeJsonContentType = false): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'ori-v-studio',
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }

  const services = getFirebaseClientServices();
  if (services?.auth.currentUser) {
    try {
      const token = await services.auth.currentUser.getIdToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Fall back to session cookie when available
    }
  }
  return headers;
}

/**
 * Parses SSE text blocks incrementally and returns parsed events plus unconsumed buffer remainder.
 */
export function parseSseFrameBuffer(
  buffer: string
): { events: TerminalClientStreamEvent[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const frames = normalized.split('\n\n');
  const remainder = frames.pop() ?? '';
  const events: TerminalClientStreamEvent[] = [];

  for (const frame of frames) {
    if (!frame.trim()) continue;
    const dataLines: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as TerminalClientStreamEvent;
      if (parsed && typeof parsed.event === 'string' && typeof parsed.executionId === 'string') {
        events.push(parsed);
      }
    } catch {
      // Ignore malformed SSE comment or heartbeat JSON fragment
    }
  }

  return { events, remainder };
}

export async function startTerminalExecution(
  payload: CreateTerminalExecutionRequest
): Promise<TerminalApiResult<{ execution: TerminalExecutionRecord; created: boolean }>> {
  const headers = await buildTerminalAuthHeaders(true);
  const res = await fetch('/api/terminal/executions', {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(payload),
  });

  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    execution?: TerminalExecutionRecord;
    created?: boolean;
    code?: string;
    error?: string;
    capabilities?: TerminalIsolationCapabilities;
  };

  if (!res.ok || !data.execution) {
    return {
      ok: false,
      status: res.status,
      code: data.code ?? 'TERMINAL_REQUEST_FAILED',
      error: data.error ?? `Terminal request failed (HTTP ${res.status}).`,
      capabilities: data.capabilities,
    };
  }

  return {
    ok: true,
    execution: data.execution,
    created: Boolean(data.created),
  };
}

export async function getTerminalExecutionStatus(
  executionId: string
): Promise<TerminalApiResult<{ execution: TerminalExecutionRecord }>> {
  const headers = await buildTerminalAuthHeaders(false);
  const res = await fetch(`/api/terminal/executions/${encodeURIComponent(executionId)}`, {
    method: 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store',
  });

  const data = (await res.json().catch(() => ({}))) as {
    execution?: TerminalExecutionRecord;
    code?: string;
    error?: string;
  };

  if (!res.ok || !data.execution) {
    return {
      ok: false,
      status: res.status,
      code: data.code ?? 'TERMINAL_STATUS_FAILED',
      error: data.error ?? `Failed to load execution status (HTTP ${res.status}).`,
    };
  }

  return { ok: true, execution: data.execution };
}

export async function cancelTerminalExecution(
  executionId: string,
  body?: CancelTerminalExecutionRequest
): Promise<TerminalApiResult<{ execution: TerminalExecutionRecord; alreadyTerminal: boolean }>> {
  const headers = await buildTerminalAuthHeaders(true);
  const res = await fetch(
    `/api/terminal/executions/${encodeURIComponent(executionId)}/cancel`,
    {
      method: 'POST',
      headers,
      credentials: 'include',
      body: JSON.stringify(body ?? {}),
    }
  );

  const data = (await res.json().catch(() => ({}))) as {
    execution?: TerminalExecutionRecord;
    alreadyTerminal?: boolean;
    code?: string;
    error?: string;
  };

  if (!res.ok || !data.execution) {
    return {
      ok: false,
      status: res.status,
      code: data.code ?? 'TERMINAL_CANCEL_FAILED',
      error: data.error ?? `Failed to cancel execution (HTTP ${res.status}).`,
    };
  }

  return {
    ok: true,
    execution: data.execution,
    alreadyTerminal: Boolean(data.alreadyTerminal),
  };
}

export async function fetchTerminalHistory(params?: {
  projectId?: string;
  status?: TerminalExecutionStatus;
  limit?: number;
}): Promise<
  TerminalApiResult<{
    capabilities: TerminalIsolationCapabilities;
    items: TerminalExecutionHistoryEntry[];
    limit: number;
  }>
> {
  const headers = await buildTerminalAuthHeaders(false);
  const qs = new URLSearchParams();
  if (params?.projectId) qs.set('projectId', params.projectId);
  if (params?.status) qs.set('status', params.status);
  if (typeof params?.limit === 'number') qs.set('limit', String(params.limit));

  const url = `/api/terminal/history${qs.toString() ? `?${qs.toString()}` : ''}`;
  const res = await fetch(url, {
    method: 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store',
  });

  const data = (await res.json().catch(() => ({}))) as {
    capabilities?: TerminalIsolationCapabilities;
    items?: TerminalExecutionHistoryEntry[];
    limit?: number;
    code?: string;
    error?: string;
  };

  if (!res.ok || !data.capabilities) {
    return {
      ok: false,
      status: res.status,
      code: data.code ?? 'TERMINAL_HISTORY_FAILED',
      error: data.error ?? `Failed to load terminal history (HTTP ${res.status}).`,
    };
  }

  return {
    ok: true,
    capabilities: data.capabilities,
    items: Array.isArray(data.items) ? data.items : [],
    limit: typeof data.limit === 'number' ? data.limit : 25,
  };
}

export async function streamTerminalExecution(input: {
  executionId: string;
  afterSeq?: number;
  signal: AbortSignal;
  onEvent: (event: TerminalClientStreamEvent) => void;
}): Promise<{ ok: true } | { ok: false; status: number; code: string; error: string }> {
  const headers = await buildTerminalAuthHeaders(false);
  headers.Accept = 'text/event-stream';
  if (typeof input.afterSeq === 'number' && input.afterSeq > 0) {
    headers['Last-Event-ID'] = String(input.afterSeq);
  }

  const qs =
    typeof input.afterSeq === 'number' && input.afterSeq > 0
      ? `?afterSeq=${Math.floor(input.afterSeq)}`
      : '';

  const res = await fetch(
    `/api/terminal/executions/${encodeURIComponent(input.executionId)}/stream${qs}`,
    {
      method: 'GET',
      headers,
      credentials: 'include',
      cache: 'no-store',
      signal: input.signal,
    }
  );

  if (!res.ok || !res.body) {
    const errJson = (await res.json().catch(() => ({}))) as {
      code?: string;
      error?: string;
    };
    return {
      ok: false,
      status: res.status,
      code: errJson.code ?? 'TERMINAL_STREAM_FAILED',
      error: errJson.error ?? `Terminal SSE stream failed (HTTP ${res.status}).`,
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { events, remainder } = parseSseFrameBuffer(buffer);
      buffer = remainder;
      for (const evt of events) {
        input.onEvent(evt);
      }
    }
    if (buffer.trim()) {
      const { events } = parseSseFrameBuffer(`${buffer}\n\n`);
      for (const evt of events) {
        input.onEvent(evt);
      }
    }
    return { ok: true };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}
