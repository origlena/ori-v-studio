import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { NextRequest } from 'next/server';
import { TargetBoard } from '@/types';
import {
  resetBuildQueueForTesting,
  setCompilerIsolationProviderForTesting,
  enqueueBuildJob,
  getBuildJobById,
  getBuildQueueMetrics,
  listUserBuildHistory,
} from '@/server/compiler/build-queue';
import { MockCompilerIsolationProvider } from '@/server/compiler/execution/mock-compiler.provider';
import { ContainerCompilerIsolationProvider } from '@/server/compiler/execution/container-compiler.provider';
import {
  CloudObjectArtifactStorage,
} from '@/server/compiler/artifacts/storage-adapter';
import {
  readVerifiedBuildArtifact,
  setArtifactStorageAdapterForTesting,
  storeBuildArtifacts,
} from '@/server/compiler/artifacts/artifact-manager';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  RedisRespClient,
  RedisRespSubscriber,
  tryParseRespFrame,
} from '@/server/compiler/queue/redis-client';
import {
  RedisDistributedQueueEngine,
  resetSharedRedisQueueEngineForTesting,
} from '@/server/compiler/queue/redis-queue-engine';
import {
  CompilerWorkerDaemon,
  verifyRealLocalNamespaceIsolation,
} from '@/server/compiler/worker/compiler-worker-daemon';
import { validateProductionDeploymentConfig } from '@/server/config/deployment-validator';
import {
  logStructured,
  setLogSinkForTesting,
  type StructuredLogEntry,
} from '@/server/observability/logger';
import { metricsCollector, resetMetricsForTesting } from '@/server/observability/metrics';
import { GET as getLiveHealthRoute } from '@/app/api/health/live/route';
import { GET as getReadyHealthRoute } from '@/app/api/health/ready/route';
import { GET as getMetricsHealthRoute } from '@/app/api/health/metrics/route';
import { POST as postBuildRoute } from '@/app/api/builds/route';
import { GET as getBuildRoute } from '@/app/api/builds/[id]/route';
import { POST as cancelBuildRoute } from '@/app/api/builds/[id]/cancel/route';
import { GET as getStreamRoute } from '@/app/api/builds/[id]/stream/route';
import { GET as getArtifactsRoute } from '@/app/api/builds/[id]/artifacts/route';
import { Resp2TestServer } from './helpers/resp2-test-server';
import { S3TestServer } from './helpers/s3-test-server';
import { GcsTestServer } from './helpers/gcs-test-server';

process.env.ORIV_ALLOW_TEST_PROVIDERS = '1';

const execFileAsync = promisify(execFile);

const VALID_HEX = ':100000000C945C000C946E000C946E000C946E00CA\n:00000001FF\n';
const VALID_ELF = (() => {
  const b = Buffer.alloc(64);
  b[0] = 0x7f;
  b[1] = 0x45;
  b[2] = 0x4c;
  b[3] = 0x46;
  return b;
})();
const VALID_MAP = 'Memory Configuration\n.text 0x0000 0x200\n';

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

test('Phase 10 Redis Queue: TCP RESP2 auth, atomic claim, concurrency caps, lease heartbeat, crash recovery & DLQ', async () => {
  const redisServer = new Resp2TestServer({ password: 'test-redis-secret-pw' });
  await redisServer.start();
  const client = new RedisRespClient({ url: redisServer.url });
  const engine = new RedisDistributedQueueEngine({
    ORIV_REDIS_URL: redisServer.url,
    ORIV_BULLMQ_PREFIX: 'oriv:test:q1',
  });

  try {
    await client.connect();
    assert.equal(await client.ping(), 'PONG');

    const makePayload = (buildId: string, userId: string, arch: 'avr' | 'esp32' = 'avr') => ({
      job: {
        buildId,
        projectId: 'proj-q',
        userId,
        board: TargetBoard.ARDUINO_UNO,
        fqbn: 'arduino:avr:uno',
        processorId: 'atmega328p',
        architecture: arch,
        toolchainVersion: 'arduino:avr@1.8.8',
        status: 'queued' as const,
        lifecycleState: 'QUEUED' as const,
        durationMs: 0,
        errorCount: 0,
        warningCount: 0,
        diagnostics: [],
        artifacts: [],
        libraries: [],
        logs: [`[queue] ${buildId}`],
        createdAt: new Date().toISOString(),
      },
      payload: {
        buildId,
        userId,
        input: {
          projectId: 'proj-q',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: `void setup(){} void loop(){} // ${buildId}` }],
          libraries: [],
          optimization: 'Os' as const,
          buildFlags: [],
          verbose: false,
        },
        fqbn: 'arduino:avr:uno',
        processorId: 'atmega328p',
        mcu: 'ATmega328P',
        clockFrequency: '16MHz',
        flashSize: '32KB',
        architecture: arch,
        attempts: 0,
        maxAttempts: 1,
        enqueuedAtMs: Date.now(),
      },
      fingerprint: `fp_${buildId}`,
      rateLimitWindowMs: 300_000,
      rateLimitMaxBuilds: 12,
      maxQueuedGlobal: 10,
      maxUserQueued: 3,
      idempotencyTtlSec: 600,
      jobTtlSec: 3600,
    });

    // Enqueue 2 jobs for user-1 with same idempotencyKey -> deduplicated
    const base1 = makePayload('bld_p10_01', 'user-1');
    const enq1 = await engine.enqueue({ ...base1, idempotencyKey: 'idem-key-01' });
    assert.equal(enq1.ok, true);
    if (enq1.ok) assert.equal(enq1.deduplicated, false);

    const enq1Dup = await engine.enqueue({
      ...makePayload('bld_p10_01_dup', 'user-1'),
      idempotencyKey: 'idem-key-01',
    });
    assert.equal(enq1Dup.ok, true);
    if (enq1Dup.ok) {
      assert.equal(enq1Dup.deduplicated, true);
      assert.equal(enq1Dup.job.buildId, 'bld_p10_01');
    }

    // Enqueue second and third job for user-1 (hits maxUserQueued=3 on 4th when 1 is active/pending)
    await engine.enqueue(makePayload('bld_p10_02', 'user-1'));
    await engine.enqueue(makePayload('bld_p10_03', 'user-2'));

    // Backpressure check: user-1 already has 2 queued, add 1 more (3rd), then 4th fails with 429 USER_QUEUE_LIMIT_REACHED
    const u1Third = await engine.enqueue(makePayload('bld_p10_04', 'user-1'));
    assert.equal(u1Third.ok, true);
    const u1Fourth = await engine.enqueue(makePayload('bld_p10_05', 'user-1'));
    assert.equal(u1Fourth.ok, false);
    if (!u1Fourth.ok) {
      assert.equal(u1Fourth.status, 429);
      assert.equal(u1Fourth.code, 'USER_QUEUE_LIMIT_REACHED');
    }

    // Claim #1: user-1 gets bld_p10_01
    const c1 = await engine.claimNextJob({
      workerId: 'wrk-a',
      maxGlobalConcurrent: 4,
      maxUserConcurrent: 1,
      maxArchConcurrent: { avr: 4, esp32: 2 },
      leaseTtlMs: 5_000,
    });
    assert.equal(c1.claimed, true);
    if (c1.claimed) assert.equal(c1.job.buildId, 'bld_p10_01');

    // Claim #2: user-1 is capped at maxUserConcurrent=1, so user-2's bld_p10_03 is claimed next!
    const c2 = await engine.claimNextJob({
      workerId: 'wrk-b',
      maxGlobalConcurrent: 4,
      maxUserConcurrent: 1,
      maxArchConcurrent: { avr: 4, esp32: 2 },
      leaseTtlMs: 5_000,
    });
    assert.equal(c2.claimed, true);
    if (c2.claimed) assert.equal(c2.job.buildId, 'bld_p10_03');

    // Heartbeat renewal succeeds for owner wrk-a and fails for wrong worker wrk-other
    assert.equal(await engine.renewLease('bld_p10_01', 'wrk-a', 5_000), true);
    assert.equal(await engine.renewLease('bld_p10_01', 'wrk-other', 5_000), false);

    // Simulate worker crash: expire lease by jumping time forward -> attempt 0 retries back to QUEUED
    const rec1 = await engine.reconcileStaleJobs(Date.now() + 20_000, 120_000);
    assert.equal(rec1.recovered, 2);
    assert.equal(rec1.retried, 2);

    const job1AfterRetry = await engine.getJob('bld_p10_01');
    assert.equal(job1AfterRetry?.lifecycleState, 'QUEUED');

    // Re-claim pending jobs (maxUserConcurrent: 4 so bld_p10_02, bld_p10_04, and retried bld_p10_01 are all claimed) and expire leases
    const claimedIds: string[] = [];
    for (let k = 0; k < 4; k++) {
      const claim = await engine.claimNextJob({
        workerId: 'wrk-c',
        maxGlobalConcurrent: 6,
        maxUserConcurrent: 4,
        maxArchConcurrent: { avr: 6, esp32: 2 },
        leaseTtlMs: 5_000,
      });
      if (claim.claimed) claimedIds.push(claim.job.buildId);
    }
    assert.ok(claimedIds.includes('bld_p10_01'));

    const rec2 = await engine.reconcileStaleJobs(Date.now() + 200_000, 120_000);
    assert.ok(rec2.deadLettered >= 1);

    const failedJob = await engine.getJob('bld_p10_01');
    assert.equal(failedJob?.lifecycleState, 'FAILED');
    assert.equal(failedJob?.failureCode, 'WORKER_CRASH_RECOVERED');

    const dlq = await engine.listDeadLetters(10);
    assert.ok(dlq.some((d) => d.buildId === 'bld_p10_01' && d.failureCode === 'WORKER_CRASH_RECOVERED'));

    // Finalize guard: never allow COMPLETED without verified artifacts
    const emptyCompleteJob = {
      ...makePayload('bld_no_art', 'user-3').job,
      lifecycleState: 'COMPLETED' as const,
      status: 'succeeded' as const,
    };
    const finalizedEmpty = await engine.finalizeJob({
      job: emptyCompleteJob,
      workerId: 'wrk-c',
    });
    assert.equal(finalizedEmpty.job.lifecycleState, 'FAILED');
    assert.equal(finalizedEmpty.job.failureCode, 'ARTIFACT_VERIFICATION_REQUIRED');
  } finally {
    await engine.close();
    await client.close();
    await redisServer.stop();
  }
});

test('Phase 10 Cloud Artifact Storage: SigV4 upload/download, signed URL TTL clamping, tampering detection & interrupted upload rollback', async () => {
  const s3Server = new S3TestServer();
  await s3Server.start();

  const storage = new CloudObjectArtifactStorage({
    ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
    ORIV_ARTIFACT_CLOUD_PROVIDER: 's3',
    ORIV_ARTIFACT_BUCKET: 'oriv-private-artifacts',
    ORIV_ARTIFACT_PREFIX: 'firmware-artifacts',
    ORIV_ARTIFACT_REGION: 'us-east-1',
    ORIV_ARTIFACT_ENDPOINT: s3Server.endpoint,
    ORIV_ARTIFACT_FORCE_PATH_STYLE: 'true',
    ORIV_ARTIFACT_ACCESS_KEY_ID: 'test-ak',
    ORIV_ARTIFACT_SECRET_ACCESS_KEY: 'test-sk',
  });

  const workerOut = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-p10-cloud-out-'));

  try {
    const ready = await storage.probeReadiness({ checkConnectivity: true });
    assert.equal(ready.ok, true);

    await fs.writeFile(path.join(workerOut, 'sketch.ino.hex'), VALID_HEX, 'utf8');
    await fs.writeFile(path.join(workerOut, 'sketch.ino.elf'), VALID_ELF);
    await fs.writeFile(path.join(workerOut, 'firmware.map'), VALID_MAP, 'utf8');

    const buildId = 'bld_cloud_01';
    const stored = await storeBuildArtifacts({
      buildId,
      sourceOutputDir: workerOut,
      candidateFiles: ['sketch.ino.hex', 'sketch.ino.elf', 'firmware.map'],
      primaryExtension: '.hex',
      allowedExtensions: ['.hex', '.elf', '.map'],
      storageAdapter: storage,
    });
    assert.equal(stored.validationErrors.length, 0);
    assert.equal(stored.artifacts.length, 3);

    const hexMeta = stored.artifacts.find((a) => a.fileName === 'firmware.hex')!;
    const downloaded = await readVerifiedBuildArtifact(
      buildId,
      'firmware.hex',
      hexMeta.sha256,
      storage
    );
    assert.equal(downloaded.ok, true);
    if (downloaded.ok) {
      assert.equal(downloaded.sha256, hexMeta.sha256);
    }

    // Tampered expected SHA-256 -> INTEGRITY_MISMATCH
    const tampered = await readVerifiedBuildArtifact(
      buildId,
      'firmware.hex',
      '0'.repeat(64),
      storage
    );
    assert.equal(tampered.ok, false);
    if (!tampered.ok) {
      assert.equal(tampered.code, 'INTEGRITY_MISMATCH');
    }

    // Signed URL TTL clamping [30..300] and real HTTP download via presigned URL
    const shortUrl = await storage.getSignedDownloadUrl(buildId, 'firmware.hex', 5, 'text/plain');
    assert.ok(shortUrl);
    assert.match(shortUrl!, /X-Amz-Expires=30(&|$)/);

    const longUrl = await storage.getSignedDownloadUrl(buildId, 'firmware.hex', 99999, 'text/plain');
    assert.ok(longUrl);
    assert.match(longUrl!, /X-Amz-Expires=300(&|$)/);

    const presignedResp = await fetch(shortUrl!);
    assert.equal(presignedResp.status, 200);
    assert.equal(await presignedResp.text(), VALID_HEX);

    // Path traversal rejection
    await assert.rejects(() => storage.readObject(buildId, '../secret.hex'));
    await assert.rejects(() => storage.readObject('../evil', 'firmware.hex'));

    // Interrupted upload recovery: fail second file PutObject -> rolls back first file!
    const failBuildId = 'bld_cloud_interrupted';
    s3Server.failNextPutForFile = 'firmware.elf';
    const failStore = await storeBuildArtifacts({
      buildId: failBuildId,
      sourceOutputDir: workerOut,
      candidateFiles: ['sketch.ino.hex', 'sketch.ino.elf'],
      primaryExtension: '.hex',
      allowedExtensions: ['.hex', '.elf'],
      storageAdapter: storage,
    });
    assert.equal(failStore.artifacts.length, 0);
    assert.ok(failStore.validationErrors.length > 0);
    assert.equal(await storage.objectExists(failBuildId, 'firmware.hex'), false);

    // Retention pruning
    const objKey = 'oriv-private-artifacts/firmware-artifacts/bld_cloud_01/firmware.hex';
    const entry = s3Server.objects.get(objKey)!;
    entry.lastModified = new Date(Date.now() - 10 * 60 * 60 * 1000);
    const pruned = await storage.pruneExpiredBuilds(6 * 60 * 60 * 1000);
    assert.equal(pruned, 1);
    assert.equal(await storage.objectExists(buildId, 'firmware.hex'), false);
  } finally {
    await fs.rm(workerOut, { recursive: true, force: true });
    await s3Server.stop();
  }
});

test('Phase 10 Multi-Instance End-to-End: App A enqueues -> Worker Daemon compiles & uploads to Cloud S3 -> App B streams SSE (Last-Event-ID), cancels & downloads', async () => {
  const redisServer = new Resp2TestServer();
  const s3Server = new S3TestServer();
  await Promise.all([redisServer.start(), s3Server.start()]);

  const envOverrides: Record<string, string | undefined> = {
    ORIV_DEPLOYMENT_TOPOLOGY: 'multi-instance',
    ORIV_QUEUE_BACKEND: 'redis',
    ORIV_REDIS_URL: redisServer.url,
    ORIV_BULLMQ_PREFIX: 'oriv:e2e:multi',
    ORIV_COMPILER_ISOLATION_MODE: 'distributed-worker',
    ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
    ORIV_ARTIFACT_CLOUD_PROVIDER: 's3',
    ORIV_ARTIFACT_BUCKET: 'oriv-e2e-bucket',
    ORIV_ARTIFACT_PREFIX: 'firmware-artifacts',
    ORIV_ARTIFACT_REGION: 'us-east-1',
    ORIV_ARTIFACT_ENDPOINT: s3Server.endpoint,
    ORIV_ARTIFACT_FORCE_PATH_STYLE: 'true',
    ORIV_ARTIFACT_ACCESS_KEY_ID: 'e2e-ak',
    ORIV_ARTIFACT_SECRET_ACCESS_KEY: 'e2e-sk',
  };

  let daemon: CompilerWorkerDaemon | null = null;

  await withEnv(envOverrides, async () => {
    resetBuildQueueForTesting();
    resetSharedRedisQueueEngineForTesting();
    setArtifactStorageAdapterForTesting(null);

    const mockProvider = new MockCompilerIsolationProvider(async (req, outDir) => {
      if (req.files.some((f) => f.content.includes('SLOW_BUILD'))) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 4_000);
          req.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(new Error('ABORTED_BY_CANCEL'));
            },
            { once: true }
          );
        }).catch(() => {});
        if (req.signal.aborted) {
          return {
            ok: false,
            exitCode: null,
            timedOut: false,
            cancelled: true,
            outputDir: null,
            artifactFiles: [],
            stdout: '',
            stderr: '',
          };
        }
      }
      await fs.writeFile(path.join(outDir, 'sketch.ino.hex'), VALID_HEX, 'utf8');
      await fs.writeFile(path.join(outDir, 'sketch.ino.elf'), VALID_ELF);
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        outputDir: outDir,
        artifactFiles: ['sketch.ino.hex', 'sketch.ino.elf'],
        stdout: 'Sketch uses 128 bytes (0%) of program storage space.\n',
        stderr: '',
      };
    });

    daemon = new CompilerWorkerDaemon({
      workerId: 'wrk-e2e-01',
      isolationProvider: mockProvider,
      pollIntervalMs: 40,
      leaseTtlMs: 15_000,
      heartbeatIntervalMs: 4_000,
      healthPort: 0,
    });
    await daemon.start();

    const demoHeaders = {
      origin: 'http://localhost:3000',
      host: 'localhost:3000',
      'content-type': 'application/json',
      'x-ori-demo-session': '1',
    };

    // 1. Instance A submits build via POST /api/builds
    const postRes = await postBuildRoute(
      new NextRequest('http://localhost:3000/api/builds', {
        method: 'POST',
        headers: new Headers(demoHeaders),
        body: JSON.stringify({
          projectId: 'demo-multi-1',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        }),
      })
    );
    assert.equal(postRes.status, 202);
    const { build: created } = (await postRes.json()) as { build: { buildId: string } };

    // Simulate switching to Instance B by resetting process-local singletons!
    resetSharedRedisQueueEngineForTesting();
    setCompilerIsolationProviderForTesting(null);

    // 2. Instance B polls GET /api/builds/[id] until COMPLETED
    let buildB: { lifecycleState: string } | null = null;
    for (let i = 0; i < 60; i++) {
      const getRes = await getBuildRoute(
        new NextRequest(`http://localhost:3000/api/builds/${created.buildId}`, {
          method: 'GET',
          headers: new Headers(demoHeaders),
        }),
        { params: Promise.resolve({ id: created.buildId }) }
      );
      assert.equal(getRes.status, 200);
      const json = (await getRes.json()) as { build: { lifecycleState: string } };
      buildB = json.build;
      if (buildB.lifecycleState === 'COMPLETED') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(buildB?.lifecycleState, 'COMPLETED');

    // 3. Instance B replays SSE events with Last-Event-ID=1 and confirms monotonic seq > 1
    const sseRes = await getStreamRoute(
      new NextRequest(`http://localhost:3000/api/builds/${created.buildId}/stream?demo=1`, {
        method: 'GET',
        headers: new Headers({ ...demoHeaders, 'last-event-id': '1' }),
      }),
      { params: Promise.resolve({ id: created.buildId }) }
    );
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    const seqIds = Array.from(sseText.matchAll(/^id:\s*(\d+)/gm)).map((m) => Number(m[1]));
    assert.ok(seqIds.length >= 2);
    assert.ok(seqIds.every((s, idx) => s > 1 && (idx === 0 || s > seqIds[idx - 1])));

    // 4. Instance B downloads verified artifact & short-lived signed URL
    const artRes = await getArtifactsRoute(
      new NextRequest(`http://localhost:3000/api/builds/${created.buildId}/artifacts?demo=1`, {
        method: 'GET',
        headers: new Headers(demoHeaders),
      }),
      { params: Promise.resolve({ id: created.buildId }) }
    );
    assert.equal(artRes.status, 200);
    assert.equal(await artRes.text(), VALID_HEX);

    const signedRes = await getArtifactsRoute(
      new NextRequest(
        `http://localhost:3000/api/builds/${created.buildId}/artifacts?demo=1&signedUrl=1`,
        { method: 'GET', headers: new Headers(demoHeaders) }
      ),
      { params: Promise.resolve({ id: created.buildId }) }
    );
    assert.equal(signedRes.status, 200);
    const signedJson = (await signedRes.json()) as { signedUrl: string; expiresInSeconds: number };
    assert.match(signedJson.signedUrl, /X-Amz-Signature=/);

    // 5. Cross-instance cancellation: Instance A submits SLOW_BUILD, Instance B cancels it
    const slowRes = await postBuildRoute(
      new NextRequest('http://localhost:3000/api/builds', {
        method: 'POST',
        headers: new Headers(demoHeaders),
        body: JSON.stringify({
          projectId: 'demo-multi-cancel',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: '// SLOW_BUILD\nvoid setup(){} void loop(){}' }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        }),
      })
    );
    assert.equal(slowRes.status, 202);
    const { build: slowBuild } = (await slowRes.json()) as { build: { buildId: string } };

    // Wait until worker claims it
    for (let i = 0; i < 40; i++) {
      const cur = await getBuildJobById(slowBuild.buildId);
      if (cur && cur.lifecycleState !== 'QUEUED') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Instance B cancels via POST /api/builds/[id]/cancel
    const cancelRes = await cancelBuildRoute(
      new NextRequest(`http://localhost:3000/api/builds/${slowBuild.buildId}/cancel`, {
        method: 'POST',
        headers: new Headers(demoHeaders),
      }),
      { params: Promise.resolve({ id: slowBuild.buildId }) }
    );
    assert.equal(cancelRes.status, 200);
    const cancelledJob = await getBuildJobById(slowBuild.buildId);
    assert.equal(cancelledJob?.lifecycleState, 'CANCELLED');

    const history = await listUserBuildHistory('demo-user');
    assert.ok(history.some((h) => h.buildId === created.buildId));

    await daemon.shutdown(2_000);
    daemon = null;
  }).finally(async () => {
    if (daemon) await (daemon as CompilerWorkerDaemon).shutdown(1_000);
    resetBuildQueueForTesting();
    resetSharedRedisQueueEngineForTesting();
    setArtifactStorageAdapterForTesting(null);
    await Promise.all([redisServer.stop(), s3Server.stop()]);
  });
});

test('Phase 10 Worker Hardening, Health Endpoints, Observability Redaction & Config Validation', async () => {
  // 1. Worker --healthcheck verification (pass when toolchain + manifest exist, fail when missing)
  const fakeToolchain = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-hc-tc-'));
  try {
    await fs.mkdir(path.join(fakeToolchain, 'bin'), { recursive: true });
    await fs.writeFile(path.join(fakeToolchain, 'bin', 'arduino-cli'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    await fs.writeFile(
      path.join(fakeToolchain, 'manifest.json'),
      JSON.stringify({ schemaVersion: 1, libraries: [{ name: 'Servo', version: '1.3.0' }] })
    );
    const { stdout } = await execFileAsync(
      process.execPath,
      ['workers/compile-worker/worker.mjs', '--healthcheck'],
      {
        env: {
          ...process.env,
          ORIV_TOOLCHAIN_ROOT: fakeToolchain,
          ARDUINO_CLI_BIN: path.join(fakeToolchain, 'bin', 'arduino-cli'),
        },
      }
    );
    const hc = JSON.parse(stdout.trim()) as { ok: boolean; manifestLibraries: number };
    assert.equal(hc.ok, true);
    assert.equal(hc.manifestLibraries, 1);

    await assert.rejects(() =>
      execFileAsync(process.execPath, ['workers/compile-worker/worker.mjs', '--healthcheck'], {
        env: {
          ...process.env,
          ORIV_TOOLCHAIN_ROOT: '/nonexistent-oriv-tc',
          ARDUINO_CLI_BIN: '/nonexistent-oriv-tc/bin/arduino-cli',
        },
      })
    );
  } finally {
    await fs.rm(fakeToolchain, { recursive: true, force: true });
  }

  // 2. Container provider digest pinning fails closed when runtime unavailable
  const containerProv = new ContainerCompilerIsolationProvider({
    env: {
      ORIV_COMPILER_ISOLATION_MODE: 'container',
      ORIV_COMPILER_WORKER_IMAGE: 'oriv-compile-worker:latest',
      ORIV_COMPILER_WORKER_DIGEST: 'sha256:deadbeef',
    },
  });
  const caps = await containerProv.probeCapabilities();
  assert.equal(caps.available, false);

  // 3. Structured logger redacts secrets, URL passwords, Bearer tokens, private keys, and source files
  const captured: StructuredLogEntry[] = [];
  setLogSinkForTesting((entry) => captured.push(entry));
  try {
    logStructured('info', 'audit.secret_test', 'Connecting to redis://:supersecret@redis.internal:6379 Bearer eyJhbGciOiJIUzI1NiJ9', {
      buildId: 'bld_log_01',
      apiKey: 'AIzaSyFakeKey123',
      files: [{ path: 'sketch.ino', content: 'SECRET_FIRMWARE_CODE' }],
      privateKey: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
    });
    assert.equal(captured.length, 1);
    const serialized = JSON.stringify(captured[0]);
    assert.equal(serialized.includes('supersecret'), false);
    assert.equal(serialized.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(serialized.includes('AIzaSyFakeKey123'), false);
    assert.equal(serialized.includes('SECRET_FIRMWARE_CODE'), false);
    assert.equal(serialized.includes('BEGIN PRIVATE KEY'), false);
  } finally {
    setLogSinkForTesting(null);
  }

  // 4. Health & Metrics endpoints
  resetMetricsForTesting();
  metricsCollector.recordBuildEnqueued('avr');
  const liveRes = await getLiveHealthRoute();
  assert.equal(liveRes.status, 200);

  await withEnv(
    {
      ORIV_QUEUE_BACKEND: 'redis',
      ORIV_REDIS_URL: undefined,
      REDIS_URL: undefined,
    },
    async () => {
      const unreadyRes = await getReadyHealthRoute(
        new NextRequest('http://localhost:3000/api/health/ready')
      );
      assert.equal(unreadyRes.status, 503);
    }
  );

  await withEnv(
    {
      ORIV_METRICS_TOKEN: 'test-metrics-bearer-token-24chars',
    },
    async () => {
      const unauthMetrics = await getMetricsHealthRoute(
        new NextRequest('http://localhost:3000/api/health/metrics')
      );
      assert.equal(unauthMetrics.status, 401);

      const authProm = await getMetricsHealthRoute(
        new NextRequest('http://localhost:3000/api/health/metrics?format=prometheus', {
          headers: { authorization: 'Bearer test-metrics-bearer-token-24chars' },
        })
      );
      assert.equal(authProm.status, 200);
      const promText = await authProm.text();
      assert.match(promText, /oriv_builds_enqueued_total 1/);
    }
  );

  // 5. Deployment config validator
  const invalidMulti = validateProductionDeploymentConfig(
    {
      NODE_ENV: 'production',
      ORIV_DEPLOYMENT_TOPOLOGY: 'multi-instance',
      ORIV_QUEUE_BACKEND: 'in-memory',
      ORIV_ARTIFACT_STORAGE_MODE: 'local-temp',
      ORIV_COMPILER_ISOLATION_MODE: 'disabled',
    },
    { role: 'app', strictProduction: true }
  );
  assert.equal(invalidMulti.valid, false);
  assert.ok(invalidMulti.errors.length >= 3);

  const validMulti = validateProductionDeploymentConfig(
    {
      NODE_ENV: 'production',
      ORIV_DEPLOYMENT_TOPOLOGY: 'multi-instance',
      ORIV_QUEUE_BACKEND: 'redis',
      ORIV_REDIS_URL: 'rediss://:strongpass@redis.internal:6380/0',
      ORIV_COMPILER_ISOLATION_MODE: 'distributed-worker',
      ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
      ORIV_ARTIFACT_BUCKET: 'oriv-prod-artifacts',
      ORIV_ARTIFACT_ACCESS_KEY_ID: 'ak',
      ORIV_ARTIFACT_SECRET_ACCESS_KEY: 'sk',
      ORIV_METRICS_TOKEN: 'metrics-token-at-least-24-characters',
      AUTH_RATE_LIMIT_FAIL_CLOSED: 'true',
    },
    { role: 'app', strictProduction: true }
  );
  assert.equal(validMulti.valid, true);
  assert.equal(validMulti.checks.firebase.deploymentOnHold, true);
});

test('Phase 10 Bounded Load & Reliability Benchmark: concurrent multi-user builds, backpressure & memory bounds', async () => {
  const redisServer = new Resp2TestServer();
  const s3Server = new S3TestServer();
  await Promise.all([redisServer.start(), s3Server.start()]);

  let daemon: CompilerWorkerDaemon | null = null;

  await withEnv(
    {
      ORIV_DEPLOYMENT_TOPOLOGY: 'multi-instance',
      ORIV_QUEUE_BACKEND: 'redis',
      ORIV_REDIS_URL: redisServer.url,
      ORIV_BULLMQ_PREFIX: 'oriv:bench',
      ORIV_COMPILER_ISOLATION_MODE: 'distributed-worker',
      ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
      ORIV_ARTIFACT_CLOUD_PROVIDER: 's3',
      ORIV_ARTIFACT_BUCKET: 'oriv-bench-bucket',
      ORIV_ARTIFACT_PREFIX: 'firmware-artifacts',
      ORIV_ARTIFACT_REGION: 'us-east-1',
      ORIV_ARTIFACT_ENDPOINT: s3Server.endpoint,
      ORIV_ARTIFACT_FORCE_PATH_STYLE: 'true',
      ORIV_ARTIFACT_ACCESS_KEY_ID: 'bench-ak',
      ORIV_ARTIFACT_SECRET_ACCESS_KEY: 'bench-sk',
    },
    async () => {
      resetBuildQueueForTesting();
      resetSharedRedisQueueEngineForTesting();
      resetMetricsForTesting();

      const fastMock = new MockCompilerIsolationProvider(async (_req, outDir) => {
        await new Promise((r) => setTimeout(r, 15));
        await fs.writeFile(path.join(outDir, 'sketch.ino.hex'), VALID_HEX, 'utf8');
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          outputDir: outDir,
          artifactFiles: ['sketch.ino.hex'],
          stdout: 'Sketch uses 64 bytes (0%) of program storage space.\n',
          stderr: '',
        };
      });

      daemon = new CompilerWorkerDaemon({
        workerId: 'wrk-bench-01',
        isolationProvider: fastMock,
        pollIntervalMs: 15,
        leaseTtlMs: 15_000,
        heartbeatIntervalMs: 5_000,
      });
      await daemon.start();

      const t0 = Date.now();
      const submittedIds: string[] = [];
      let rejectedBackpressure = 0;

      // Submit 8 builds across 4 distinct users concurrently (bounded workload)
      const submissions = Array.from({ length: 8 }, (_, idx) => {
        const userId = `bench-user-${idx % 4}`;
        return enqueueBuildJob(
          {
            projectId: `bench-proj-${idx}`,
            board: TargetBoard.ARDUINO_UNO,
            files: [{ path: 'sketch.ino', content: `void setup(){} void loop(){ /* ${idx} */ }` }],
            libraries: [],
            optimization: 'Os',
            buildFlags: [],
            verbose: false,
          },
          userId
        );
      });

      const outcomes = await Promise.all(submissions);
      for (const out of outcomes) {
        if (out.ok) submittedIds.push(out.job.buildId);
        else rejectedBackpressure += 1;
      }

      // Wait for all accepted builds to complete
      for (let tick = 0; tick < 120; tick++) {
        const jobs = await Promise.all(submittedIds.map((id) => getBuildJobById(id)));
        if (jobs.every((j) => j && j.lifecycleState === 'COMPLETED')) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const elapsedMs = Date.now() - t0;
      const finalJobs = await Promise.all(submittedIds.map((id) => getBuildJobById(id)));
      const completedCount = finalJobs.filter((j) => j?.lifecycleState === 'COMPLETED').length;
      assert.equal(completedCount, submittedIds.length);
      assert.ok(submittedIds.length >= 6);

      const qMetrics = await getBuildQueueMetrics();
      assert.equal(qMetrics.queuedTotal, 0);
      assert.equal(qMetrics.activeTotal, 0);

      const snap = metricsCollector.getSnapshot();
      assert.ok(snap.processMemoryRssMb < 1024);

      console.info(
        `[PHASE10 BENCHMARK] completed=${completedCount}/${outcomes.length}, backpressureRejected=${rejectedBackpressure}, elapsedMs=${elapsedMs}, avgQueueWaitMs=${snap.queueLatencyAvgMs}, avgBuildMs=${snap.buildDurationAvgMs}, rssMb=${snap.processMemoryRssMb}`
      );

      await daemon.shutdown(2_000);
      daemon = null;
    }
  ).finally(async () => {
    if (daemon) await (daemon as CompilerWorkerDaemon).shutdown(1_000);
    resetBuildQueueForTesting();
    resetSharedRedisQueueEngineForTesting();
    await Promise.all([redisServer.stop(), s3Server.stop()]);
  });
});

test('Phase 10 Fail-Closed Unreachable Redis & Worker Daemon HTTP Health/Ready/Metrics Probes', async () => {
  // 1. Unreachable Redis port MUST fail closed (503 QUEUE_BACKEND_UNAVAILABLE), never falling back to in-memory
  const closedPort = 65431;
  await withEnv(
    {
      ORIV_QUEUE_BACKEND: 'redis',
      ORIV_REDIS_URL: `redis://127.0.0.1:${closedPort}/0`,
      ORIV_REDIS_CONNECT_TIMEOUT_MS: '500',
      ORIV_COMPILER_ISOLATION_MODE: 'distributed-worker',
    },
    async () => {
      resetSharedRedisQueueEngineForTesting();
      const res = await enqueueBuildJob(
        {
          projectId: 'proj-unreachable',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        },
        'user-failclosed'
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 503);
        assert.equal(res.code, 'QUEUE_BACKEND_UNAVAILABLE');
      }
      resetSharedRedisQueueEngineForTesting();
    }
  );

  // 2. Worker daemon HTTP /healthz, /readyz, /metrics probe & graceful shutdown
  const redisServer = new Resp2TestServer();
  await redisServer.start();
  const port = 19100 + Math.floor(Math.random() * 500);
  const mockProvider = new MockCompilerIsolationProvider(async (_req, outDir) => ({
    ok: true,
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    outputDir: outDir,
    artifactFiles: [],
    stdout: '',
    stderr: '',
  }));

  const daemon = new CompilerWorkerDaemon({
    workerId: 'wrk-http-probe',
    env: {
      ORIV_QUEUE_BACKEND: 'redis',
      ORIV_REDIS_URL: redisServer.url,
      ORIV_ARTIFACT_STORAGE_MODE: 'local-temp',
    },
    isolationProvider: mockProvider,
    healthPort: port,
    healthHost: '127.0.0.1',
    pollIntervalMs: 100,
  });

  try {
    await daemon.start();
    const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean; workerId: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.workerId, 'wrk-http-probe');

    const readyRes = await fetch(`http://127.0.0.1:${port}/readyz`);
    assert.equal(readyRes.status, 200);
    const readyJson = (await readyRes.json()) as { ok: boolean; redisOk: boolean; isolationOk: boolean };
    assert.equal(readyJson.ok, true);
    assert.equal(readyJson.redisOk, true);
    assert.equal(readyJson.isolationOk, true);

    const metricsRes = await fetch(`http://127.0.0.1:${port}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsBody = await metricsRes.text();
    assert.match(metricsBody, /oriv_queue_depth/);
  } finally {
    await daemon.shutdown(1_000);
    await redisServer.stop();
  }
});

test('Phase 10 Remediation HIGH-01 & MEDIUM-03: Array preservation & atomic lease/cancel/reconcile race safety', async () => {
  const liveUrl = process.env.ORIV_LIVE_REDIS_URL?.trim();
  const testServer = liveUrl ? null : new Resp2TestServer();
  const redisUrl = liveUrl || (await testServer!.start(), testServer!.url);
  const prefix = `oriv:remediation:${crypto.randomUUID().slice(0, 8)}`;

  const engine = new RedisDistributedQueueEngine({
    ORIV_REDIS_URL: redisUrl,
    ORIV_BULLMQ_PREFIX: prefix,
  });

  const makeJobAndPayload = (buildId: string, userId: string, maxAttempts = 2) => {
    const input = {
      projectId: 'proj-race-1',
      board: TargetBoard.ARDUINO_UNO,
      files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      libraries: [],
      optimization: 'Os' as const,
      buildFlags: [],
      verbose: false,
    };
    const job = {
      buildId,
      userId,
      projectId: 'proj-race-1',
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
      logs: [] as string[],
      diagnostics: [],
      artifacts: [],
      libraries: [],
    };
    const payload = {
      buildId,
      userId,
      input,
      fqbn: 'arduino:avr:uno',
      processorId: 'atmega328p',
      mcu: 'atmega328p',
      clockFrequency: '16MHz',
      flashSize: '32KB',
      architecture: 'avr' as const,
      attempts: 0,
      maxAttempts,
      enqueuedAtMs: Date.now(),
    };
    return { job, payload };
  };

  try {
    // 1. Empty arrays preserved through enqueue -> claim -> updateJobStage -> finalize -> read
    const buildId = `build-arr-${Date.now()}`;
    const { job: jobInitial, payload } = makeJobAndPayload(buildId, 'user-race-1', 2);

    const enq = await engine.enqueue({
      job: jobInitial,
      payload,
      fingerprint: `fp-${buildId}`,
      rateLimitWindowMs: 60_000,
      rateLimitMaxBuilds: 20,
      maxQueuedGlobal: 50,
      maxUserQueued: 10,
      idempotencyTtlSec: 300,
      jobTtlSec: 3600,
    });
    assert.equal(enq.ok, true);

    const claim = await engine.claimNextJob({
      workerId: 'wrk-a',
      maxGlobalConcurrent: 4,
      maxUserConcurrent: 2,
      maxArchConcurrent: { avr: 2, esp32: 2 },
      leaseTtlMs: 15_000,
    });
    assert.equal(claim.claimed, true);
    if (!claim.claimed) return;
    assert.equal(Array.isArray(claim.job.diagnostics), true);
    assert.equal(Array.isArray(claim.job.artifacts), true);
    assert.equal(Array.isArray(claim.job.libraries), true);
    assert.equal(claim.job.diagnostics.length, 0);
    assert.equal(claim.job.artifacts.length, 0);
    assert.equal(claim.job.libraries.length, 0);

    const updated = await engine.updateJobStage(buildId, 'COMPILING', 'wrk-a');
    assert.ok(updated);
    assert.equal(updated.lifecycleState, 'COMPILING');
    assert.equal(Array.isArray(updated.diagnostics), true);
    assert.equal(Array.isArray(updated.artifacts), true);
    assert.equal(Array.isArray(updated.libraries), true);

    // Non-leasing stale worker update MUST be rejected
    const staleUpdate = await engine.updateJobStage(buildId, 'LINKING', 'wrk-wrong');
    assert.ok(staleUpdate);
    assert.equal(staleUpdate.lifecycleState, 'COMPILING');

    // Reclaim expired lease via concurrent reconcilers -> only ONE recovery/retry may occur
    const staleNow = Date.now() + 300_000;
    const [r1, r2] = await Promise.all([
      engine.reconcileStaleJobs(staleNow, 1_000),
      engine.reconcileStaleJobs(staleNow, 1_000),
    ]);
    assert.equal(r1.recovered + r2.recovered, 1, 'Dual reconcilers must not double-recover one lease');
    assert.equal(r1.retried + r2.retried, 1);

    const afterReconcile = await engine.getJob(buildId);
    assert.ok(afterReconcile);
    assert.equal(afterReconcile.lifecycleState, 'QUEUED');
    assert.ok(afterReconcile.logs.some((line) => line.includes('[recovery]')));
    assert.equal(Array.isArray(afterReconcile.diagnostics), true);
    assert.equal(Array.isArray(afterReconcile.artifacts), true);
    assert.equal(Array.isArray(afterReconcile.libraries), true);

    // Old worker wrk-a trying to finalize after losing lease MUST NOT apply
    const staleFinalize = await engine.finalizeJob({
      job: {
        ...afterReconcile,
        lifecycleState: 'FAILED',
        status: 'failed',
        failureCode: 'WORKER_CRASHED',
      },
      workerId: 'wrk-a',
      retryableFailure: false,
    });
    assert.equal(staleFinalize.applied, false);

    // 2. Claim again by wrk-b, cancel concurrently -> cancel MUST win & empty arrays preserved
    const claimB = await engine.claimNextJob({
      workerId: 'wrk-b',
      maxGlobalConcurrent: 4,
      maxUserConcurrent: 2,
      maxArchConcurrent: { avr: 2, esp32: 2 },
      leaseTtlMs: 15_000,
    });
    assert.equal(claimB.claimed, true);
    if (!claimB.claimed) return;

    const cancelRes = await engine.cancelJob(buildId, 'user-race-1');
    assert.equal(cancelRes.ok, true);
    if (cancelRes.ok) {
      assert.equal(cancelRes.job.lifecycleState, 'CANCELLED');
      assert.equal(Array.isArray(cancelRes.job.diagnostics), true);
      assert.equal(Array.isArray(cancelRes.job.artifacts), true);
      assert.equal(Array.isArray(cancelRes.job.libraries), true);
    }

    // wrk-b finishing compilation late MUST NOT overwrite CANCELLED with COMPLETED
    const lateFinalize = await engine.finalizeJob({
      job: {
        ...claimB.job,
        lifecycleState: 'COMPLETED',
        status: 'succeeded',
        artifacts: [
          {
            fileName: 'firmware.hex',
            extension: '.hex',
            sizeBytes: 32,
            sha256: 'a'.repeat(64),
            contentType: 'application/octet-stream',
            isPrimary: true,
            validated: true,
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
        ],
      },
      workerId: 'wrk-b',
    });
    assert.equal(lateFinalize.applied, false);
    assert.equal(lateFinalize.job.lifecycleState, 'CANCELLED');
  } finally {
    await engine.close();
    if (testServer) await testServer.stop();
  }
});

test('Phase 10 Remediation MEDIUM-01 & MEDIUM-02: RESP2 timeout isolation, frame bounds & Subscriber reconnect/multi-tab safety', async () => {
  // 1. RESP2 frame bounds
  const hugeFrame = Buffer.from(`$${40 * 1024 * 1024}\r\nabc\r\n`, 'utf8');
  const hugeOutcome = tryParseRespFrame(hugeFrame, 0);
  assert.ok(hugeOutcome && !hugeOutcome.ok);
  assert.match(hugeOutcome.errorMessage || '', /Invalid or oversized RESP bulk length/i);

  const badCrlf = Buffer.from('$3\r\nabcXX', 'utf8');
  const badCrlfOutcome = tryParseRespFrame(badCrlf, 0);
  assert.ok(badCrlfOutcome && !badCrlfOutcome.ok);
  assert.match(badCrlfOutcome.errorMessage || '', /CRL/i);

  // 2-4. RESP2 timeout, bad AUTH, and multi-tab subscriber lifecycle
  const redisServer = new Resp2TestServer({ password: 'secret-pass-remediation' });
  await redisServer.start();

  try {
    const client = new RedisRespClient({
      url: redisServer.url,
      connectTimeoutMs: 1_000,
      commandTimeoutMs: 120,
    });

    try {
      assert.equal(await client.ping(), 'PONG');
      redisServer.delayNextCommandMs = 400;
      await assert.rejects(() => client.set('k-timeout', 'stale-val'), /timed out after 120ms/i);

      // Wait longer than the delayed server timer to confirm reconnect does not ingest stale reply
      await new Promise((r) => setTimeout(r, 450));
      assert.equal(await client.ping(), 'PONG');
      await client.set('k-fresh', 'fresh-ok');
      assert.equal(await client.get('k-fresh'), 'fresh-ok');
    } finally {
      await client.close();
    }

    // 3. Subscriber wrong AUTH rejection
    const badAuthSub = new RedisRespSubscriber({
      url: `redis://:wrong-pass@127.0.0.1:${redisServer.port}/0`,
      connectTimeoutMs: 500,
    });
    try {
      await assert.rejects(() => badAuthSub.subscribe('oriv:ch', () => {}), /WRONGPASS|AUTH/);
    } finally {
      await badAuthSub.close();
    }

    // 4. Multi-tab unsubscribe isolation & reconnect resubscription
    const pubClient = new RedisRespClient({ url: redisServer.url });
    const subscriber = new RedisRespSubscriber({
      url: redisServer.url,
      connectTimeoutMs: 1_000,
    });
    const tab1Messages: string[] = [];
    const tab2Messages: string[] = [];
    const handler1 = (_ch: string, msg: string) => tab1Messages.push(msg);
    const handler2 = (_ch: string, msg: string) => tab2Messages.push(msg);

    try {
      await subscriber.subscribe('oriv:events:b1', handler1);
      await subscriber.subscribe('oriv:events:b1', handler2);

      await pubClient.publish('oriv:events:b1', 'msg-1');
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(tab1Messages, ['msg-1']);
      assert.deepEqual(tab2Messages, ['msg-1']);

      // Unsubscribing tab 1 must NOT unsubscribe tab 2
      await subscriber.unsubscribe('oriv:events:b1', handler1);
      await pubClient.publish('oriv:events:b1', 'msg-2');
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(tab1Messages, ['msg-1']);
      assert.deepEqual(tab2Messages, ['msg-1', 'msg-2']);

      // Simulate network drop -> subscriber reconnects and auto-resubscribes
      const subCountBeforeDrop = redisServer.subscribedChannelsLog.filter(
        (c) => c === 'oriv:events:b1'
      ).length;
      redisServer.dropAllSubscribers();
      await new Promise((r) => setTimeout(r, 500));
      const subCountAfterDrop = redisServer.subscribedChannelsLog.filter(
        (c) => c === 'oriv:events:b1'
      ).length;
      assert.ok(
        subCountAfterDrop > subCountBeforeDrop,
        'Subscriber must restore channel after reconnect'
      );

      await pubClient.publish('oriv:events:b1', 'msg-3');
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(tab2Messages, ['msg-1', 'msg-2', 'msg-3']);
    } finally {
      await Promise.all([subscriber.close(), pubClient.close()]);
    }
  } finally {
    await redisServer.stop();
  }
});

test('Phase 10 Remediation MEDIUM-04 & MEDIUM-05: S3 multi-page ListObjectsV2 & full GCS object lifecycle', async () => {
  // 1. S3 paginated deletion across multiple ContinuationTokens & loop/XML safety
  const s3Server = new S3TestServer();
  await s3Server.start();
  const s3 = new CloudObjectArtifactStorage({
    ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
    ORIV_ARTIFACT_CLOUD_PROVIDER: 's3',
    ORIV_ARTIFACT_BUCKET: 'oriv-test-s3',
    ORIV_ARTIFACT_ENDPOINT: s3Server.endpoint,
    ORIV_ARTIFACT_ACCESS_KEY_ID: 'test-ak',
    ORIV_ARTIFACT_SECRET_ACCESS_KEY: 'test-sk',
    ORIV_ARTIFACT_FORCE_PATH_STYLE: 'true',
  });

  try {
    s3Server.listMaxKeys = 2; // Force 3 pages for 5 files
    for (let i = 1; i <= 5; i++) {
      const payload = Buffer.from(`hex-part-${i}`, 'utf8');
      await s3.writeObject('build-page-1', `file${i}.hex`, payload, {
        contentType: 'application/octet-stream',
        sha256: crypto.createHash('sha256').update(payload).digest('hex'),
      });
    }
    assert.equal(s3Server.objects.size, 5);
    await s3.deleteBuildObjects('build-page-1');
    assert.equal(s3Server.objects.size, 0);

    // Repeated ContinuationToken infinite loop protection completes boundedly without hanging
    s3Server.repeatContinuationToken = 'loop-token-1';
    const loopPruned = await s3.pruneExpiredBuilds(0);
    assert.equal(loopPruned, 0);
    s3Server.repeatContinuationToken = null;

    // Malformed XML handled safely without throwing unhandled rejection
    s3Server.corruptListXml = true;
    const xmlPruned = await s3.pruneExpiredBuilds(0);
    assert.equal(xmlPruned, 0);
    s3Server.corruptListXml = false;
  } finally {
    await s3Server.stop();
  }

  // 2. Full GCS lifecycle (connectivity probe, write, metadata, SHA-256 verification, delete, prune)
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const gcsServer = new GcsTestServer();
  await gcsServer.start();

  const gcs = new CloudObjectArtifactStorage({
    ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
    ORIV_ARTIFACT_CLOUD_PROVIDER: 'gcs',
    ORIV_ARTIFACT_BUCKET: 'oriv-test-gcs',
    ORIV_ARTIFACT_GCS_ENDPOINT: gcsServer.endpoint,
    ORIV_ARTIFACT_GCS_TOKEN_URL: gcsServer.tokenUrl,
    ORIV_ARTIFACT_GCS_CLIENT_EMAIL: 'worker@oriv-test.iam.gserviceaccount.com',
    ORIV_ARTIFACT_GCS_PRIVATE_KEY: pem,
  });

  try {
    const readyOk = await gcs.probeReadiness({ checkConnectivity: true });
    assert.equal(readyOk.ok, true);

    const gcsBuf = Buffer.from(VALID_HEX, 'utf8');
    const gcsSha = crypto.createHash('sha256').update(gcsBuf).digest('hex');
    await gcs.writeObject('build-gcs-1', 'sketch.ino.hex', gcsBuf, {
      contentType: 'application/octet-stream',
      sha256: gcsSha,
      metadata: { buildId: 'build-gcs-1' },
    });

    // Idempotent repeat write with same digest succeeds
    await gcs.writeObject('build-gcs-1', 'sketch.ino.hex', gcsBuf, {
      contentType: 'application/octet-stream',
      sha256: gcsSha,
    });

    const meta = await gcs.getObjectMetadata('build-gcs-1', 'sketch.ino.hex');
    assert.ok(meta);
    assert.equal(meta.sha256, gcsSha);
    assert.equal(meta.sizeBytes, gcsBuf.length);

    const downloaded = await gcs.readObject('build-gcs-1', 'sketch.ino.hex');
    assert.equal(downloaded.toString('utf8'), VALID_HEX);

    // Corrupt object triggers SHA-256 mismatch
    const storedEntry = gcsServer.objects.get('oriv-test-gcs/firmware-artifacts/build-gcs-1/sketch.ino.hex');
    assert.ok(storedEntry);
    storedEntry.body = Buffer.from('corrupted-bytes', 'utf8');
    await assert.rejects(
      () => gcs.readObject('build-gcs-1', 'sketch.ino.hex'),
      /INTEGRITY_MISMATCH/
    );

    // Retention prune + pagination
    gcsServer.listMaxResults = 1;
    await gcs.writeObject('build-gcs-2', 'a.bin', Buffer.from([1, 2, 3]), {
      contentType: 'application/octet-stream',
    });
    const obj2 = gcsServer.objects.get('oriv-test-gcs/firmware-artifacts/build-gcs-2/a.bin');
    assert.ok(obj2);
    obj2.updated = new Date(Date.now() - 48 * 3600_000);

    const pruned = await gcs.pruneExpiredBuilds(1_000);
    assert.ok(pruned >= 1);
    await gcs.deleteBuildObjects('build-gcs-1');
    assert.equal(await gcs.objectExists('build-gcs-1', 'sketch.ino.hex'), false);

    // Outage connectivity check returns false
    gcsServer.failConnectivity = true;
    const readyDown = await gcs.probeReadiness({ checkConnectivity: true });
    assert.equal(readyDown.ok, false);
  } finally {
    await gcsServer.stop();
  }
});

test('Phase 10 Remediation HIGH-02 & MEDIUM-06 & LOW-05: Real bwrap probe, graceful shutdown re-queue & health auth', async () => {
  // 1. Daemon MUST reject a fake bwrap binary whose `--version` succeeds but `--unshare-all` fails
  const tmpBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-fake-bwrap-'));
  try {
    const fakeBwrapPath = path.join(tmpBinDir, 'bwrap');
    await fs.writeFile(
      fakeBwrapPath,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "bubblewrap 0.8.0"; exit 0; fi\necho "userns blocked" >&2\nexit 1\n',
      { mode: 0o755 }
    );
    const failProbe = await verifyRealLocalNamespaceIsolation('bwrap', fakeBwrapPath);
    assert.equal(failProbe.ok, false);
    assert.match(failProbe.reason || '', /namespace isolation probe failed/i);
  } finally {
    await fs.rm(tmpBinDir, { recursive: true, force: true }).catch(() => {});
  }

  // 2. SIGTERM/shutdown during active compilation MUST re-queue recoverable build instead of marking CANCELLED
  const redisServer = new Resp2TestServer();
  await redisServer.start();
  let abortSeen = false;
  let releaseCompile!: () => void;
  const compileStarted = new Promise<void>((resolve) => {
    releaseCompile = resolve;
  });

  const abortingProvider = new MockCompilerIsolationProvider(async (req, outDir) => {
    releaseCompile();
    await new Promise<void>((resolve) => {
      req.signal.addEventListener(
        'abort',
        () => {
          abortSeen = true;
          resolve();
        },
        { once: true }
      );
    });
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      cancelled: true,
      outputDir: outDir,
      artifactFiles: [],
      stdout: '',
      stderr: '',
      failureCode: 'BUILD_CANCELLED',
      failureReason: 'Aborted during shutdown.',
    };
  });

  const daemon = new CompilerWorkerDaemon({
    workerId: 'wrk-shutdown-test',
    env: {
      ORIV_QUEUE_BACKEND: 'redis',
      ORIV_REDIS_URL: redisServer.url,
      ORIV_ARTIFACT_STORAGE_MODE: 'local-temp',
    },
    isolationProvider: abortingProvider,
    pollIntervalMs: 50,
    leaseTtlMs: 15_000,
  });

  const verifyEngine = new RedisDistributedQueueEngine({
    ORIV_REDIS_URL: redisServer.url,
    ORIV_BULLMQ_PREFIX: 'oriv:builds',
  });

  try {
    await daemon.start();
    const buildId = `build-sigterm-${Date.now()}`;
    const input = {
      projectId: 'proj-sigterm',
      board: TargetBoard.ARDUINO_UNO,
      files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      libraries: [],
      optimization: 'Os' as const,
      buildFlags: [],
      verbose: false,
    };
    await verifyEngine.enqueue({
      job: {
        buildId,
        userId: 'user-sigterm',
        projectId: 'proj-sigterm',
        board: TargetBoard.ARDUINO_UNO,
        architecture: 'avr',
        fqbn: 'arduino:avr:uno',
        processorId: 'atmega328p',
        toolchainVersion: 'arduino:avr@1.8.8',
        lifecycleState: 'QUEUED',
        status: 'queued',
        durationMs: 0,
        errorCount: 0,
        warningCount: 0,
        createdAt: new Date().toISOString(),
        logs: ['[api] initial queued log'],
        diagnostics: [],
        artifacts: [],
        libraries: [],
      },
      payload: {
        buildId,
        userId: 'user-sigterm',
        input,
        fqbn: 'arduino:avr:uno',
        processorId: 'atmega328p',
        mcu: 'atmega328p',
        clockFrequency: '16MHz',
        flashSize: '32KB',
        architecture: 'avr',
        attempts: 0,
        maxAttempts: 2,
        enqueuedAtMs: Date.now(),
      },
      fingerprint: `fp-${buildId}`,
      rateLimitWindowMs: 60_000,
      rateLimitMaxBuilds: 20,
      maxQueuedGlobal: 50,
      maxUserQueued: 10,
      idempotencyTtlSec: 300,
      jobTtlSec: 3600,
    });

    await compileStarted;
    await daemon.shutdown(100);
    assert.equal(abortSeen, true);

    const recoveredJob = await verifyEngine.getJob(buildId);
    assert.ok(recoveredJob);
    assert.equal(
      recoveredJob.lifecycleState,
      'QUEUED',
      'Infrastructure shutdown MUST re-queue recoverable build instead of permanently cancelling it'
    );
    assert.ok(
      recoveredJob.logs.some((line) => line.includes('re-queued attempt 2/3')),
      'Shutdown recovery log must indicate retry re-queue'
    );
    assert.ok(
      recoveredJob.logs.some((line) => line.includes('[api] initial queued log')),
      'Initial job logs must be preserved'
    );
  } finally {
    await verifyEngine.close();
    await redisServer.stop();
  }

  // 3. Health readiness redaction without ORIV_METRICS_TOKEN vs full details with token
  const token = 'test-metrics-token-min-24-chars-ok';
  await withEnv(
    {
      NODE_ENV: 'production',
      ORIV_QUEUE_BACKEND: 'memory',
      ORIV_METRICS_TOKEN: token,
      ORIV_COMPILER_ISOLATION_MODE: 'disabled',
    },
    async () => {
      const unauthRes = await getReadyHealthRoute(new NextRequest('http://localhost/api/health/ready'));
      const unauthBody = (await unauthRes.json()) as {
        checks: {
          queue: Record<string, unknown>;
          config: Record<string, unknown>;
        };
      };
      assert.equal(unauthBody.checks.queue.reason, undefined);
      assert.equal(unauthBody.checks.config.diagnosticsRedacted, true);
      assert.equal(unauthBody.checks.config.errors, undefined);

      const authRes = await getReadyHealthRoute(
        new NextRequest('http://localhost/api/health/ready', {
          headers: { Authorization: `Bearer ${token}` },
        })
      );
      const authBody = (await authRes.json()) as {
        checks: {
          queue: Record<string, unknown>;
          config: Record<string, unknown>;
        };
      };
      assert.equal(authBody.checks.config.diagnosticsRedacted, undefined);
      assert.ok(Array.isArray(authBody.checks.config.errors));
    }
  );

  // 4. Multi-instance topology MUST fail closed when ORIV_QUEUE_BACKEND != redis
  await withEnv(
    {
      ORIV_DEPLOYMENT_TOPOLOGY: 'multi-instance',
      ORIV_QUEUE_BACKEND: 'in-memory',
    },
    async () => {
      const res = await enqueueBuildJob(
        {
          projectId: 'proj-no-fallback',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        },
        'user-no-fallback'
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.status, 503);
        assert.equal(res.code, 'QUEUE_BACKEND_UNCONFIGURED');
      }
    }
  );

  // 5. Strict production worker validation rejects floating :latest tags and missing digests
  const floatingWorker = validateProductionDeploymentConfig(
    {
      NODE_ENV: 'production',
      ORIV_DEPLOYMENT_TOPOLOGY: 'multi-instance',
      ORIV_QUEUE_BACKEND: 'redis',
      ORIV_REDIS_URL: 'rediss://:strongpass@redis.internal:6380/0',
      ORIV_ARTIFACT_STORAGE_MODE: 'cloud',
      ORIV_ARTIFACT_BUCKET: 'oriv-prod-artifacts',
      ORIV_ARTIFACT_ACCESS_KEY_ID: 'ak',
      ORIV_ARTIFACT_SECRET_ACCESS_KEY: 'sk',
      ORIV_COMPILER_ISOLATION_MODE: 'container',
      ORIV_COMPILER_WORKER_IMAGE: 'ghcr.io/origlena/oriv-compile-worker:latest',
    },
    { role: 'worker', strictProduction: true }
  );
  assert.equal(floatingWorker.valid, false);
  assert.ok(floatingWorker.errors.some((e) => /floating tag/i.test(e)));
});
