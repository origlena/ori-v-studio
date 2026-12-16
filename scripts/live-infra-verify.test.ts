import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { NextRequest } from 'next/server';
import { TargetBoard } from '@/types';
import {
  enqueueBuildJob,
  getBuildJobById,
  getBuildQueueMetrics,
  resetBuildQueueForTesting,
  setCompilerIsolationProviderForTesting,
} from '@/server/compiler/build-queue';
import {
  readVerifiedBuildArtifact,
  setArtifactStorageAdapterForTesting,
  storeBuildArtifacts,
} from '@/server/compiler/artifacts/artifact-manager';
import { CloudObjectArtifactStorage } from '@/server/compiler/artifacts/storage-adapter';
import { ContainerCompilerIsolationProvider } from '@/server/compiler/execution/container-compiler.provider';
import { DisabledCompilerIsolationProvider } from '@/server/compiler/execution/disabled-compiler.provider';
import { LocalIsolatedWorkerProvider } from '@/server/compiler/execution/local-isolated-worker.provider';
import {
  RedisRespClient,
  RedisRespSubscriber,
} from '@/server/compiler/queue/redis-client';
import {
  RedisDistributedQueueEngine,
  resetSharedRedisQueueEngineForTesting,
} from '@/server/compiler/queue/redis-queue-engine';
import {
  CompilerWorkerDaemon,
  verifyRealLocalNamespaceIsolation,
} from '@/server/compiler/worker/compiler-worker-daemon';
import { metricsCollector, resetMetricsForTesting } from '@/server/observability/metrics';
import { GET as getArtifactsRoute } from '@/app/api/builds/[id]/artifacts/route';
import { POST as cancelBuildRoute } from '@/app/api/builds/[id]/cancel/route';
import { GET as getBuildRoute } from '@/app/api/builds/[id]/route';
import { POST as postBuildRoute } from '@/app/api/builds/route';
import { GET as getStreamRoute } from '@/app/api/builds/[id]/stream/route';

process.env.ORIV_ALLOW_TEST_PROVIDERS = '1';

const execFileAsync = promisify(execFile);
const REQUIRE_LIVE = process.env.ORIV_REQUIRE_LIVE_INFRA === '1';

function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key];
    const val = overrides[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  return fn().finally(() => {
    for (const [key, prev] of Object.entries(saved)) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });
}

async function startTcpForwardProxy(
  targetHost: string,
  targetPort: number,
  listenPort = 0
): Promise<{
  port: number;
  url: string;
  stop: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((clientSock) => {
    sockets.add(clientSock);
    const upstream = net.createConnection({ host: targetHost, port: targetPort });
    sockets.add(upstream);
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
    const cleanup = () => {
      clientSock.destroy();
      upstream.destroy();
      sockets.delete(clientSock);
      sockets.delete(upstream);
    };
    clientSock.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSock.on('close', cleanup);
    upstream.on('close', cleanup);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    url: `redis://127.0.0.1:${addr.port}/0`,
    stop: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeBuildFixture(buildId: string, userId: string, maxAttempts = 1) {
  const input = {
    projectId: `proj-${buildId}`,
    board: TargetBoard.ARDUINO_UNO,
    files: [{ path: 'sketch.ino', content: `void setup(){pinMode(13,OUTPUT);} void loop(){} // ${buildId}` }],
    libraries: [],
    optimization: 'Os' as const,
    buildFlags: [],
    verbose: false,
  };
  return {
    job: {
      buildId,
      userId,
      projectId: input.projectId,
      board: TargetBoard.ARDUINO_UNO,
      architecture: 'avr' as const,
      fqbn: 'arduino:avr:uno',
      processorId: 'atmega328p',
      toolchainVersion: 'arduino:avr@1.8.8',
      lifecycleState: 'QUEUED' as const,
      status: 'queued' as const,
      durationMs: 0,
      errorCount: 0,
      warningCount: 0,
      createdAt: new Date().toISOString(),
      logs: [`[queue] Enqueued ${buildId}`],
      diagnostics: [],
      artifacts: [],
      libraries: [],
    },
    payload: {
      buildId,
      userId,
      input,
      fqbn: 'arduino:avr:uno',
      processorId: 'atmega328p',
      mcu: 'ATmega328P',
      clockFrequency: '16MHz',
      flashSize: '32KB',
      architecture: 'avr' as const,
      attempts: 0,
      maxAttempts,
      enqueuedAtMs: Date.now(),
    },
  };
}

// ============================================================================
// 1. REAL REDIS 7.4 INTEGRATION & FAILURE RECOVERY
// ============================================================================
test('LIVE REDIS 7.4: Lua scripts, array preservation, dual-reconciler, pubsub reconnect & outage recovery', async (t) => {
  const redisUrl = process.env.ORIV_LIVE_REDIS_URL?.trim();
  if (!redisUrl) {
    if (REQUIRE_LIVE) assert.fail('ORIV_LIVE_REDIS_URL is required when ORIV_REQUIRE_LIVE_INFRA=1');
    t.skip('ORIV_LIVE_REDIS_URL not set');
    return;
  }

  const prefix = `oriv:live:redis:${crypto.randomUUID().slice(0, 8)}`;
  const client = new RedisRespClient({ url: redisUrl, commandTimeoutMs: 3_000 });
  const engine = new RedisDistributedQueueEngine({
    ORIV_REDIS_URL: redisUrl,
    ORIV_BULLMQ_PREFIX: prefix,
  });

  try {
    await client.connect();
    const serverInfo = await client.info('server');
    assert.match(serverInfo, /redis_version:7\./, 'Must run against real Redis 7.x server');

    // A. Empty & nested JSON array preservation across Lua lifecycle & SSE 'done' event
    const id1 = `live_arr_${Date.now()}`;
    const fix1 = makeBuildFixture(id1, 'live-user-1', 1);
    const enq1 = await engine.enqueue({
      ...fix1,
      fingerprint: `fp-${id1}`,
      rateLimitWindowMs: 60_000,
      rateLimitMaxBuilds: 20,
      maxQueuedGlobal: 20,
      maxUserQueued: 5,
      idempotencyTtlSec: 300,
      jobTtlSec: 3600,
    });
    assert.equal(enq1.ok, true);

    const claim1 = await engine.claimNextJob({
      workerId: 'live-wrk-1',
      maxGlobalConcurrent: 4,
      maxUserConcurrent: 1,
      maxArchConcurrent: { avr: 4, esp32: 2 },
      leaseTtlMs: 10_000,
    });
    assert.equal(claim1.claimed, true);
    if (!claim1.claimed) return;
    assert.deepEqual(claim1.job.diagnostics, []);
    assert.deepEqual(claim1.job.artifacts, []);
    assert.deepEqual(claim1.job.libraries, []);

    // Lease ownership & stage transitions
    assert.equal(await engine.renewLease(id1, 'live-wrk-1', 10_000), true);
    assert.equal(await engine.renewLease(id1, 'wrong-wrk', 10_000), false);
    const stageOk = await engine.updateJobStage(id1, 'COMPILING', 'live-wrk-1');
    assert.equal(stageOk?.lifecycleState, 'COMPILING');
    const stageWrong = await engine.updateJobStage(id1, 'LINKING', 'wrong-wrk');
    assert.equal(stageWrong?.lifecycleState, 'COMPILING');

    // Dual-reconciler safety + atomic attempts increment
    const staleNow = Date.now() + 200_000;
    const [recA, recB] = await Promise.all([
      engine.reconcileStaleJobs(staleNow, 5_000),
      engine.reconcileStaleJobs(staleNow, 5_000),
    ]);
    assert.equal(recA.recovered + recB.recovered, 1);
    assert.equal(recA.retried + recB.retried, 1);

    // Re-claim and verify attempts was atomically incremented to 1
    const claim2 = await engine.claimNextJob({
      workerId: 'live-wrk-2',
      maxGlobalConcurrent: 4,
      maxUserConcurrent: 1,
      maxArchConcurrent: { avr: 4, esp32: 2 },
      leaseTtlMs: 10_000,
    });
    assert.equal(claim2.claimed, true);
    if (!claim2.claimed) return;
    assert.equal(claim2.payload.attempts, 1);

    // Cancel vs finalize race + done SSE event empty-array preservation
    const cancelRes = await engine.cancelJob(id1, 'live-user-1');
    assert.equal(cancelRes.ok, true);
    if (cancelRes.ok) {
      assert.equal(cancelRes.job.lifecycleState, 'CANCELLED');
      assert.deepEqual(cancelRes.job.diagnostics, []);
      assert.deepEqual(cancelRes.job.artifacts, []);
    }

    const lateFinalize = await engine.finalizeJob({
      job: {
        ...claim2.job,
        lifecycleState: 'COMPLETED',
        status: 'succeeded',
        artifacts: [
          {
            fileName: 'firmware.hex',
            extension: '.hex',
            sizeBytes: 32,
            sha256: 'a'.repeat(64),
            contentType: 'text/plain',
            isPrimary: true,
            validated: true,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      },
      workerId: 'live-wrk-2',
    });
    assert.equal(lateFinalize.applied, false);
    assert.equal(lateFinalize.job.lifecycleState, 'CANCELLED');

    const events = await engine.getEventsAfter(id1, 0);
    const doneEvt = events.find((e) => e.type === 'done');
    assert.ok(doneEvt && doneEvt.build, 'Done event must exist with build snapshot');
    assert.equal(Array.isArray(doneEvt.build.diagnostics), true);
    assert.equal(Array.isArray(doneEvt.build.artifacts), true);
    assert.equal(Array.isArray(doneEvt.build.libraries), true);

    // B. Real Redis Pub/Sub multiple listeners & CLIENT KILL reconnect
    const sub = new RedisRespSubscriber({ url: redisUrl, connectTimeoutMs: 2_000 });
    const l1: string[] = [];
    const l2: string[] = [];
    const h1 = (_c: string, m: string) => l1.push(m);
    const h2 = (_c: string, m: string) => l2.push(m);
    const ch = `${prefix}:pubsub:test`;
    try {
      await sub.subscribe(ch, h1);
      await sub.subscribe(ch, h2);
      await new Promise((r) => setTimeout(r, 80));
      await client.publish(ch, 'real-msg-1');
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(l1, ['real-msg-1']);
      assert.deepEqual(l2, ['real-msg-1']);

      await sub.unsubscribe(ch, h1);
      await client.publish(ch, 'real-msg-2');
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(l1, ['real-msg-1']);
      assert.deepEqual(l2, ['real-msg-1', 'real-msg-2']);

      // Kill pubsub client connection at Redis server level and verify auto-reconnect
      await client.command(['CLIENT', 'KILL', 'TYPE', 'pubsub']);
      await new Promise((r) => setTimeout(r, 600));
      await client.publish(ch, 'real-msg-3');
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(l2, ['real-msg-1', 'real-msg-2', 'real-msg-3']);
    } finally {
      await sub.close();
    }

    // C. Real Redis failure & recovery via TCP proxy in front of Redis 7.4
    const parsedUrl = new URL(redisUrl);
    const targetPort = Number(parsedUrl.port || 6379);
    let proxy = await startTcpForwardProxy(parsedUrl.hostname || '127.0.0.1', targetPort);
    try {
      await withEnv(
        {
          ORIV_DEPLOYMENT_TOPOLOGY: 'multi-instance',
          ORIV_QUEUE_BACKEND: 'redis',
          ORIV_REDIS_URL: proxy.url,
          ORIV_BULLMQ_PREFIX: `${prefix}:proxy`,
          ORIV_REDIS_CONNECT_TIMEOUT_MS: '500',
          ORIV_REDIS_COMMAND_TIMEOUT_MS: '500',
          ORIV_COMPILER_ISOLATION_MODE: 'disabled',
        },
        async () => {
          resetSharedRedisQueueEngineForTesting();
          const pEngine = new RedisDistributedQueueEngine({
            ORIV_REDIS_URL: proxy.url,
            ORIV_BULLMQ_PREFIX: `${prefix}:proxy`,
            ORIV_REDIS_CONNECT_TIMEOUT_MS: '500',
            ORIV_REDIS_COMMAND_TIMEOUT_MS: '500',
          });
          assert.equal((await pEngine.ping()).ok, true);

          // Simulate Redis outage
          const tOutage = Date.now();
          await proxy.stop();
          const downPing = await pEngine.ping();
          assert.equal(downPing.ok, false);

          const failEnqueue = await enqueueBuildJob(
            {
              projectId: 'proj-outage',
              board: TargetBoard.ARDUINO_UNO,
              files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
              libraries: [],
              optimization: 'Os',
              buildFlags: [],
              verbose: false,
            },
            'outage-user'
          );
          assert.equal(failEnqueue.ok, false);
          if (!failEnqueue.ok) {
            assert.equal(failEnqueue.status, 503);
            assert.equal(failEnqueue.code, 'QUEUE_BACKEND_UNAVAILABLE');
          }

          // Restore Redis connectivity on the SAME proxy port and verify same client recovers automatically
          const tRecoverStart = Date.now();
          proxy = await startTcpForwardProxy(parsedUrl.hostname || '127.0.0.1', targetPort, proxy.port);
          const recoveredPing = await pEngine.ping();
          const recoveryMs = Date.now() - tRecoverStart;
          assert.equal(recoveredPing.ok, true);
          console.info(`[LIVE REDIS] outageFailClosedMs=${Date.now() - tOutage}, recoveryProbeMs=${recoveryMs}`);
          await pEngine.close();
          resetSharedRedisQueueEngineForTesting();
        }
      );
    } finally {
      await proxy.stop().catch(() => {});
    }
  } finally {
    await engine.close();
    await client.close();
  }
});

// ============================================================================
// 2. REAL S3-COMPATIBLE PROVIDER (VERSITYGW) INTEGRATION
// ============================================================================
test('LIVE S3-COMPATIBLE PROVIDER: SigV4, private ACL, pagination >1000 objects, SHA-256, signed URL expiry & rollback', async (t) => {
  const endpoint = process.env.ORIV_LIVE_S3_ENDPOINT?.trim();
  const bucket = process.env.ORIV_LIVE_S3_BUCKET?.trim() || 'oriv-live-ci-artifacts';
  const accessKeyId = process.env.ORIV_LIVE_S3_ACCESS_KEY?.trim();
  const secretAccessKey = process.env.ORIV_LIVE_S3_SECRET_KEY?.trim();

  if (!endpoint || !accessKeyId || !secretAccessKey) {
    if (REQUIRE_LIVE) assert.fail('ORIV_LIVE_S3_* env vars are required when ORIV_REQUIRE_LIVE_INFRA=1');
    t.skip('ORIV_LIVE_S3_* not configured');
    return;
  }

  const prefix = `live-s3-${crypto.randomUUID().slice(0, 8)}`;
  const storage = new CloudObjectArtifactStorage({
    ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
    ORIV_ARTIFACT_CLOUD_PROVIDER: 's3',
    ORIV_ARTIFACT_BUCKET: bucket,
    ORIV_ARTIFACT_PREFIX: prefix,
    ORIV_ARTIFACT_REGION: process.env.ORIV_LIVE_S3_REGION?.trim() || 'us-east-1',
    ORIV_ARTIFACT_ENDPOINT: endpoint,
    ORIV_ARTIFACT_FORCE_PATH_STYLE: 'true',
    ORIV_ARTIFACT_ACCESS_KEY_ID: accessKeyId,
    ORIV_ARTIFACT_SECRET_ACCESS_KEY: secretAccessKey,
  });

  const ready = await storage.probeReadiness({ checkConnectivity: true });
  assert.equal(ready.ok, true, ready.reason);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-live-s3-'));
  try {
    const validHex = ':100000000C945C000C946E000C946E000C946E00CA\n:00000001FF\n';
    const validElf = Buffer.alloc(64);
    validElf[0] = 0x7f;
    validElf[1] = 0x45;
    validElf[2] = 0x4c;
    validElf[3] = 0x46;

    await fs.writeFile(path.join(tmpDir, 'sketch.ino.hex'), validHex, 'utf8');
    await fs.writeFile(path.join(tmpDir, 'sketch.ino.elf'), validElf);

    const buildId = `live_s3_${Date.now()}`;
    const stored = await storeBuildArtifacts({
      buildId,
      sourceOutputDir: tmpDir,
      candidateFiles: ['sketch.ino.hex', 'sketch.ino.elf'],
      primaryExtension: '.hex',
      allowedExtensions: ['.hex', '.elf'],
      storageAdapter: storage,
    });
    assert.equal(stored.validationErrors.length, 0);
    assert.equal(stored.artifacts.length, 2);

    const hexMeta = stored.artifacts.find((a) => a.fileName === 'firmware.hex')!;

    // Private bucket access check: unauthenticated GET MUST fail with 403
    const unauthUrl = `${endpoint.replace(/\/+$/, '')}/${bucket}/${prefix}/${buildId}/firmware.hex`;
    const unauthResp = await fetch(unauthUrl);
    assert.equal(unauthResp.status, 403, 'Private bucket must reject unauthenticated GET');

    // Authenticated read + SHA-256 verification + tamper rejection
    const verified = await readVerifiedBuildArtifact(buildId, 'firmware.hex', hexMeta.sha256, storage);
    assert.equal(verified.ok, true);

    const tampered = await readVerifiedBuildArtifact(buildId, 'firmware.hex', 'f'.repeat(64), storage);
    assert.equal(tampered.ok, false);
    if (!tampered.ok) assert.equal(tampered.code, 'INTEGRITY_MISMATCH');

    // Short-lived signed URL + real MinIO expiration check (min clamped TTL = 30s)
    const signedUrl = await storage.getSignedDownloadUrl(buildId, 'firmware.hex', 30, 'text/plain');
    assert.ok(signedUrl);
    const signedResp = await fetch(signedUrl!);
    assert.equal(signedResp.status, 200);
    assert.equal(await signedResp.text(), validHex);

    // Pagination beyond 1000 objects (upload 1005 objects in parallel batches, then delete/prune)
    const pageBuildId = `page1005_${Date.now()}`;
    const sampleBuf = Buffer.from('ok', 'utf8');
    const sampleSha = crypto.createHash('sha256').update(sampleBuf).digest('hex');
    const totalObjs = 1005;
    for (let i = 0; i < totalObjs; i += 25) {
      const batch = Array.from({ length: Math.min(25, totalObjs - i) }, (_, j) =>
        storage.writeObject(pageBuildId, `part_${i + j}.bin`, sampleBuf, {
          contentType: 'application/octet-stream',
          sha256: sampleSha,
        })
      );
      await Promise.all(batch);
    }
    assert.equal(await storage.objectExists(pageBuildId, 'part_1004.bin'), true);

    // Wait >1s so MinIO LastModified timestamps are strictly older than 500ms, then prune
    await new Promise((r) => setTimeout(r, 1_500));
    const prunedCount = await storage.pruneExpiredBuilds(500);
    assert.ok(prunedCount >= 2, `Expected >= 2 expired builds pruned, got ${prunedCount}`);
    assert.equal(await storage.objectExists(pageBuildId, 'part_0.bin'), false);
    assert.equal(await storage.objectExists(pageBuildId, 'part_1004.bin'), false);
    assert.equal(await storage.objectExists(buildId, 'firmware.hex'), false);

    // Wait remaining time for real 30s signed URL expiration check on MinIO
    const expiryStart = Date.now();
    // Re-upload one object with a 30s presigned URL if pruned, then verify expiry after 31s
    await storage.writeObject(buildId, 'firmware.hex', Buffer.from(validHex, 'utf8'), {
      contentType: 'text/plain',
      sha256: hexMeta.sha256,
    });
    const expiringUrl = await storage.getSignedDownloadUrl(buildId, 'firmware.hex', 30, 'text/plain');
    assert.ok(expiringUrl);
    const validNow = await fetch(expiringUrl!);
    assert.equal(validNow.status, 200);
    await new Promise((r) => setTimeout(r, 31_000));
    const expiredResp = await fetch(expiringUrl!);
    assert.equal(expiredResp.status, 403, 'Presigned S3 URL must expire after 30s TTL');
    console.info(`[LIVE S3] verified=true, objectsPaginatedDeleted=${totalObjs}, signedUrlExpiryCheckMs=${Date.now() - expiryStart}`);
    await storage.deleteBuildObjects(buildId);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. REAL BUBBLEWRAP & DOCKER WORKER ISOLATION
// ============================================================================
test('LIVE ISOLATION: Real Linux Bubblewrap (bwrap) & Docker hardened worker enforcement', async (t) => {
  const testBwrap = process.env.ORIV_TEST_REAL_BWRAP === '1';
  const testDocker = process.env.ORIV_TEST_REAL_DOCKER === '1';

  if (!testBwrap && !testDocker) {
    if (REQUIRE_LIVE) assert.fail('ORIV_TEST_REAL_BWRAP=1 or ORIV_TEST_REAL_DOCKER=1 required');
    t.skip('Real host isolation flags not enabled');
    return;
  }

  // No host execution fallback check
  const disabled = new DisabledCompilerIsolationProvider();
  assert.equal((await disabled.probeCapabilities()).available, false);

  if (testBwrap) {
    const probe = await verifyRealLocalNamespaceIsolation('bwrap');
    assert.equal(probe.ok, true, probe.reason);

    const localProv = new LocalIsolatedWorkerProvider({
      env: { ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED: '1' },
    });
    const caps = await localProv.probeCapabilities();
    assert.equal(caps.available, true);
    assert.equal(caps.runtimeBinary, 'bwrap');

    // Filesystem isolation: secret created in /tmp on host MUST NOT be visible inside bwrap --tmpfs /tmp
    const hostSecret = path.join(os.tmpdir(), `oriv-host-secret-${crypto.randomUUID().slice(0, 8)}.txt`);
    await fs.writeFile(hostSecret, 'TOP_SECRET_HOST_DATA', 'utf8');

    // Network isolation: TCP listener on host 127.0.0.1 MUST be unreachable inside bwrap --unshare-all
    const tcpServer = net.createServer((s) => s.end('LEAK'));
    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', () => resolve()));
    const tcpPort = (tcpServer.address() as net.AddressInfo).port;

    try {
      const nodePrefix = path.resolve(path.dirname(process.execPath), '..');
      const bwrapCheckArgs = [
        '--unshare-all',
        '--die-with-parent',
        '--ro-bind',
        '/usr',
        '/usr',
        '--ro-bind',
        '/lib',
        '/lib',
        '--ro-bind-try',
        '/lib64',
        '/lib64',
        '--ro-bind',
        '/bin',
        '/bin',
        ...(!process.execPath.startsWith('/usr/') && !process.execPath.startsWith('/bin/')
          ? ['--ro-bind-try', nodePrefix, nodePrefix]
          : []),
        '--tmpfs',
        '/tmp',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        process.execPath,
        '-e',
        `
          const fs = require('fs');
          const net = require('net');
          let fsBlocked = false;
          try { fs.readFileSync(${JSON.stringify(hostSecret)}, 'utf8'); } catch { fsBlocked = true; }
          let roBlocked = false;
          try { fs.writeFileSync('/usr/oriv-escape-test', 'x'); } catch { roBlocked = true; }
          const sock = net.createConnection({ host: '127.0.0.1', port: ${tcpPort} });
          sock.on('connect', () => { console.error('NETWORK_LEAK'); process.exit(2); });
          sock.on('error', () => {
            if (!fsBlocked || !roBlocked) { console.error('FS_LEAK'); process.exit(3); }
            console.log(JSON.stringify({ fsBlocked, roBlocked, netBlocked: true }));
            process.exit(0);
          });
        `,
      ];
      const { stdout } = await execFileAsync('bwrap', bwrapCheckArgs, { timeout: 5_000 });
      const parsed = JSON.parse(stdout.trim()) as {
        fsBlocked: boolean;
        roBlocked: boolean;
        netBlocked: boolean;
      };
      assert.equal(parsed.fsBlocked, true);
      assert.equal(parsed.roBlocked, true);
      assert.equal(parsed.netBlocked, true);
    } finally {
      await fs.rm(hostSecret, { force: true }).catch(() => {});
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }
  }

  if (testDocker) {
    const workerImage = process.env.ORIV_DOCKER_WORKER_IMAGE?.trim() || 'oriv-compile-worker:ci';
    const { stdout: inspectOut } = await execFileAsync('docker', [
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      workerImage,
    ]);
    const imageId = inspectOut.trim();
    assert.match(imageId, /^sha256:[a-f0-9]{64}$/);

    // Healthcheck inside strict read-only/network-none/cap-drop=ALL container
    const { stdout: hcOut } = await execFileAsync('docker', [
      'run',
      '--rm',
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=64m',
      workerImage,
      '--healthcheck',
    ]);
    const hc = JSON.parse(hcOut.trim()) as { ok: boolean; manifestLibraries: number };
    assert.equal(hc.ok, true);
    assert.ok(hc.manifestLibraries > 0);

    // Mismatched digest MUST fail closed
    const badDigestProvider = new ContainerCompilerIsolationProvider({
      workerImage,
      expectedDigest: `sha256:${'0'.repeat(64)}`,
    });
    assert.equal((await badDigestProvider.probeCapabilities()).available, false);

    // Real container compilation + filesystem/network/cleanup enforcement
    const containerProvider = new ContainerCompilerIsolationProvider({
      workerImage,
    });
    const caps = await containerProvider.probeCapabilities();
    assert.equal(caps.available, true, caps.reason);

    const res = await containerProvider.execute({
      buildId: `docker_avr_${Date.now()}`,
      fqbn: 'arduino:avr:uno',
      files: [{ path: 'sketch.ino', content: 'void setup(){pinMode(13,OUTPUT);} void loop(){digitalWrite(13,HIGH);}' }],
      optimization: 'Os',
      verbose: false,
      timeoutMs: 30_000,
      signal: new AbortController().signal,
    });
    try {
      assert.equal(res.ok, true, res.stderr || res.failureReason);
      assert.ok(res.artifactFiles.includes('sketch.ino.hex'));
      assert.ok(res.artifactFiles.includes('sketch.ino.elf'));
      assert.ok(res.artifactFiles.includes('firmware.map'));
    } finally {
      await res.cleanup?.();
    }

    // Read-only rootfs + network-none direct verification inside container
    const tcpServer = net.createServer((s) => s.end('LEAK'));
    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', () => resolve()));
    const tcpPort = (tcpServer.address() as net.AddressInfo).port;
    try {
      const { stdout: isoJson } = await execFileAsync('docker', [
        'run',
        '--rm',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges:true',
        '--memory=128m',
        '--pids-limit=32',
        '--tmpfs',
        '/tmp:rw,noexec,nosuid,size=32m',
        '--entrypoint',
        'node',
        workerImage,
        '-e',
        `
          const fs = require('fs');
          const net = require('net');
          let roBlocked = false;
          try { fs.writeFileSync('/etc/oriv-test', 'x'); } catch { roBlocked = true; }
          const sock = net.createConnection({ host: '127.0.0.1', port: ${tcpPort} });
          sock.on('connect', () => process.exit(2));
          sock.on('error', () => {
            console.log(JSON.stringify({ uid: process.getuid(), roBlocked, netBlocked: true }));
            process.exit(roBlocked ? 0 : 3);
          });
        `,
      ]);
      const isoParsed = JSON.parse(isoJson.trim()) as {
        uid: number;
        roBlocked: boolean;
        netBlocked: boolean;
      };
      assert.notEqual(isoParsed.uid, 0, 'Worker container must run as non-root');
      assert.equal(isoParsed.roBlocked, true);
      assert.equal(isoParsed.netBlocked, true);
    } finally {
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }

    // Cancellation & orphan cleanup verification
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 300);
    const cancelledRes = await containerProvider.execute({
      buildId: `docker_cancel_${Date.now()}`,
      fqbn: 'arduino:avr:uno',
      files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      optimization: 'Os',
      verbose: false,
      timeoutMs: 30_000,
      signal: abortCtrl.signal,
    });
    await cancelledRes.cleanup?.();
    assert.equal(cancelledRes.cancelled, true);

    await new Promise((r) => setTimeout(r, 800));
    const { stdout: psLeftovers } = await execFileAsync('docker', [
      'ps',
      '-a',
      '--filter',
      'name=oriv-build-',
      '--format',
      '{{.Names}}',
    ]);
    assert.equal(psLeftovers.trim(), '', 'No orphan compile containers may remain after cancellation');
  }
});

// ============================================================================
// 4. BOUNDED STAGING 12-STEP E2E & PERFORMANCE / RELIABILITY BENCHMARK
// ============================================================================
test('LIVE STAGING E2E & BOUNDED PERF: Multi-instance App A/B + Worker Daemon + Real Redis 7.4 + Real MinIO S3 + Real Docker Worker', async (t) => {
  const redisUrl = process.env.ORIV_LIVE_REDIS_URL?.trim();
  const s3Endpoint = process.env.ORIV_LIVE_S3_ENDPOINT?.trim();
  const s3Bucket = process.env.ORIV_LIVE_S3_BUCKET?.trim() || 'oriv-live-ci-artifacts';
  const s3AccessKey = process.env.ORIV_LIVE_S3_ACCESS_KEY?.trim();
  const s3SecretKey = process.env.ORIV_LIVE_S3_SECRET_KEY?.trim();
  const testDocker = process.env.ORIV_TEST_REAL_DOCKER === '1';

  if (!redisUrl || !s3Endpoint || !s3AccessKey || !s3SecretKey || !testDocker) {
    if (REQUIRE_LIVE) assert.fail('Live Redis, MinIO S3, and Docker worker required for Staging E2E');
    t.skip('Live staging dependencies not all configured');
    return;
  }

  const workerImage = process.env.ORIV_DOCKER_WORKER_IMAGE?.trim() || 'oriv-compile-worker:ci';
  const prefix = `oriv:staging:e2e:${crypto.randomUUID().slice(0, 8)}`;

  const envOverrides: Record<string, string | undefined> = {
    ORIV_DEPLOYMENT_TOPOLOGY: 'multi-instance',
    ORIV_QUEUE_BACKEND: 'redis',
    ORIV_REDIS_URL: redisUrl,
    ORIV_BULLMQ_PREFIX: prefix,
    ORIV_COMPILER_ISOLATION_MODE: 'distributed-worker',
    ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
    ORIV_ARTIFACT_CLOUD_PROVIDER: 's3',
    ORIV_ARTIFACT_BUCKET: s3Bucket,
    ORIV_ARTIFACT_PREFIX: `staging-${prefix.slice(-6)}`,
    ORIV_ARTIFACT_REGION: 'us-east-1',
    ORIV_ARTIFACT_ENDPOINT: s3Endpoint,
    ORIV_ARTIFACT_FORCE_PATH_STYLE: 'true',
    ORIV_ARTIFACT_ACCESS_KEY_ID: s3AccessKey,
    ORIV_ARTIFACT_SECRET_ACCESS_KEY: s3SecretKey,
  };

  let daemon1: CompilerWorkerDaemon | null = null;
  let daemon2: CompilerWorkerDaemon | null = null;

  await withEnv(envOverrides, async () => {
    resetBuildQueueForTesting();
    resetSharedRedisQueueEngineForTesting();
    setArtifactStorageAdapterForTesting(null);
    resetMetricsForTesting();

    const containerIsolation = new ContainerCompilerIsolationProvider({ workerImage });

    daemon1 = new CompilerWorkerDaemon({
      workerId: 'staging-wrk-1',
      env: { ...process.env, ORIV_COMPILER_ISOLATION_MODE: 'container', ORIV_COMPILER_WORKER_IMAGE: workerImage },
      isolationProvider: containerIsolation,
      pollIntervalMs: 50,
      leaseTtlMs: 15_000,
      heartbeatIntervalMs: 3_000,
    });
    await daemon1.start();

    const demoHeaders = {
      origin: 'http://127.0.0.1:3101',
      host: '127.0.0.1:3101',
      'content-type': 'application/json',
      'x-ori-demo-session': '1',
    };

    // Steps 1-7: Authenticate, enqueue on App Instance A, compile inside Docker worker, upload to MinIO, verify SHA-256
    const t0 = Date.now();
    const postRes = await postBuildRoute(
      new NextRequest('http://127.0.0.1:3101/api/builds', {
        method: 'POST',
        headers: new Headers(demoHeaders),
        body: JSON.stringify({
          projectId: 'demo-staging-e2e',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: 'void setup(){pinMode(13,OUTPUT);} void loop(){digitalWrite(13,HIGH);}' }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        }),
      })
    );
    assert.equal(postRes.status, 202);
    const { build: created } = (await postRes.json()) as { build: { buildId: string } };

    // Step 8: Switch to App Instance B (reset process-local singletons) and retrieve build + artifacts
    resetSharedRedisQueueEngineForTesting();
    setCompilerIsolationProviderForTesting(null);

    interface CompletedBuildView {
      lifecycleState: string;
      durationMs: number;
      artifacts: Array<{ sha256: string }>;
    }
    let completedBuild: CompletedBuildView | null = null;
    for (let i = 0; i < 120; i++) {
      const getRes = await getBuildRoute(
        new NextRequest(`http://127.0.0.1:3102/api/builds/${created.buildId}`, {
          method: 'GET',
          headers: new Headers(demoHeaders),
        }),
        { params: Promise.resolve({ id: created.buildId }) }
      );
      assert.equal(getRes.status, 200);
      const data = (await getRes.json()) as { build: CompletedBuildView | null };
      if (data.build?.lifecycleState === 'COMPLETED') {
        completedBuild = data.build;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(completedBuild, 'Staging build must complete');
    const verifiedBuild: CompletedBuildView = completedBuild;
    assert.equal(verifiedBuild.lifecycleState, 'COMPLETED');
    assert.ok(verifiedBuild.artifacts.length >= 3);

    const artRes = await getArtifactsRoute(
      new NextRequest(`http://127.0.0.1:3102/api/builds/${created.buildId}/artifacts?demo=1`, {
        method: 'GET',
        headers: new Headers(demoHeaders),
      }),
      { params: Promise.resolve({ id: created.buildId }) }
    );
    assert.equal(artRes.status, 200);
    const hexShaHeader = artRes.headers.get('x-artifact-sha256');
    const hexBody = Buffer.from(await artRes.arrayBuffer());
    assert.equal(
      crypto.createHash('sha256').update(hexBody).digest('hex'),
      hexShaHeader
    );

    // Step 9: Reconnect SSE on Instance B
    const tSse = Date.now();
    const sseRes = await getStreamRoute(
      new NextRequest(`http://127.0.0.1:3102/api/builds/${created.buildId}/stream?demo=1`, {
        method: 'GET',
        headers: new Headers({ ...demoHeaders, 'last-event-id': '1' }),
      }),
      { params: Promise.resolve({ id: created.buildId }) }
    );
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    const sseReconnectMs = Date.now() - tSse;
    const seqs = Array.from(sseText.matchAll(/^id:\s*(\d+)/gm)).map((m) => Number(m[1]));
    assert.ok(seqs.length >= 2 && seqs.every((s, idx) => s > 1 && (idx === 0 || s > seqs[idx - 1])));

    // Step 10: Cancel active build
    const cancelPost = await postBuildRoute(
      new NextRequest('http://127.0.0.1:3101/api/builds', {
        method: 'POST',
        headers: new Headers(demoHeaders),
        body: JSON.stringify({
          projectId: 'demo-staging-cancel',
          board: TargetBoard.ARDUINO_MEGA,
          files: [{ path: 'sketch.ino', content: 'void setup(){Serial.begin(9600);} void loop(){}' }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        }),
      })
    );
    assert.equal(cancelPost.status, 202);
    const { build: cancelTarget } = (await cancelPost.json()) as { build: { buildId: string } };
    const cancelResp = await cancelBuildRoute(
      new NextRequest(`http://127.0.0.1:3102/api/builds/${cancelTarget.buildId}/cancel`, {
        method: 'POST',
        headers: new Headers(demoHeaders),
      }),
      { params: Promise.resolve({ id: cancelTarget.buildId }) }
    );
    assert.equal(cancelResp.status, 200);
    assert.equal((await getBuildJobById(cancelTarget.buildId))?.lifecycleState, 'CANCELLED');

    // Step 11: Worker restart recovery (shutdown daemon1 mid-build, start daemon2, verify completion)
    const recPost = await postBuildRoute(
      new NextRequest('http://127.0.0.1:3101/api/builds', {
        method: 'POST',
        headers: new Headers(demoHeaders),
        body: JSON.stringify({
          projectId: 'demo-staging-recover',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: 'void setup(){pinMode(12,OUTPUT);} void loop(){}' }],
          libraries: [],
          optimization: 'O2',
          buildFlags: [],
          verbose: false,
        }),
      })
    );
    assert.equal(recPost.status, 202);
    const { build: recBuild } = (await recPost.json()) as { build: { buildId: string } };

    // Wait briefly until claimed, then gracefully shut down daemon1 so it re-queues, and boot daemon2
    for (let i = 0; i < 40; i++) {
      const cur = await getBuildJobById(recBuild.buildId);
      if (cur && cur.lifecycleState !== 'QUEUED') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const tWorkerRestart = Date.now();
    await daemon1.shutdown(500);
    daemon1 = null;

    daemon2 = new CompilerWorkerDaemon({
      workerId: 'staging-wrk-2',
      env: { ...process.env, ORIV_COMPILER_ISOLATION_MODE: 'container', ORIV_COMPILER_WORKER_IMAGE: workerImage },
      isolationProvider: containerIsolation,
      pollIntervalMs: 50,
      leaseTtlMs: 15_000,
      heartbeatIntervalMs: 3_000,
    });
    await daemon2.start();

    let recDone = false;
    for (let i = 0; i < 120; i++) {
      const cur = await getBuildJobById(recBuild.buildId);
      if (cur?.lifecycleState === 'COMPLETED') {
        recDone = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(recDone, true, 'Recovered build must complete on replacement worker daemon2');
    const workerRecoveryMs = Date.now() - tWorkerRestart;

    // Step 12: Bounded concurrent multi-user load & cleanup
    const batchSubmissions = Array.from({ length: 4 }, (_, idx) =>
      enqueueBuildJob(
        {
          projectId: `demo-perf-${idx}`,
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: `void setup(){} void loop(){ /* perf ${idx} */ }` }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        },
        `perf-user-${idx % 3}`
      )
    );
    const batchOutcomes = await Promise.all(batchSubmissions);
    const acceptedIds = batchOutcomes.filter((o) => o.ok).map((o) => (o as { ok: true; job: { buildId: string } }).job.buildId);
    assert.equal(acceptedIds.length, 4);

    for (let i = 0; i < 160; i++) {
      const states = await Promise.all(acceptedIds.map((id) => getBuildJobById(id)));
      if (states.every((s) => s?.lifecycleState === 'COMPLETED')) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const finalBatch = await Promise.all(acceptedIds.map((id) => getBuildJobById(id)));
    assert.equal(finalBatch.filter((j) => j?.lifecycleState === 'COMPLETED').length, 4);

    const qMetrics = await getBuildQueueMetrics();
    assert.equal(qMetrics.queuedTotal, 0);
    assert.equal(qMetrics.activeTotal, 0);

    const snap = metricsCollector.getSnapshot();
    console.info(
      `[LIVE STAGING E2E & PERF] totalElapsedMs=${Date.now() - t0}, avgQueueLatencyMs=${snap.queueLatencyAvgMs}, avgBuildDurationMs=${snap.buildDurationAvgMs}, sseReconnectMs=${sseReconnectMs}, workerRecoveryMs=${workerRecoveryMs}, rssMb=${snap.processMemoryRssMb}, uploads=${snap.artifactUploadsTotal}`
    );

    const storage = new CloudObjectArtifactStorage(envOverrides);
    await new Promise((r) => setTimeout(r, 1_200));
    const pruned = await storage.pruneExpiredBuilds(500);
    assert.ok(pruned >= 1);

    await daemon2.shutdown(1_000);
    daemon2 = null;
  }).finally(async () => {
    if (daemon1) await (daemon1 as CompilerWorkerDaemon).shutdown(500).catch(() => {});
    if (daemon2) await (daemon2 as CompilerWorkerDaemon).shutdown(500).catch(() => {});
    resetBuildQueueForTesting();
    resetSharedRedisQueueEngineForTesting();
    setArtifactStorageAdapterForTesting(null);
  });
});
