'use client';

import { getFirebaseClientServices } from '@/lib/firebase/client';
import type {
  ArtifactManifestResponse,
  BuildJobRecord,
  BuildStreamEvent,
  CompilerEnvironmentStatus,
  CreateBuildRequestInput,
} from '../types/compiler.types';

async function buildAuthHeaders(isDemoMode: boolean): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'ori-v-studio',
  };

  const services = getFirebaseClientServices();
  if (services?.auth.currentUser) {
    try {
      const token = await services.auth.currentUser.getIdToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
        return headers;
      }
    } catch {
      // Fall through if Demo Mode
    }
  }

  if (isDemoMode) {
    headers['x-ori-demo-session'] = '1';
  }
  return headers;
}

export async function fetchCompilerEnvironment(
  isDemoMode = true
): Promise<CompilerEnvironmentStatus> {
  const headers = await buildAuthHeaders(isDemoMode);
  const res = await fetch('/api/builds', {
    method: 'GET',
    headers,
    cache: 'no-store',
  });
  const data = (await res.json()) as { environment?: CompilerEnvironmentStatus; error?: string };
  if (!res.ok || !data.environment) {
    throw new Error(data.error || 'Failed to inspect firmware compiler toolchains.');
  }
  return data.environment;
}

export async function submitBuildJob(
  payload: CreateBuildRequestInput,
  isDemoMode: boolean
): Promise<
  | { ok: true; build: BuildJobRecord; deduplicated?: boolean }
  | { ok: false; error: string; code?: string }
> {
  const headers = await buildAuthHeaders(isDemoMode);
  headers['Content-Type'] = 'application/json';

  const res = await fetch('/api/builds', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as {
    build?: BuildJobRecord;
    deduplicated?: boolean;
    error?: string;
    code?: string;
  };
  if (!res.ok || !data.build) {
    return {
      ok: false,
      error: data.error || `Build request failed (HTTP ${res.status}).`,
      code: data.code,
    };
  }
  return { ok: true, build: data.build, deduplicated: data.deduplicated };
}

export async function fetchBuildJobStatus(
  buildId: string,
  isDemoMode: boolean
): Promise<BuildJobRecord> {
  const headers = await buildAuthHeaders(isDemoMode);
  const res = await fetch(`/api/builds/${encodeURIComponent(buildId)}`, {
    method: 'GET',
    headers,
    cache: 'no-store',
  });
  const data = (await res.json()) as { build?: BuildJobRecord; error?: string };
  if (!res.ok || !data.build) {
    throw new Error(data.error || `Failed to load build status (${res.status}).`);
  }
  return data.build;
}

export async function requestBuildCancellation(
  buildId: string,
  isDemoMode: boolean
): Promise<BuildJobRecord> {
  const headers = await buildAuthHeaders(isDemoMode);
  const res = await fetch(`/api/builds/${encodeURIComponent(buildId)}/cancel`, {
    method: 'POST',
    headers,
  });
  const data = (await res.json()) as { build?: BuildJobRecord; error?: string };
  if (!res.ok || !data.build) {
    throw new Error(data.error || `Failed to cancel build (${res.status}).`);
  }
  return data.build;
}

export async function fetchBuildHistoryFromApi(
  projectId: string,
  isDemoMode: boolean
): Promise<BuildJobRecord[]> {
  const headers = await buildAuthHeaders(isDemoMode);
  const res = await fetch(
    `/api/builds/history?projectId=${encodeURIComponent(projectId)}&limit=25`,
    {
      method: 'GET',
      headers,
      cache: 'no-store',
    }
  );
  if (!res.ok) return [];
  const data = (await res.json()) as { builds?: BuildJobRecord[] };
  return Array.isArray(data.builds) ? data.builds : [];
}

export async function fetchArtifactManifest(
  buildId: string,
  isDemoMode: boolean
): Promise<ArtifactManifestResponse> {
  const headers = await buildAuthHeaders(isDemoMode);
  const res = await fetch(
    `/api/builds/${encodeURIComponent(buildId)}/artifacts?manifest=1${
      isDemoMode ? '&demo=1' : ''
    }`,
    {
      method: 'GET',
      headers,
      cache: 'no-store',
    }
  );
  const data = (await res.json()) as { manifest?: ArtifactManifestResponse; error?: string };
  if (!res.ok || !data.manifest) {
    throw new Error(data.error || `Failed to load artifact manifest (${res.status}).`);
  }
  return data.manifest;
}

export async function downloadFirmwareArtifact(
  buildId: string,
  fileName: string,
  isDemoMode: boolean
): Promise<void> {
  const headers = await buildAuthHeaders(isDemoMode);
  const url = `/api/builds/${encodeURIComponent(buildId)}/artifacts?file=${encodeURIComponent(
    fileName
  )}${isDemoMode ? '&demo=1' : ''}`;

  const res = await fetch(url, {
    method: 'GET',
    headers,
  });

  if (!res.ok) {
    const errData = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errData.error || `Firmware download failed (HTTP ${res.status}).`);
  }

  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
}

/**
 * Downloads a verified firmware artifact as raw bytes (`Uint8Array`) for the
 * client-side Web Worker hardware emulator, checking SHA-256 integrity when supported.
 */
export async function fetchFirmwareArtifactBytes(
  buildId: string,
  fileName: string,
  isDemoMode: boolean,
  expectedSha256?: string
): Promise<{ bytes: Uint8Array; sha256: string | null }> {
  const headers = await buildAuthHeaders(isDemoMode);
  const url = `/api/builds/${encodeURIComponent(buildId)}/artifacts?file=${encodeURIComponent(
    fileName
  )}${isDemoMode ? '&demo=1' : ''}`;

  const res = await fetch(url, {
    method: 'GET',
    headers,
    cache: 'no-store',
  });

  if (!res.ok) {
    const errData = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errData.error || `Failed to fetch compiled firmware (${res.status}).`);
  }

  const bytes = new Uint8Array(await res.arrayBuffer());
  const headerSha = res.headers.get('X-Artifact-SHA256');
  const expected = expectedSha256 || headerSha || null;

  if (expected && typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const actualHex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    if (actualHex !== expected.toLowerCase()) {
      throw new Error('Firmware SHA-256 verification failed in browser.');
    }
  }

  return { bytes, sha256: expected };
}

/**
 * Connects to the authenticated SSE build stream (`GET /api/builds/[id]/stream`)
 * using fetch ReadableStream so Bearer tokens and `Last-Event-ID` are supported cleanly.
 */
export async function streamBuildEvents(
  buildId: string,
  options: {
    isDemoMode: boolean;
    afterSeq?: number;
    signal: AbortSignal;
    onEvent: (event: BuildStreamEvent) => void;
  }
): Promise<{ completedCleanly: boolean; lastSeq: number }> {
  const headers = await buildAuthHeaders(options.isDemoMode);
  headers.Accept = 'text/event-stream';
  if (options.afterSeq && options.afterSeq > 0) {
    headers['Last-Event-ID'] = String(options.afterSeq);
  }

  const params = new URLSearchParams();
  if (options.afterSeq && options.afterSeq > 0) {
    params.set('afterSeq', String(options.afterSeq));
  }
  if (options.isDemoMode) {
    params.set('demo', '1');
  }
  const queryStr = params.toString();
  const url = `/api/builds/${encodeURIComponent(buildId)}/stream${
    queryStr ? `?${queryStr}` : ''
  }`;

  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal: options.signal,
    cache: 'no-store',
  });

  if (!res.ok || !res.body) {
    throw new Error(`Build event stream failed (HTTP ${res.status}).`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastSeq = options.afterSeq ?? 0;
  let sawDone = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let separatorIdx: number;
      while ((separatorIdx = buffer.indexOf('\n\n')) !== -1) {
        const rawBlock = buffer.slice(0, separatorIdx);
        buffer = buffer.slice(separatorIdx + 2);

        const dataLines: string[] = [];
        for (const line of rawBlock.split(/\r?\n/)) {
          if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length === 0) continue;

        try {
          const parsed = JSON.parse(dataLines.join('\n')) as BuildStreamEvent;
          if (typeof parsed.seq === 'number' && parsed.seq > lastSeq) {
            lastSeq = parsed.seq;
          }
          options.onEvent(parsed);
          if (parsed.type === 'done') {
            sawDone = true;
          }
        } catch {
          // Ignore malformed keepalive or partial SSE frames
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return { completedCleanly: sawDone, lastSeq };
}
