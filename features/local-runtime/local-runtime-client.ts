'use client';

import { TargetBoard } from '@/types';
import { resolveBoardFqbn } from '@/features/compiler/types/compiler.types';
import type {
  LocalCompileRequest,
  LocalCompileResponse,
  LocalRuntimeHealth,
  LocalToolchainDetectionResult,
} from './types';

export function buildLocalRuntimeBaseUrl(port = 41720): string {
  const safePort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 41720;
  return `http://127.0.0.1:${safePort}`;
}

export function isMobileOrTouchUnsupportedDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
}

export function resolveLocalCompileFqbn(
  board: TargetBoard,
  processorId?: string,
  options?: { clockFrequency?: string; flashSize?: string; flashMode?: string }
): { fqbn: string; mcu: string; architecture: 'avr' | 'esp32' | 'unsupported' } {
  const standard = resolveBoardFqbn(board, processorId, options);
  if (standard) {
    return {
      fqbn: standard.fqbn,
      mcu: standard.mcu,
      architecture: standard.toolchain.architecture,
    };
  }
  switch (board) {
    case TargetBoard.ESP8266_NODEMCU:
      return {
        fqbn: 'esp8266:esp8266:nodemcuv2',
        mcu: 'ESP8266 (ESP-12E)',
        architecture: 'unsupported',
      };
    case TargetBoard.RASPBERRY_PI_PICO:
      return {
        fqbn: 'rp2040:rp2040:rpipico',
        mcu: 'RP2040',
        architecture: 'unsupported',
      };
    default:
      return {
        fqbn: 'arduino:avr:uno',
        mcu: 'ATmega328P',
        architecture: 'avr',
      };
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function probeLocalRuntimeHealth(
  port: number,
  token?: string | null
): Promise<LocalRuntimeHealth> {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetchWithTimeout(`${buildLocalRuntimeBaseUrl(port)}/v1/health`, {
    method: 'GET',
    headers,
  });
  if (!res.ok) {
    throw new Error(`Local Runtime health probe returned HTTP ${res.status}.`);
  }
  const data = (await res.json()) as LocalRuntimeHealth;
  if (!data?.ok || data.service !== 'ori-v-local-runtime') {
    throw new Error('Unexpected service response on loopback port.');
  }
  return data;
}

export async function requestLocalPairingChallenge(port: number): Promise<void> {
  const res = await fetchWithTimeout(`${buildLocalRuntimeBaseUrl(port)}/v1/pair/challenge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Failed to request pairing challenge (HTTP ${res.status}).`);
  }
}

export async function exchangePairingCode(
  port: number,
  code: string
): Promise<{ token: string; expiresInSeconds: number }> {
  const res = await fetchWithTimeout(`${buildLocalRuntimeBaseUrl(port)}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.trim() }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    token?: string;
    expiresInSeconds?: number;
    error?: string;
  };
  if (!res.ok || !data.ok || !data.token) {
    throw new Error(data.error || `Pairing failed (HTTP ${res.status}).`);
  }
  return {
    token: data.token,
    expiresInSeconds: data.expiresInSeconds ?? 43200,
  };
}

export async function disconnectLocalRuntime(port: number, token: string): Promise<void> {
  try {
    await fetchWithTimeout(
      `${buildLocalRuntimeBaseUrl(port)}/v1/disconnect`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
      3000
    );
  } catch {
    // Best-effort revoke if daemon already stopped
  }
}

export async function fetchLocalToolchains(
  port: number,
  token: string
): Promise<LocalToolchainDetectionResult> {
  const res = await fetchWithTimeout(
    `${buildLocalRuntimeBaseUrl(port)}/v1/detect`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
    12000
  );
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    detection?: LocalToolchainDetectionResult;
    error?: string;
  };
  if (!res.ok || !data.ok || !data.detection) {
    throw new Error(data.error || `Toolchain detection failed (HTTP ${res.status}).`);
  }
  return data.detection;
}

export async function executeLocalCompile(
  port: number,
  token: string,
  payload: LocalCompileRequest
): Promise<LocalCompileResponse> {
  const res = await fetchWithTimeout(
    `${buildLocalRuntimeBaseUrl(port)}/v1/compile`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    95_000
  );
  const data = (await res.json().catch(() => ({}))) as Partial<LocalCompileResponse> & {
    error?: string;
    code?: string;
  };
  if (!res.ok && typeof data.ok !== 'boolean') {
    throw new Error(data.error || `Local compilation failed (HTTP ${res.status}).`);
  }
  return {
    ok: Boolean(data.ok),
    durationMs: data.durationMs ?? 0,
    fqbn: data.fqbn ?? payload.fqbn,
    toolchainVersion: data.toolchainVersion ?? 'local-runtime:arduino-cli',
    errorCount: data.errorCount ?? (data.ok ? 0 : 1),
    warningCount: data.warningCount ?? 0,
    diagnostics: Array.isArray(data.diagnostics) ? data.diagnostics : [],
    memoryUsage: data.memoryUsage,
    artifacts: Array.isArray(data.artifacts) ? data.artifacts : [],
    primaryHexText: data.primaryHexText,
    logs: Array.isArray(data.logs) ? data.logs : data.error ? [data.error] : [],
    failureCode: data.failureCode ?? data.code,
    failureReason: data.failureReason ?? data.error,
  };
}
