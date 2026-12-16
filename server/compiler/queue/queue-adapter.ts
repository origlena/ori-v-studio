import os from 'node:os';
import type { CompilerArchitecture } from '@/features/compiler/types/compiler.types';
import { getSharedRedisQueueEngine } from './redis-queue-engine';

export interface ArchitectureResourceBudget {
  architecture: Exclude<CompilerArchitecture, 'unsupported'>;
  measuredPeakWorkerRssMb: number;
  containerMemoryLimitMb: number;
  containerCpuLimit: string;
  pidsLimit: number;
  tmpfsSizeMb: number;
  maxConcurrentWorkers: number;
  timeoutMs: number;
}

/**
 * Calculates safe per-architecture concurrency from actual host RAM & CPU constraints
 * rather than assuming an arbitrary uniform 500 MB figure.
 */
export function computeArchitectureResourceBudgets(
  totalSystemRamBytes = os.totalmem(),
  cpuCores = Math.max(1, os.cpus().length)
): Record<Exclude<CompilerArchitecture, 'unsupported'>, ArchitectureResourceBudget> {
  const totalRamMb = Math.floor(totalSystemRamBytes / (1024 * 1024));
  // Reserve 40% of host RAM for Next.js app + OS, minimum 1024 MB reserved
  const availableForWorkersMb = Math.max(512, totalRamMb - Math.max(1024, Math.floor(totalRamMb * 0.4)));

  // Measured RSS: arduino-cli + avr-gcc peaks ~220-320 MB; limit container to 512 MB (safe headroom)
  const avrLimitMb = 512;
  const avrByRam = Math.max(1, Math.floor(availableForWorkersMb / avrLimitMb));
  const avrConcurrency = Math.max(1, Math.min(4, cpuCores, avrByRam));

  // Measured RSS: arduino-cli + xtensa-esp32-elf-gcc + esptool peaks ~580-820 MB; limit container to 1024 MB
  const esp32LimitMb = 1024;
  const esp32ByRam = Math.max(1, Math.floor(availableForWorkersMb / esp32LimitMb));
  const esp32Concurrency = Math.max(1, Math.min(2, Math.max(1, Math.floor(cpuCores / 2)), esp32ByRam));

  return {
    avr: {
      architecture: 'avr',
      measuredPeakWorkerRssMb: 280,
      containerMemoryLimitMb: avrLimitMb,
      containerCpuLimit: '1.0',
      pidsLimit: 64,
      tmpfsSizeMb: 128,
      maxConcurrentWorkers: avrConcurrency,
      timeoutMs: 35_000,
    },
    esp32: {
      architecture: 'esp32',
      measuredPeakWorkerRssMb: 780,
      containerMemoryLimitMb: esp32LimitMb,
      containerCpuLimit: '1.5',
      pidsLimit: 96,
      tmpfsSizeMb: 192,
      maxConcurrentWorkers: esp32Concurrency,
      timeoutMs: 60_000,
    },
  };
}

export interface QueueMetricsSnapshot {
  backend: 'redis-bullmq' | 'in-memory-local';
  distributed: boolean;
  persistent: boolean;
  activeTotal: number;
  queuedTotal: number;
  dlqTotal?: number;
  activeByArchitecture: Record<string, number>;
  maxConcurrentGlobal: number;
  maxQueuedGlobal: number;
  maxUserConcurrent: number;
  maxUserQueued: number;
  retryMaxAttempts: number;
  backpressureActive: boolean;
  redisConfigured: boolean;
  redisLatencyMs?: number;
  note: string;
}

export interface BuildQueueBackendAdapter {
  readonly backendId: 'redis-bullmq' | 'in-memory-local';
  readonly distributed: boolean;
  readonly persistent: boolean;
  probeHealth(options?: { checkConnectivity?: boolean }): Promise<{
    ok: boolean;
    reason: string;
    latencyMs?: number;
  }>;
}

/**
 * Local in-memory queue adapter for single-instance development.
 * Explicitly reports `distributed: false` and `persistent: false`.
 */
export class InMemoryQueueBackendAdapter implements BuildQueueBackendAdapter {
  readonly backendId = 'in-memory-local' as const;
  readonly distributed = false;
  readonly persistent = false;

  async probeHealth(): Promise<{ ok: boolean; reason: string; latencyMs?: number }> {
    return {
      ok: true,
      reason:
        'Using single-instance in-memory build queue (non-distributed, non-persistent across restarts). Configure ORIV_QUEUE_BACKEND=redis + ORIV_REDIS_URL for multi-instance Redis queue.',
    };
  }
}

/**
 * Redis / BullMQ distributed queue adapter boundary.
 * Fails closed if enabled (`ORIV_QUEUE_BACKEND=redis`) without valid `ORIV_REDIS_URL` / `REDIS_URL`,
 * or if `checkConnectivity: true` and Redis PING fails.
 */
export class RedisQueueBackendAdapter implements BuildQueueBackendAdapter {
  readonly backendId = 'redis-bullmq' as const;
  readonly distributed = true;
  readonly persistent = true;

  private readonly env: Record<string, string | undefined>;
  private readonly redisUrl: string | undefined;
  private readonly queuePrefix: string;

  constructor(env: Record<string, string | undefined> = process.env) {
    this.env = env;
    this.redisUrl = env.ORIV_REDIS_URL?.trim() || env.REDIS_URL?.trim();
    this.queuePrefix = env.ORIV_BULLMQ_PREFIX?.trim() || 'oriv:builds';
  }

  getConnectionSpec(): {
    configured: boolean;
    prefix: string;
    sanitizedEndpoint: string | null;
    tlsEnabled: boolean;
  } {
    if (!this.redisUrl) {
      return { configured: false, prefix: this.queuePrefix, sanitizedEndpoint: null, tlsEnabled: false };
    }
    try {
      const parsed = new URL(this.redisUrl);
      return {
        configured: parsed.protocol === 'redis:' || parsed.protocol === 'rediss:',
        prefix: this.queuePrefix,
        sanitizedEndpoint: `${parsed.protocol}//${parsed.hostname}:${parsed.port || '6379'}`,
        tlsEnabled: parsed.protocol === 'rediss:',
      };
    } catch {
      return { configured: false, prefix: this.queuePrefix, sanitizedEndpoint: null, tlsEnabled: false };
    }
  }

  async probeHealth(options?: { checkConnectivity?: boolean }): Promise<{
    ok: boolean;
    reason: string;
    latencyMs?: number;
  }> {
    const spec = this.getConnectionSpec();
    if (!spec.configured) {
      return {
        ok: false,
        reason:
          'ORIV_QUEUE_BACKEND=redis is enabled, but ORIV_REDIS_URL / REDIS_URL is missing or invalid. Refusing to pretend an in-memory queue is distributed.',
      };
    }

    if (options?.checkConnectivity) {
      const engine =
        this.env === process.env
          ? getSharedRedisQueueEngine(this.env)
          : new (await import('./redis-queue-engine')).RedisDistributedQueueEngine(this.env);
      const ping = await engine.ping();
      if (this.env !== process.env) {
        await engine.close().catch(() => {});
      }
      if (!ping.ok) {
        return {
          ok: false,
          latencyMs: ping.latencyMs,
          reason: `Redis endpoint ${spec.sanitizedEndpoint} is unreachable: ${ping.reason || 'PING failed'}`,
        };
      }
      return {
        ok: true,
        latencyMs: ping.latencyMs,
        reason: `Redis distributed queue reachable (${spec.sanitizedEndpoint}, prefix=${spec.prefix}, tls=${spec.tlsEnabled}, ping=${ping.latencyMs}ms).`,
      };
    }

    return {
      ok: true,
      reason: `Redis queue endpoint configured (${spec.sanitizedEndpoint}, prefix=${spec.prefix}).`,
    };
  }
}

export function resolveBuildQueueBackendAdapter(
  env: Record<string, string | undefined> = process.env
): BuildQueueBackendAdapter {
  const mode = env.ORIV_QUEUE_BACKEND?.trim().toLowerCase();
  if (mode === 'redis' || mode === 'bullmq') {
    return new RedisQueueBackendAdapter(env);
  }
  return new InMemoryQueueBackendAdapter();
}
