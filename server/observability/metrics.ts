import os from 'node:os';

export interface CompilerMetricsSnapshot {
  collectedAt: string;
  uptimeSeconds: number;
  processMemoryRssMb: number;
  processHeapUsedMb: number;
  hostTotalMemMb: number;
  hostFreeMemMb: number;
  buildsEnqueuedTotal: number;
  buildsDeduplicatedTotal: number;
  buildsCompletedTotal: number;
  buildsFailedTotal: number;
  buildsCancelledTotal: number;
  buildsTimedOutTotal: number;
  buildsResourceLimitTotal: number;
  workerCrashesRecoveredTotal: number;
  workerRetriesTotal: number;
  dlqEntriesTotal: number;
  queueLatencyMsSum: number;
  queueLatencySamples: number;
  queueLatencyAvgMs: number;
  buildDurationMsSum: number;
  buildDurationSamples: number;
  buildDurationAvgMs: number;
  artifactUploadsTotal: number;
  artifactUploadBytesTotal: number;
  artifactUploadFailuresTotal: number;
  artifactDownloadsTotal: number;
  artifactDownloadBytesTotal: number;
  artifactIntegrityFailuresTotal: number;
  failuresByCode: Record<string, number>;
  buildsByArchitecture: Record<string, number>;
}

interface InternalMetricsState {
  startedAtMs: number;
  buildsEnqueuedTotal: number;
  buildsDeduplicatedTotal: number;
  buildsCompletedTotal: number;
  buildsFailedTotal: number;
  buildsCancelledTotal: number;
  buildsTimedOutTotal: number;
  buildsResourceLimitTotal: number;
  workerCrashesRecoveredTotal: number;
  workerRetriesTotal: number;
  dlqEntriesTotal: number;
  queueLatencyMsSum: number;
  queueLatencySamples: number;
  buildDurationMsSum: number;
  buildDurationSamples: number;
  artifactUploadsTotal: number;
  artifactUploadBytesTotal: number;
  artifactUploadFailuresTotal: number;
  artifactDownloadsTotal: number;
  artifactDownloadBytesTotal: number;
  artifactIntegrityFailuresTotal: number;
  failuresByCode: Map<string, number>;
  buildsByArchitecture: Map<string, number>;
}

declare global {
  var __ORIV_METRICS_STATE__: InternalMetricsState | undefined;
}

function getMetricsState(): InternalMetricsState {
  if (!globalThis.__ORIV_METRICS_STATE__) {
    globalThis.__ORIV_METRICS_STATE__ = {
      startedAtMs: Date.now(),
      buildsEnqueuedTotal: 0,
      buildsDeduplicatedTotal: 0,
      buildsCompletedTotal: 0,
      buildsFailedTotal: 0,
      buildsCancelledTotal: 0,
      buildsTimedOutTotal: 0,
      buildsResourceLimitTotal: 0,
      workerCrashesRecoveredTotal: 0,
      workerRetriesTotal: 0,
      dlqEntriesTotal: 0,
      queueLatencyMsSum: 0,
      queueLatencySamples: 0,
      buildDurationMsSum: 0,
      buildDurationSamples: 0,
      artifactUploadsTotal: 0,
      artifactUploadBytesTotal: 0,
      artifactUploadFailuresTotal: 0,
      artifactDownloadsTotal: 0,
      artifactDownloadBytesTotal: 0,
      artifactIntegrityFailuresTotal: 0,
      failuresByCode: new Map(),
      buildsByArchitecture: new Map(),
    };
  }
  return globalThis.__ORIV_METRICS_STATE__;
}

export function resetMetricsForTesting(): void {
  if (process.env.NODE_ENV !== 'test' && process.env.ORIV_ALLOW_TEST_PROVIDERS !== '1') {
    throw new Error('resetMetricsForTesting is restricted to tests.');
  }
  globalThis.__ORIV_METRICS_STATE__ = undefined;
}

export const metricsCollector = {
  recordBuildEnqueued(architecture: string, deduplicated = false): void {
    const s = getMetricsState();
    if (deduplicated) {
      s.buildsDeduplicatedTotal += 1;
      return;
    }
    s.buildsEnqueuedTotal += 1;
    s.buildsByArchitecture.set(architecture, (s.buildsByArchitecture.get(architecture) ?? 0) + 1);
  },

  recordQueueLatency(waitMs: number): void {
    if (!Number.isFinite(waitMs) || waitMs < 0) return;
    const s = getMetricsState();
    s.queueLatencyMsSum += waitMs;
    s.queueLatencySamples += 1;
  },

  recordBuildTerminal(params: {
    lifecycleState: string;
    durationMs?: number;
    failureCode?: string;
  }): void {
    const s = getMetricsState();
    if (typeof params.durationMs === 'number' && Number.isFinite(params.durationMs) && params.durationMs >= 0) {
      s.buildDurationMsSum += params.durationMs;
      s.buildDurationSamples += 1;
    }
    switch (params.lifecycleState) {
      case 'COMPLETED':
        s.buildsCompletedTotal += 1;
        break;
      case 'CANCELLED':
        s.buildsCancelledTotal += 1;
        break;
      case 'TIMED_OUT':
        s.buildsTimedOutTotal += 1;
        break;
      case 'RESOURCE_LIMIT_EXCEEDED':
        s.buildsResourceLimitTotal += 1;
        break;
      default:
        s.buildsFailedTotal += 1;
        break;
    }
    if (params.failureCode) {
      s.failuresByCode.set(
        params.failureCode,
        (s.failuresByCode.get(params.failureCode) ?? 0) + 1
      );
    }
  },

  recordWorkerCrashRecovered(retried: boolean, deadLettered: boolean): void {
    const s = getMetricsState();
    s.workerCrashesRecoveredTotal += 1;
    if (retried) s.workerRetriesTotal += 1;
    if (deadLettered) s.dlqEntriesTotal += 1;
  },

  recordArtifactUpload(bytes: number, ok: boolean): void {
    const s = getMetricsState();
    if (ok) {
      s.artifactUploadsTotal += 1;
      s.artifactUploadBytesTotal += Math.max(0, bytes);
    } else {
      s.artifactUploadFailuresTotal += 1;
    }
  },

  recordArtifactDownload(bytes: number, integrityOk: boolean): void {
    const s = getMetricsState();
    if (integrityOk) {
      s.artifactDownloadsTotal += 1;
      s.artifactDownloadBytesTotal += Math.max(0, bytes);
    } else {
      s.artifactIntegrityFailuresTotal += 1;
    }
  },

  getSnapshot(): CompilerMetricsSnapshot {
    const s = getMetricsState();
    const mem = process.memoryUsage();
    return {
      collectedAt: new Date().toISOString(),
      uptimeSeconds: Math.round((Date.now() - s.startedAtMs) / 1000),
      processMemoryRssMb: Math.round(mem.rss / (1024 * 1024)),
      processHeapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
      hostTotalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      hostFreeMemMb: Math.round(os.freemem() / (1024 * 1024)),
      buildsEnqueuedTotal: s.buildsEnqueuedTotal,
      buildsDeduplicatedTotal: s.buildsDeduplicatedTotal,
      buildsCompletedTotal: s.buildsCompletedTotal,
      buildsFailedTotal: s.buildsFailedTotal,
      buildsCancelledTotal: s.buildsCancelledTotal,
      buildsTimedOutTotal: s.buildsTimedOutTotal,
      buildsResourceLimitTotal: s.buildsResourceLimitTotal,
      workerCrashesRecoveredTotal: s.workerCrashesRecoveredTotal,
      workerRetriesTotal: s.workerRetriesTotal,
      dlqEntriesTotal: s.dlqEntriesTotal,
      queueLatencyMsSum: s.queueLatencyMsSum,
      queueLatencySamples: s.queueLatencySamples,
      queueLatencyAvgMs:
        s.queueLatencySamples > 0 ? Math.round(s.queueLatencyMsSum / s.queueLatencySamples) : 0,
      buildDurationMsSum: s.buildDurationMsSum,
      buildDurationSamples: s.buildDurationSamples,
      buildDurationAvgMs:
        s.buildDurationSamples > 0 ? Math.round(s.buildDurationMsSum / s.buildDurationSamples) : 0,
      artifactUploadsTotal: s.artifactUploadsTotal,
      artifactUploadBytesTotal: s.artifactUploadBytesTotal,
      artifactUploadFailuresTotal: s.artifactUploadFailuresTotal,
      artifactDownloadsTotal: s.artifactDownloadsTotal,
      artifactDownloadBytesTotal: s.artifactDownloadBytesTotal,
      artifactIntegrityFailuresTotal: s.artifactIntegrityFailuresTotal,
      failuresByCode: Object.fromEntries(s.failuresByCode.entries()),
      buildsByArchitecture: Object.fromEntries(s.buildsByArchitecture.entries()),
    };
  },
};

export function formatPrometheusMetrics(params: {
  snapshot: CompilerMetricsSnapshot;
  queueDepth?: number;
  activeBuilds?: number;
  dlqDepth?: number;
}): string {
  const s = params.snapshot;
  const lines = [
    '# HELP oriv_process_memory_rss_mb Process RSS memory in megabytes',
    '# TYPE oriv_process_memory_rss_mb gauge',
    `oriv_process_memory_rss_mb ${s.processMemoryRssMb}`,
    '# HELP oriv_builds_enqueued_total Total builds enqueued',
    '# TYPE oriv_builds_enqueued_total counter',
    `oriv_builds_enqueued_total ${s.buildsEnqueuedTotal}`,
    '# HELP oriv_builds_completed_total Total builds completed',
    '# TYPE oriv_builds_completed_total counter',
    `oriv_builds_completed_total ${s.buildsCompletedTotal}`,
    '# HELP oriv_builds_failed_total Total builds failed',
    '# TYPE oriv_builds_failed_total counter',
    `oriv_builds_failed_total ${s.buildsFailedTotal}`,
    '# HELP oriv_builds_cancelled_total Total builds cancelled',
    '# TYPE oriv_builds_cancelled_total counter',
    `oriv_builds_cancelled_total ${s.buildsCancelledTotal}`,
    '# HELP oriv_builds_timed_out_total Total builds timed out',
    '# TYPE oriv_builds_timed_out_total counter',
    `oriv_builds_timed_out_total ${s.buildsTimedOutTotal}`,
    '# HELP oriv_worker_crashes_recovered_total Total worker crashes recovered',
    '# TYPE oriv_worker_crashes_recovered_total counter',
    `oriv_worker_crashes_recovered_total ${s.workerCrashesRecoveredTotal}`,
    '# HELP oriv_queue_latency_avg_ms Average queue wait latency in milliseconds',
    '# TYPE oriv_queue_latency_avg_ms gauge',
    `oriv_queue_latency_avg_ms ${s.queueLatencyAvgMs}`,
    '# HELP oriv_build_duration_avg_ms Average build execution duration in milliseconds',
    '# TYPE oriv_build_duration_avg_ms gauge',
    `oriv_build_duration_avg_ms ${s.buildDurationAvgMs}`,
    '# HELP oriv_artifact_uploads_total Total artifact uploads succeeded',
    '# TYPE oriv_artifact_uploads_total counter',
    `oriv_artifact_uploads_total ${s.artifactUploadsTotal}`,
    '# HELP oriv_artifact_downloads_total Total verified artifact downloads',
    '# TYPE oriv_artifact_downloads_total counter',
    `oriv_artifact_downloads_total ${s.artifactDownloadsTotal}`,
    '# HELP oriv_artifact_integrity_failures_total Total artifact SHA-256 verification failures',
    '# TYPE oriv_artifact_integrity_failures_total counter',
    `oriv_artifact_integrity_failures_total ${s.artifactIntegrityFailuresTotal}`,
  ];

  if (typeof params.queueDepth === 'number') {
    lines.push(
      '# HELP oriv_queue_depth Current queued build jobs',
      '# TYPE oriv_queue_depth gauge',
      `oriv_queue_depth ${params.queueDepth}`
    );
  }
  if (typeof params.activeBuilds === 'number') {
    lines.push(
      '# HELP oriv_builds_active Current active build jobs',
      '# TYPE oriv_builds_active gauge',
      `oriv_builds_active ${params.activeBuilds}`
    );
  }
  if (typeof params.dlqDepth === 'number') {
    lines.push(
      '# HELP oriv_queue_dlq_depth Current dead-letter queue entries',
      '# TYPE oriv_queue_dlq_depth gauge',
      `oriv_queue_dlq_depth ${params.dlqDepth}`
    );
  }

  return `${lines.join('\n')}\n`;
}
