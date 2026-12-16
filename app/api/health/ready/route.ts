import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { resolveArtifactStorageAdapter } from '@/server/compiler/artifacts/storage-adapter';
import { getActiveCompilerIsolationProvider } from '@/server/compiler/build-queue';
import { resolveBuildQueueBackendAdapter } from '@/server/compiler/queue/queue-adapter';
import { getSharedRedisQueueEngine } from '@/server/compiler/queue/redis-queue-engine';
import { validateProductionDeploymentConfig } from '@/server/config/deployment-validator';
import { getProcessInstanceId } from '@/server/observability/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function hasAuthorizedHealthToken(req: NextRequest): boolean {
  const configuredToken = process.env.ORIV_METRICS_TOKEN?.trim();
  if (!configuredToken) return false;
  const authHeader = req.headers.get('authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  return Boolean(bearerMatch && constantTimeTokenMatch(bearerMatch[1].trim(), configuredToken));
}

export async function GET(req: NextRequest) {
  const includeDiagnostics = hasAuthorizedHealthToken(req);
  const strict =
    req.nextUrl.searchParams.get('strict') === '1' || process.env.NODE_ENV === 'production';

  const queueBackend = resolveBuildQueueBackendAdapter();
  const storageAdapter = resolveArtifactStorageAdapter();
  const redisMode = queueBackend.backendId === 'redis-bullmq';

  const [queueHealth, storageHealth, isolationCaps] = await Promise.all([
    queueBackend.probeHealth({ checkConnectivity: redisMode }),
    storageAdapter.probeReadiness({
      checkConnectivity: storageAdapter.storageMode === 'cloud-object',
    }),
    getActiveCompilerIsolationProvider().probeCapabilities(),
  ]);

  let workerFleetReady = isolationCaps.available && isolationCaps.verifiedIsolation;
  let workerFleetReason = isolationCaps.reason;
  let activeWorkersCount = 0;

  if (
    redisMode &&
    queueHealth.ok &&
    !workerFleetReady &&
    process.env.ORIV_COMPILER_ISOLATION_MODE?.trim().toLowerCase() === 'distributed-worker'
  ) {
    try {
      const workers = await getSharedRedisQueueEngine().listActiveWorkers();
      const verified = workers.filter((w) => w.manifestVerified);
      activeWorkersCount = verified.length;
      workerFleetReady = verified.length > 0;
      workerFleetReason = workerFleetReady
        ? `${verified.length} verified compiler worker(s) online.`
        : 'No verified compiler worker heartbeats found in Redis.';
    } catch {
      workerFleetReady = false;
      workerFleetReason = 'Failed to query distributed compiler worker fleet.';
    }
  }

  const configReport = validateProductionDeploymentConfig(process.env, {
    strictProduction: strict,
  });

  const compilerRequired =
    strict ||
    redisMode ||
    process.env.ORIV_COMPILER_ISOLATION_MODE?.trim().toLowerCase() === 'distributed-worker';

  const ready =
    queueHealth.ok &&
    storageHealth.ok &&
    (!compilerRequired || workerFleetReady) &&
    (!strict || configReport.valid);

  return NextResponse.json(
    {
      status: ready ? 'ready' : 'not_ready',
      service: 'oriv-studio-app',
      instanceId: getProcessInstanceId(),
      checks: {
        queue: {
          ok: queueHealth.ok,
          backend: queueBackend.backendId,
          distributed: queueBackend.distributed,
          latencyMs: queueHealth.latencyMs,
          ...(includeDiagnostics ? { reason: queueHealth.reason } : {}),
        },
        storage: {
          ok: storageHealth.ok,
          mode: storageAdapter.storageMode,
          ...(includeDiagnostics ? { reason: storageHealth.reason } : {}),
        },
        compiler: {
          ok: workerFleetReady,
          required: compilerRequired,
          activeWorkersCount,
          ...(includeDiagnostics ? { reason: workerFleetReason } : {}),
        },
        config: {
          valid: configReport.valid,
          topology: configReport.topology,
          errorCount: configReport.errors.length,
          warningCount: configReport.warnings.length,
          ...(includeDiagnostics
            ? {
                errors: configReport.errors,
                warnings: configReport.warnings,
              }
            : { diagnosticsRedacted: true }),
        },
      },
      timestamp: new Date().toISOString(),
    },
    { status: ready ? 200 : 503, headers: NO_STORE_HEADERS }
  );
}
