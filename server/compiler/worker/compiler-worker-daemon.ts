import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import { promisify } from 'node:util';
import {
  resolveArtifactStorageAdapter,
  type ArtifactStorageAdapter,
} from '@/server/compiler/artifacts/storage-adapter';
import {
  getCompilerAdapterForArchitecture,
  MAX_CONCURRENT_BUILDS,
  MAX_USER_CONCURRENT_BUILDS,
  STALE_JOB_TIMEOUT_MS,
} from '@/server/compiler/build-queue';
import { ContainerCompilerIsolationProvider } from '@/server/compiler/execution/container-compiler.provider';
import {
  resolveDefaultCompilerIsolationProvider,
  type CompilerIsolationProvider,
} from '@/server/compiler/execution/isolation-provider';
import { persistBuildJobToFirestore } from '@/server/compiler/history/build-store';
import { computeArchitectureResourceBudgets } from '@/server/compiler/queue/queue-adapter';
import {
  RedisDistributedQueueEngine,
  type QueuedBuildPayload,
} from '@/server/compiler/queue/redis-queue-engine';
import { readTrustedCompilerManifest } from '@/server/compiler/targets/toolchain-config';
import { logStructured } from '@/server/observability/logger';
import { formatPrometheusMetrics, metricsCollector } from '@/server/observability/metrics';
import type { BuildJobRecord, CompilerIsolationCapabilities } from '@/features/compiler/types/compiler.types';

const execFileAsync = promisify(execFile);

export interface WorkerDaemonOptions {
  workerId?: string;
  env?: Record<string, string | undefined>;
  isolationProvider?: CompilerIsolationProvider;
  storageAdapter?: ArtifactStorageAdapter;
  queueEngine?: RedisDistributedQueueEngine;
  pollIntervalMs?: number;
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  reconcileIntervalMs?: number;
  healthPort?: number;
  healthHost?: string;
  localSandboxVerifier?: (binary: 'bwrap' | 'nsjail') => Promise<{ ok: boolean; reason?: string }>;
}

export interface WorkerHealthSnapshot {
  ok: boolean;
  workerId: string;
  shuttingDown: boolean;
  activeJobs: number;
  redisOk: boolean;
  storageOk: boolean;
  isolationOk: boolean;
  manifestLibraries: number;
  reason: string;
}

export async function verifyRealLocalNamespaceIsolation(
  binary: 'bwrap' | 'nsjail',
  executablePathOverride?: string
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const args =
      binary === 'bwrap'
        ? [
            '--unshare-all',
            '--die-with-parent',
            '--ro-bind',
            '/usr',
            '/usr',
            '--ro-bind',
            '/bin',
            '/bin',
            '--ro-bind',
            '/lib',
            '/lib',
            '--ro-bind-try',
            '/lib64',
            '/lib64',
            '--tmpfs',
            '/tmp',
            '--proc',
            '/proc',
            '--dev',
            '/dev',
            '/bin/true',
          ]
        : [
            '--mode',
            'o',
            '--disable_clone_newuser',
            '--time_limit',
            '3',
            '-R',
            '/usr',
            '-R',
            '/bin',
            '-R',
            '/lib',
            '--',
            '/bin/true',
          ];

    await execFileAsync(executablePathOverride || binary, args, { timeout: 3_000 });
    return { ok: true };
  } catch (err) {
    const stderr =
      typeof err === 'object' && err !== null && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '').trim()
        : '';
    return {
      ok: false,
      reason: `${binary} namespace isolation probe failed${stderr ? `: ${stderr}` : ''}. Do not rely on --version alone.`,
    };
  }
}

export class CompilerWorkerDaemon {
  readonly workerId: string;
  private readonly env: Record<string, string | undefined>;
  private readonly isolationProvider: CompilerIsolationProvider;
  private readonly storageAdapter: ArtifactStorageAdapter;
  private readonly queueEngine: RedisDistributedQueueEngine;
  private readonly ownsQueueEngine: boolean;
  private readonly pollIntervalMs: number;
  private readonly leaseTtlMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly healthPort: number | null;
  private readonly healthHost: string;
  private readonly localSandboxVerifier: (
    binary: 'bwrap' | 'nsjail'
  ) => Promise<{ ok: boolean; reason?: string }>;

  private running = false;
  private shuttingDown = false;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activePromises = new Set<Promise<void>>();
  private readonly shuttingDownAbortIds = new Set<string>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeCancels: (() => Promise<void>) | null = null;
  private healthServer: http.Server | null = null;
  private manifestCount = 0;

  constructor(options: WorkerDaemonOptions = {}) {
    this.env = options.env ?? process.env;
    this.workerId =
      options.workerId ||
      this.env.ORIV_WORKER_ID?.trim() ||
      `wrk_${os.hostname()}_${process.pid}_${crypto.randomBytes(2).toString('hex')}`;
    this.isolationProvider =
      options.isolationProvider ?? resolveDefaultCompilerIsolationProvider(this.env);
    this.storageAdapter = options.storageAdapter ?? resolveArtifactStorageAdapter(this.env);
    if (options.queueEngine) {
      this.queueEngine = options.queueEngine;
      this.ownsQueueEngine = false;
    } else {
      this.queueEngine = new RedisDistributedQueueEngine(this.env);
      this.ownsQueueEngine = true;
    }
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 15_000;
    const rawPort =
      options.healthPort ??
      (this.env.ORIV_WORKER_HEALTH_PORT
        ? Number.parseInt(this.env.ORIV_WORKER_HEALTH_PORT, 10)
        : null);
    this.healthPort = rawPort !== null && Number.isFinite(rawPort) ? rawPort : null;
    this.healthHost = options.healthHost || this.env.ORIV_WORKER_HEALTH_HOST?.trim() || '127.0.0.1';
    this.localSandboxVerifier = options.localSandboxVerifier ?? verifyRealLocalNamespaceIsolation;
  }

  get activeJobCount(): number {
    return this.activeControllers.size;
  }

  private async verifyIsolationAtRuntime(
    isoCaps: CompilerIsolationCapabilities
  ): Promise<{ ok: boolean; reason?: string }> {
    if (
      this.env.NODE_ENV === 'production' &&
      this.env.ORIV_ALLOW_TEST_PROVIDERS !== '1' &&
      isoCaps.mode === 'mock'
    ) {
      return {
        ok: false,
        reason: 'Mock compiler isolation provider is strictly prohibited in production.',
      };
    }
    if (!isoCaps.available || !isoCaps.verifiedIsolation) {
      return { ok: false, reason: isoCaps.reason };
    }
    if (isoCaps.mode === 'local-isolated') {
      if (isoCaps.runtimeBinary !== 'bwrap' && isoCaps.runtimeBinary !== 'nsjail') {
        return {
          ok: false,
          reason: 'Local isolated mode requires verified bwrap or nsjail binary.',
        };
      }
      return this.localSandboxVerifier(isoCaps.runtimeBinary);
    }
    return { ok: true };
  }

  async checkReadiness(): Promise<WorkerHealthSnapshot> {
    const [ping, storageProbe, isoCaps, manifest] = await Promise.all([
      this.queueEngine.ping(),
      this.storageAdapter.probeReadiness({
        checkConnectivity: this.storageAdapter.storageMode === 'cloud-object',
      }),
      this.isolationProvider.probeCapabilities(),
      readTrustedCompilerManifest(),
    ]);
    this.manifestCount = manifest.length;

    const isoCheck = await this.verifyIsolationAtRuntime(isoCaps);

    const ok =
      !this.shuttingDown &&
      ping.ok &&
      storageProbe.ok &&
      isoCheck.ok &&
      manifest.length > 0;

    const reasons: string[] = [];
    if (this.shuttingDown) reasons.push('worker shutting down');
    if (!ping.ok) reasons.push(`redis: ${ping.reason || 'unreachable'}`);
    if (!storageProbe.ok) reasons.push(`storage: ${storageProbe.reason}`);
    if (!isoCheck.ok) reasons.push(`isolation: ${isoCheck.reason || isoCaps.reason}`);
    if (manifest.length === 0) reasons.push('trusted manifest empty');

    return {
      ok,
      workerId: this.workerId,
      shuttingDown: this.shuttingDown,
      activeJobs: this.activeControllers.size,
      redisOk: ping.ok,
      storageOk: storageProbe.ok,
      isolationOk: isoCheck.ok,
      manifestLibraries: manifest.length,
      reason: ok ? 'Compiler worker ready.' : reasons.join('; '),
    };
  }

  private async startHealthServer(): Promise<void> {
    if (this.healthPort === null) return;
    this.healthServer = http.createServer(async (req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/healthz') {
        res.writeHead(this.shuttingDown ? 503 : 200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: !this.shuttingDown,
            workerId: this.workerId,
            activeJobs: this.activeControllers.size,
          })
        );
        return;
      }
      if (urlPath === '/readyz') {
        const status = await this.checkReadiness();
        res.writeHead(status.ok ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(status));
        return;
      }
      if (urlPath === '/metrics') {
        const snapshot = metricsCollector.getSnapshot();
        const queueMetrics = await this.queueEngine.getMetricsSnapshot().catch(() => null);
        res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
        res.end(
          formatPrometheusMetrics({
            snapshot,
            queueDepth: queueMetrics?.queuedTotal,
            activeBuilds: queueMetrics?.activeTotal,
            dlqDepth: queueMetrics?.dlqTotal,
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise<void>((resolve, reject) => {
      this.healthServer!.once('error', reject);
      this.healthServer!.listen(this.healthPort!, this.healthHost, () => resolve());
    });
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.shuttingDown = false;
    this.shuttingDownAbortIds.clear();

    const readiness = await this.checkReadiness();
    if (!readiness.ok) {
      throw new Error(`CompilerWorkerDaemon startup failed health check: ${readiness.reason}`);
    }

    if (this.isolationProvider instanceof ContainerCompilerIsolationProvider) {
      const cleaned = await this.isolationProvider.cleanupOrphanContainers();
      if (cleaned > 0) {
        logStructured(
          'warn',
          'worker.orphan_containers_cleaned',
          `Removed ${cleaned} orphaned compile container(s) on startup`,
          {
            service: 'oriv-compile-worker',
            workerId: this.workerId,
            cleaned,
          }
        );
      }
    }

    await this.startHealthServer();

    const isoCaps = await this.isolationProvider.probeCapabilities();
    const isoMode: 'container' | 'local-isolated' | 'mock' =
      isoCaps.mode === 'container'
        ? 'container'
        : isoCaps.mode === 'local-isolated'
        ? 'local-isolated'
        : 'mock';

    const publishHeartbeat = async () => {
      if (this.shuttingDown) return;
      await this.queueEngine
        .registerWorkerHeartbeat(
          {
            workerId: this.workerId,
            isolationMode: isoMode,
            providerId: this.isolationProvider.providerId,
            architectures: ['avr', 'esp32'],
            workerImage: this.env.ORIV_COMPILER_WORKER_IMAGE?.trim() || 'oriv-compile-worker:latest',
            manifestVerified: this.manifestCount > 0,
            activeJobs: this.activeControllers.size,
          },
          45_000
        )
        .catch(() => {});
    };

    await publishHeartbeat();

    this.unsubscribeCancels = await this.queueEngine
      .subscribeToCancellations((buildId) => {
        const controller = this.activeControllers.get(buildId);
        if (controller && !controller.signal.aborted) {
          logStructured(
            'info',
            'worker.cancel_signal_received',
            'Aborting active compilation due to remote cancellation',
            {
              service: 'oriv-compile-worker',
              workerId: this.workerId,
              buildId,
            }
          );
          controller.abort();
        }
      })
      .catch(() => null);

    this.running = true;

    this.heartbeatTimer = setInterval(() => {
      void publishHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();

    this.reconcileTimer = setInterval(() => {
      if (!this.shuttingDown) {
        void this.queueEngine.reconcileStaleJobs(Date.now(), STALE_JOB_TIMEOUT_MS).catch(() => {});
      }
    }, this.reconcileIntervalMs);
    this.reconcileTimer.unref?.();

    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();

    logStructured('info', 'worker.started', 'ORI V STUDIO compiler worker daemon started', {
      service: 'oriv-compile-worker',
      workerId: this.workerId,
      isolationProvider: this.isolationProvider.providerId,
      manifestLibraries: this.manifestCount,
    });
  }

  async pollOnce(): Promise<boolean> {
    if (!this.running || this.shuttingDown) return false;
    const budgets = computeArchitectureResourceBudgets();
    if (this.activeControllers.size >= MAX_CONCURRENT_BUILDS) return false;

    try {
      const claim = await this.queueEngine.claimNextJob({
        workerId: this.workerId,
        maxGlobalConcurrent: MAX_CONCURRENT_BUILDS,
        maxUserConcurrent: MAX_USER_CONCURRENT_BUILDS,
        maxArchConcurrent: {
          avr: budgets.avr.maxConcurrentWorkers,
          esp32: budgets.esp32.maxConcurrentWorkers,
        },
        leaseTtlMs: this.leaseTtlMs,
      });

      if (!claim.claimed) return false;

      const execPromise = this.executeClaimedJob(claim.job, claim.payload);
      this.activePromises.add(execPromise);
      void execPromise.finally(() => {
        this.activePromises.delete(execPromise);
      });
      return true;
    } catch (err) {
      logStructured('error', 'worker.poll_error', 'Worker poll cycle failed', {
        service: 'oriv-compile-worker',
        workerId: this.workerId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private async executeClaimedJob(
    job: BuildJobRecord,
    payload: QueuedBuildPayload
  ): Promise<void> {
    const controller = new AbortController();
    this.activeControllers.set(job.buildId, controller);
    const initialLogs = [...job.logs];

    const budgets = computeArchitectureResourceBudgets();
    const timeoutMs =
      payload.architecture === 'esp32' ? budgets.esp32.timeoutMs : budgets.avr.timeoutMs;

    const leaseTimer = setInterval(async () => {
      if (this.shuttingDown || controller.signal.aborted) return;
      const renewed = await this.queueEngine
        .renewLease(job.buildId, this.workerId, this.leaseTtlMs)
        .catch(() => false);
      const cancelled = await this.queueEngine.isCancelRequested(job.buildId).catch(() => false);
      if (!renewed || cancelled) {
        controller.abort();
      }
    }, Math.max(1_000, Math.floor(this.leaseTtlMs / 3)));
    leaseTimer.unref?.();

    const adapter = getCompilerAdapterForArchitecture(payload.architecture);
    let retryableFailure = false;

    try {
      if (!adapter) {
        throw new Error(`No compiler adapter registered for architecture ${payload.architecture}.`);
      }

      const result = await adapter.compile({
        buildId: job.buildId,
        projectId: payload.input.projectId,
        userId: payload.userId,
        board: payload.input.board,
        fqbn: payload.fqbn,
        processorId: payload.processorId,
        mcu: payload.mcu,
        clockFrequency: payload.clockFrequency,
        flashSize: payload.flashSize,
        flashMode: payload.flashMode,
        mainFile: payload.input.mainFile,
        files: payload.input.files,
        libraries: payload.input.libraries ?? [],
        optimization: payload.input.optimization,
        buildFlags: payload.input.buildFlags,
        verbose: payload.input.verbose,
        timeoutMs,
        signal: controller.signal,
        isolationProvider: this.isolationProvider,
        storageAdapter: this.storageAdapter,
        onStageChange: (stage) => {
          void this.queueEngine.updateJobStage(job.buildId, stage, this.workerId).catch(() => {});
        },
        onLog: (line, stream = 'stdout') => {
          if (job.logs.length < 1000) {
            job.logs.push(line);
          }
          void this.queueEngine
            .publishEvent(job.buildId, {
              type: 'log',
              line,
              stream,
            })
            .catch(() => {});
        },
        onDiagnostic: (diagnostic) => {
          void this.queueEngine
            .publishEvent(job.buildId, {
              type: 'diagnostic',
              diagnostic,
            })
            .catch(() => {});
        },
      });

      const mergedLogs = [...initialLogs];
      for (const l of result.logs) {
        if (mergedLogs.length >= 1000) break;
        if (!mergedLogs.includes(l)) mergedLogs.push(l);
      }

      job.lifecycleState = result.lifecycleState;
      job.status = result.status;
      job.toolchainVersion = result.toolchainVersion;
      job.durationMs = result.durationMs;
      job.diagnostics = result.diagnostics;
      job.errorCount = result.diagnostics.filter((d) => d.severity === 'error').length;
      job.warningCount = result.diagnostics.filter((d) => d.severity === 'warning').length;
      job.artifacts = result.artifacts;
      job.memoryUsage = result.memoryUsage;
      job.resolvedLibraries = result.resolvedLibraries;
      job.logs = mergedLogs;
      job.failureReason = result.failureReason;
      job.failureCode = result.failureCode;
      job.isolationProvider = result.isolationProvider;
      job.reportAvailable = result.artifacts.some((a) => a.fileName === 'build-report.json');
      job.completedAt = new Date().toISOString();

      if (result.failureCode === 'WORKER_CRASHED' || result.failureCode === 'WORKER_SPAWN_ERROR') {
        retryableFailure = true;
      }

      // If worker shutdown interrupted an in-flight build (and user did NOT cancel),
      // re-queue it cleanly instead of marking it permanently CANCELLED.
      if (
        this.shuttingDownAbortIds.has(job.buildId) &&
        result.lifecycleState !== 'COMPLETED'
      ) {
        const userCancelled = await this.queueEngine
          .isCancelRequested(job.buildId)
          .catch(() => false);
        if (!userCancelled) {
          job.lifecycleState = 'FAILED';
          job.status = 'failed';
          job.failureCode = 'WORKER_SHUTDOWN_INTERRUPTED';
          job.failureReason = 'Compiler worker shut down gracefully before build finished.';
          retryableFailure = true;
        }
      }
    } catch (err) {
      retryableFailure = true;
      job.lifecycleState = 'FAILED';
      job.status = 'failed';
      job.failureCode = this.shuttingDownAbortIds.has(job.buildId)
        ? 'WORKER_SHUTDOWN_INTERRUPTED'
        : 'INTERNAL_COMPILER_ERROR';
      job.failureReason =
        err instanceof Error ? err.message : 'Unexpected compiler worker daemon error.';
      job.completedAt = new Date().toISOString();
      job.logs.push(`[worker] ${job.failureReason}`);
    } finally {
      clearInterval(leaseTimer);
      this.activeControllers.delete(job.buildId);
      const finalized = await this.queueEngine.finalizeJob({
        job,
        workerId: this.workerId,
        retryableFailure,
      });
      this.shuttingDownAbortIds.delete(job.buildId);
      await persistBuildJobToFirestore(finalized.job).catch(() => {});
      logStructured('info', 'worker.job_finished', 'Compiler worker finished build execution', {
        service: 'oriv-compile-worker',
        workerId: this.workerId,
        buildId: job.buildId,
        lifecycleState: finalized.job.lifecycleState,
        retried: finalized.retried,
        deadLettered: finalized.deadLettered,
        applied: finalized.applied,
        durationMs: finalized.job.durationMs,
      });
    }
  }

  async shutdown(graceMs = 5_000): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.running = false;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }

    // Give active jobs a bounded grace window to finish packaging/uploading before aborting
    if (this.activePromises.size > 0) {
      const waitGrace = Math.min(graceMs, 2_000);
      await Promise.race([
        Promise.allSettled(Array.from(this.activePromises)),
        new Promise((r) => setTimeout(r, waitGrace)),
      ]);
      for (const [buildId, controller] of this.activeControllers.entries()) {
        this.shuttingDownAbortIds.add(buildId);
        controller.abort();
      }
      await Promise.race([
        Promise.allSettled(Array.from(this.activePromises)),
        new Promise((r) => setTimeout(r, Math.max(500, graceMs - waitGrace))),
      ]);
    }

    if (this.isolationProvider instanceof ContainerCompilerIsolationProvider) {
      await this.isolationProvider.cleanupOrphanContainers().catch(() => {});
    }

    await this.queueEngine.unregisterWorker(this.workerId).catch(() => {});
    if (this.unsubscribeCancels) {
      await this.unsubscribeCancels().catch(() => {});
      this.unsubscribeCancels = null;
    }
    if (this.healthServer) {
      await new Promise<void>((resolve) => this.healthServer!.close(() => resolve()));
      this.healthServer = null;
    }
    if (this.ownsQueueEngine) {
      await this.queueEngine.close().catch(() => {});
    }

    logStructured('info', 'worker.stopped', 'Compiler worker daemon stopped cleanly', {
      service: 'oriv-compile-worker',
      workerId: this.workerId,
    });
  }
}
