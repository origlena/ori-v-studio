import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { TargetBoard } from '@/types';
import { MockCompilerIsolationProvider } from '@/server/compiler/execution/mock-compiler.provider';
import {
  MAX_USER_QUEUED_BUILDS,
  RATE_LIMIT_MAX_BUILDS,
  enqueueBuildJob,
  getBuildJobById,
  resetBuildQueueForTesting,
  setCompilerIsolationProviderForTesting,
} from '@/server/compiler/build-queue';
import { ARTIFACT_ROOT_DIR } from '@/server/compiler/artifacts/artifact-manager';
import { ArduinoAvrCompilerAdapter } from '@/server/compiler/targets/arduino-avr.adapter';
import { GET as getBuildRoute } from '@/app/api/builds/[id]/route';
import { GET as getBuildStreamRoute } from '@/app/api/builds/[id]/stream/route';
import { GET as getBuildArtifactsRoute } from '@/app/api/builds/[id]/artifacts/route';
import { POST as cancelBuildRoute } from '@/app/api/builds/[id]/cancel/route';
import { GET as getBuildHistoryRoute } from '@/app/api/builds/history/route';

process.env.ORIV_ALLOW_TEST_PROVIDERS = '1';

const VALID_ELF_BYTES = (() => {
  const b = Buffer.alloc(64);
  b[0] = 0x7f;
  b[1] = 0x45;
  b[2] = 0x4c;
  b[3] = 0x46;
  return b;
})();

function makeReq(
  url: string,
  options: { method?: string; headers?: Record<string, string> } = {}
): NextRequest {
  return new NextRequest(url, {
    method: options.method ?? 'GET',
    headers: new Headers(options.headers ?? {}),
  });
}

test('Multi-user isolation: build status, stream, artifacts, cancel, and history block cross-user access with 403', async () => {
  resetBuildQueueForTesting();
  const buildIds: string[] = [];

  setCompilerIsolationProviderForTesting(
    new MockCompilerIsolationProvider(async (_req, outDir) => {
      await fs.writeFile(
        path.join(outDir, 'sketch.ino.hex'),
        ':100000000C945C000C946E000C946E000C946E00CA\n:00000001FF\n',
        'utf8'
      );
      await fs.writeFile(path.join(outDir, 'sketch.ino.elf'), VALID_ELF_BYTES);
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        outputDir: outDir,
        artifactFiles: ['sketch.ino.hex', 'sketch.ino.elf'],
        stdout: '',
        stderr: '',
      };
    })
  );

  try {
    const enq = await enqueueBuildJob(
      {
        projectId: 'user-alpha-proj-1',
        board: TargetBoard.ARDUINO_UNO,
        files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
        libraries: [],
        optimization: 'Os',
        buildFlags: [],
        verbose: false,
      },
      'user-alpha'
    );
    assert.equal(enq.ok, true);
    if (!enq.ok) return;
    buildIds.push(enq.job.buildId);

    let job = await getBuildJobById(enq.job.buildId);
    for (let i = 0; i < 40 && job && job.lifecycleState !== 'COMPLETED'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = await getBuildJobById(enq.job.buildId);
    }
    assert.equal(job?.lifecycleState, 'COMPLETED');

    const demoHeaders = {
      origin: 'http://localhost:3000',
      host: 'localhost:3000',
      'x-ori-demo-session': '1',
    };

    const statusRes = await getBuildRoute(
      makeReq(`http://localhost:3000/api/builds/${enq.job.buildId}`, { headers: demoHeaders }),
      { params: Promise.resolve({ id: enq.job.buildId }) }
    );
    assert.equal(statusRes.status, 403);

    const streamRes = await getBuildStreamRoute(
      makeReq(`http://localhost:3000/api/builds/${enq.job.buildId}/stream?demo=1`, {
        headers: demoHeaders,
      }),
      { params: Promise.resolve({ id: enq.job.buildId }) }
    );
    assert.equal(streamRes.status, 403);

    const artifactRes = await getBuildArtifactsRoute(
      makeReq(`http://localhost:3000/api/builds/${enq.job.buildId}/artifacts?demo=1`, {
        headers: demoHeaders,
      }),
      { params: Promise.resolve({ id: enq.job.buildId }) }
    );
    assert.equal(artifactRes.status, 403);

    const cancelRes = await cancelBuildRoute(
      makeReq(`http://localhost:3000/api/builds/${enq.job.buildId}/cancel`, {
        method: 'POST',
        headers: demoHeaders,
      }),
      { params: Promise.resolve({ id: enq.job.buildId }) }
    );
    assert.equal(cancelRes.status, 403);

    const historyRes = await getBuildHistoryRoute(
      makeReq('http://localhost:3000/api/builds/history', { headers: demoHeaders })
    );
    assert.equal(historyRes.status, 200);
    const historyBody = (await historyRes.json()) as { builds: Array<{ buildId: string }> };
    assert.equal(
      historyBody.builds.some((b) => b.buildId === enq.job.buildId),
      false
    );
  } finally {
    resetBuildQueueForTesting();
    for (const id of buildIds) {
      await fs.rm(path.join(ARTIFACT_ROOT_DIR, id), { recursive: true, force: true });
    }
  }
});

test('Adapter never reports success when worker exits 0 without a valid primary firmware binary', async () => {
  const adapter = new ArduinoAvrCompilerAdapter();
  const emptyOutputMock = new MockCompilerIsolationProvider(async (_req, outDir) => {
    // Emit only an ELF, intentionally omitting the mandatory .hex primary binary
    await fs.writeFile(path.join(outDir, 'sketch.ino.elf'), VALID_ELF_BYTES);
    return {
      ok: true,
      exitCode: 0,
      timedOut: false,
      cancelled: false,
      outputDir: outDir,
      artifactFiles: ['sketch.ino.elf'],
      stdout: '',
      stderr: '',
    };
  });

  const buildId = `bld_no_hex_${Date.now().toString(36)}`;
  try {
    const res = await adapter.compile({
      buildId,
      projectId: 'demo-no-hex',
      userId: 'demo-user',
      board: TargetBoard.ARDUINO_UNO,
      fqbn: 'arduino:avr:uno',
      processorId: 'atmega328p',
      mainFile: 'sketch.ino',
      files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      libraries: [],
      optimization: 'Os',
      verbose: false,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      isolationProvider: emptyOutputMock,
    });
    assert.equal(res.ok, false);
    assert.equal(res.lifecycleState, 'FAILED');
    assert.equal(res.failureCode, 'ARTIFACT_VALIDATION_FAILED');
    assert.equal(res.artifacts.length, 0);
  } finally {
    await fs.rm(path.join(ARTIFACT_ROOT_DIR, buildId), { recursive: true, force: true });
  }
});

test('Build queue enforces per-user queue capacity, rate limits, and TIMED_OUT terminal state', async () => {
  resetBuildQueueForTesting();

  // 1. Hold active slot open to test per-user queue limit (1 active + MAX_USER_QUEUED_BUILDS queued)
  let releaseBlocker!: () => void;
  const blocker = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });

  setCompilerIsolationProviderForTesting(
    new MockCompilerIsolationProvider(async (req) => {
      await Promise.race([
        blocker,
        new Promise<void>((resolve) => {
          req.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      ]);
      return {
        ok: false,
        exitCode: null,
        timedOut: true,
        cancelled: false,
        outputDir: null,
        artifactFiles: [],
        stdout: '',
        stderr: 'timed out',
        failureCode: 'BUILD_TIMEOUT',
        failureReason: 'Build timed out.',
      };
    })
  );

  try {
    const totalToSubmit = 1 + MAX_USER_QUEUED_BUILDS;
    let firstBuildId = '';
    for (let i = 0; i < totalToSubmit; i++) {
      const res = await enqueueBuildJob(
        {
          projectId: 'demo-queue-test',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: `void setup(){} void loop(){ /* ${i} */ }` }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        },
        'demo-user'
      );
      assert.equal(res.ok, true, `Submission ${i} should succeed`);
      if (res.ok && i === 0) firstBuildId = res.job.buildId;
    }

    const overflow = await enqueueBuildJob(
      {
        projectId: 'demo-queue-test',
        board: TargetBoard.ARDUINO_UNO,
        files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){ /* overflow */ }' }],
        libraries: [],
        optimization: 'Os',
        buildFlags: [],
        verbose: false,
      },
      'demo-user'
    );
    assert.equal(overflow.ok, false);
    if (!overflow.ok) {
      assert.equal(overflow.status, 429);
      assert.equal(overflow.code, 'USER_QUEUE_LIMIT_REACHED');
    }

    releaseBlocker();
    let timedOutJob = await getBuildJobById(firstBuildId);
    for (let i = 0; i < 40 && timedOutJob && timedOutJob.lifecycleState !== 'TIMED_OUT'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      timedOutJob = await getBuildJobById(firstBuildId);
    }
    assert.equal(timedOutJob?.lifecycleState, 'TIMED_OUT');
    assert.equal(timedOutJob?.status, 'timed_out');

    // 2. Verify per-user rate limit (RATE_LIMIT_MAX_BUILDS in 5 min)
    resetBuildQueueForTesting();
    setCompilerIsolationProviderForTesting(
      new MockCompilerIsolationProvider(async () => ({
        ok: false,
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        outputDir: null,
        artifactFiles: [],
        stdout: '',
        stderr: 'err',
        failureCode: 'COMPILE_FAILED',
        failureReason: 'err',
      }))
    );

    for (let i = 0; i < RATE_LIMIT_MAX_BUILDS; i++) {
      const r = await enqueueBuildJob(
        {
          projectId: 'demo-rate-test',
          board: TargetBoard.ARDUINO_UNO,
          files: [{ path: 'sketch.ino', content: `void setup(){} void loop(){ int x=${i}; }` }],
          libraries: [],
          optimization: 'Os',
          buildFlags: [],
          verbose: false,
        },
        'rate-user'
      );
      assert.equal(r.ok, true);
      await new Promise((res) => setTimeout(res, 15));
    }

    const rateLimited = await enqueueBuildJob(
      {
        projectId: 'demo-rate-test',
        board: TargetBoard.ARDUINO_UNO,
        files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){ int x=999; }' }],
        libraries: [],
        optimization: 'Os',
        buildFlags: [],
        verbose: false,
      },
      'rate-user'
    );
    assert.equal(rateLimited.ok, false);
    if (!rateLimited.ok) {
      assert.equal(rateLimited.status, 429);
      assert.equal(rateLimited.code, 'RATE_LIMITED');
    }
  } finally {
    releaseBlocker?.();
    resetBuildQueueForTesting();
  }
});
