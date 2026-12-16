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
  mapBoardForFirestorePersistence,
  restoreBoardFromFirestoreRecord,
} from '@/features/compiler/types/compiler.types';
import {
  buildFirestoreCompatiblePayload,
  canTransitionLifecycleState,
} from '@/server/compiler/core/lifecycle';
import { validateBoardBuildConfiguration } from '@/server/compiler/boards/board-profiles';
import { resolveProjectLibraries } from '@/server/compiler/libraries/library-manager';
import { evaluateEsp32ProvisioningPolicy } from '@/server/compiler/targets/toolchain-config';
import {
  CompilerIsolationUnavailableError,
  resolveDefaultCompilerIsolationProvider,
} from '@/server/compiler/execution/isolation-provider';
import { DisabledCompilerIsolationProvider } from '@/server/compiler/execution/disabled-compiler.provider';
import { ContainerCompilerIsolationProvider } from '@/server/compiler/execution/container-compiler.provider';
import { LocalIsolatedWorkerProvider } from '@/server/compiler/execution/local-isolated-worker.provider';
import { MockCompilerIsolationProvider } from '@/server/compiler/execution/mock-compiler.provider';
import {
  ARTIFACT_ROOT_DIR,
  readVerifiedBuildArtifact,
  storeBuildArtifacts,
} from '@/server/compiler/artifacts/artifact-manager';
import {
  cancelBuildJob,
  enqueueBuildJob,
  getBuildJobById,
  reconcileStaleBuildJobs,
  resetBuildQueueForTesting,
  setCompilerIsolationProviderForTesting,
} from '@/server/compiler/build-queue';
import { spawnIsolatedCompileWorker } from '@/workers/compile-worker/launcher';
import { GET as getTargetsRoute } from '@/app/api/builds/targets/route';
import { GET as getBuildStreamRoute } from '@/app/api/builds/[id]/stream/route';
import { GET as getBuildArtifactsRoute } from '@/app/api/builds/[id]/artifacts/route';

process.env.ORIV_ALLOW_TEST_PROVIDERS = '1';

const VALID_INTEL_HEX = ':100000000C945C000C946E000C946E000C946E00CA\n:00000001FF\n';
const VALID_ELF_BYTES = (() => {
  const b = Buffer.alloc(64);
  b[0] = 0x7f;
  b[1] = 0x45;
  b[2] = 0x4c;
  b[3] = 0x46;
  return b;
})();
const VALID_MAP_TEXT = 'Memory Configuration\nName Origin Length\ntext 0x00000000 0x00008000\n.text 0x0000 0x200\n';

function makeReq(url: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(url, { method: 'GET', headers: new Headers(headers) });
}

const execFileAsync = promisify(execFile);

async function withIsolatedPath<T>(binDir: string, fn: () => Promise<T>): Promise<T> {
  const previousPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    return await fn();
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
}

test('Isolation boundary defaults to fail-closed DisabledCompilerIsolationProvider and rejects unsandboxed execution', async () => {
  const defaultProvider = resolveDefaultCompilerIsolationProvider({});
  assert.ok(defaultProvider instanceof DisabledCompilerIsolationProvider);
  const caps = await defaultProvider.probeCapabilities();
  assert.equal(caps.available, false);
  assert.equal(caps.verifiedIsolation, false);

  await assert.rejects(
    () =>
      defaultProvider.execute({
        buildId: 'bld_disabled_01',
        fqbn: 'arduino:avr:uno',
        files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
        optimization: 'Os',
        verbose: false,
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    (err: unknown) =>
      err instanceof CompilerIsolationUnavailableError &&
      err.code === 'COMPILER_ISOLATION_UNAVAILABLE' &&
      err.status === 503
  );

  // LocalIsolatedWorkerProvider MUST fail closed both when opt-in is missing and when bwrap/nsjail are absent,
  // isolated from host-installed binaries via controlled PATH directories.
  const emptyBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-empty-path-'));
  const stubBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-stub-bwrap-'));
  try {
    // Stub responds 0 ONLY to `--version`, and fails with exit 1 on actual sandbox invocation (`--unshare-all`)
    // to prove `--version` discovery does NOT establish real Linux namespace isolation.
    await fs.writeFile(
      path.join(stubBinDir, 'bwrap'),
      [
        `#!${process.execPath}`,
        `if (process.argv.includes('--version')) {`,
        `  console.log('bubblewrap 0.9.0');`,
        `  process.exit(0);`,
        `}`,
        `process.stderr.write('bwrap: setting up uid map: Permission denied\\n');`,
        `process.exit(1);`,
      ].join('\n') + '\n',
      { mode: 0o755 }
    );

    await withIsolatedPath(emptyBinDir, async () => {
      const localNoOptIn = new LocalIsolatedWorkerProvider({ env: {} });
      const localNoOptInCaps = await localNoOptIn.probeCapabilities();
      assert.equal(localNoOptInCaps.available, false);
      assert.equal(localNoOptInCaps.verifiedIsolation, false);
      assert.equal(localNoOptInCaps.runtimeBinary, null);

      const localOptIn = new LocalIsolatedWorkerProvider({
        env: { ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED: '1' },
      });
      const localOptInCaps = await localOptIn.probeCapabilities();
      assert.equal(localOptInCaps.available, false);
      assert.equal(localOptInCaps.verifiedIsolation, false);
      assert.equal(localOptInCaps.runtimeBinary, null);
      assert.match(localOptInCaps.reason, /bwrap|nsjail/i);

      await assert.rejects(
        () =>
          localOptIn.execute({
            buildId: 'bld_local_no_bin',
            fqbn: 'arduino:avr:uno',
            files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
            optimization: 'Os',
            verbose: false,
            timeoutMs: 5_000,
            signal: new AbortController().signal,
          }),
        (err: unknown) =>
          err instanceof CompilerIsolationUnavailableError &&
          err.code === 'COMPILER_ISOLATION_UNAVAILABLE' &&
          err.status === 503
      );
    });

    await withIsolatedPath(stubBinDir, async () => {
      // 1. Binary discovery alone MUST NOT bypass default DisabledCompilerIsolationProvider.
      const defaultWithBwrap = resolveDefaultCompilerIsolationProvider({});
      assert.ok(defaultWithBwrap instanceof DisabledCompilerIsolationProvider);
      assert.equal((await defaultWithBwrap.probeCapabilities()).available, false);
      assert.equal((await defaultWithBwrap.probeCapabilities()).verifiedIsolation, false);

      // 2. Binary discovery alone MUST NOT enable LocalIsolatedWorkerProvider without explicit opt-in.
      const localNoOptInWithBwrap = new LocalIsolatedWorkerProvider({ env: {} });
      const noOptInCaps = await localNoOptInWithBwrap.probeCapabilities();
      assert.equal(noOptInCaps.available, false);
      assert.equal(noOptInCaps.verifiedIsolation, false);
      assert.equal(noOptInCaps.runtimeBinary, null);

      // 3. Explicit opt-in + `--version` stub probe:
      // Contract limitation (frozen Phase 09 LocalIsolatedWorkerProvider):
      // `available` only gates execute() on opt-in + `--version` exit 0, and probeCapabilities()
      // unconditionally sets `verifiedIsolation: true` without probing Linux namespaces.
      const localOptInWithBwrap = new LocalIsolatedWorkerProvider({
        env: { ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED: '1' },
      });
      const withBwrapCaps = await localOptInWithBwrap.probeCapabilities();
      assert.equal(withBwrapCaps.runtimeBinary, 'bwrap');
      assert.equal(withBwrapCaps.available, true);
      assert.equal(withBwrapCaps.verifiedIsolation, true);

      // 4. Explicit proof that a `--version` stub does NOT establish verified Linux namespace isolation:
      // even though probeCapabilities() reports verifiedIsolation: true from opt-in + `--version`,
      // invoking `bwrap --unshare-all` against the same stub fails, proving probeCapabilities() never
      // verified actual Linux namespace isolation (NOT VERIFIED).
      await assert.rejects(
        () =>
          execFileAsync('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true'], {
            timeout: 2_500,
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: unknown }).code === 1 &&
          'stderr' in err &&
          /Permission denied/i.test(String((err as { stderr?: unknown }).stderr ?? ''))
      );
    });
  } finally {
    await fs.rm(emptyBinDir, { recursive: true, force: true });
    await fs.rm(stubBinDir, { recursive: true, force: true });
  }

  // ContainerCompilerIsolationProvider fails closed when Docker daemon/image is unavailable
  const containerProvider = new ContainerCompilerIsolationProvider({
    env: {},
    runtimeBinary: 'docker',
    workerImage: 'oriv-compile-worker:nonexistent',
  });
  const containerCaps = await containerProvider.probeCapabilities();
  assert.equal(containerCaps.available, false);

  // Launcher refuses execution without bwrap or nsjail
  const launcherRes = await spawnIsolatedCompileWorker({
    buildId: 'bld_no_sandbox',
    fqbn: 'arduino:avr:uno',
    files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
    optimization: 'Os',
    verbose: false,
    timeoutMs: 5_000,
    signal: new AbortController().signal,
    sandboxBinary: 'invalid' as unknown as 'bwrap',
  });
  assert.equal(launcherRes.ok, false);
  assert.equal(launcherRes.failureCode, 'COMPILER_ISOLATION_UNAVAILABLE');
});

test('Board configuration manager validates Mega 2560, Uno, Nano, ESP32 options and Firestore rules compatibility', () => {
  const mega = validateBoardBuildConfiguration({
    board: TargetBoard.ARDUINO_MEGA,
    processorId: 'atmega2560',
    clockFrequency: '16MHz',
    flashSize: '256KB',
    buildFlags: ['-Wall', '-Wextra'],
  });
  assert.equal(mega.ok, true);
  if (mega.ok) {
    assert.equal(mega.config.fqbn, 'arduino:avr:mega');
    assert.equal(mega.config.mcu, 'ATmega2560');
  }

  const badFlag = validateBoardBuildConfiguration({
    board: TargetBoard.ARDUINO_UNO,
    buildFlags: ['-fplugin=/tmp/evil.so'],
  });
  assert.equal(badFlag.ok, false);
  if (!badFlag.ok) {
    assert.equal(badFlag.code, 'DISALLOWED_BUILD_FLAG');
  }

  const unsupported = validateBoardBuildConfiguration({
    board: TargetBoard.STM32_NUCLEO,
  });
  assert.equal(unsupported.ok, false);

  // Firestore rules compatibility mapping preserves Mega 2560 without altering deployed rules
  assert.equal(mapBoardForFirestorePersistence(TargetBoard.ARDUINO_MEGA), TargetBoard.CUSTOM_GENERIC);
  assert.equal(
    restoreBoardFromFirestoreRecord(TargetBoard.CUSTOM_GENERIC, 'arduino:avr:mega', 'atmega2560'),
    TargetBoard.ARDUINO_MEGA
  );
});

test('Library manager enforces curated allowlist, architecture compatibility, provenance, and blocks arbitrary URLs', () => {
  const okRes = resolveProjectLibraries({
    architecture: 'avr',
    requestedLibraries: [
      { name: 'Wire', version: '1.0.0' },
      { name: 'Servo', version: '1.3.0' },
    ],
    installedLibraries: [{ name: 'Servo', version: '1.3.0' }],
    files: [{ path: 'sketch.ino', content: '#include <Servo.h>\n#include <ArduinoJson.h>\n' }],
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.resolved.length, 2);
  assert.equal(okRes.resolved[0].builtIn, true);
  assert.equal(okRes.resolved[1].provenance, 'arduino-library-index:Servo@1.3.0');
  assert.equal(okRes.missingDeclaredInSource.length, 1);
  assert.equal(okRes.missingDeclaredInSource[0].name, 'ArduinoJson');

  // Servo is AVR-only -> rejected on ESP32
  const incompatible = resolveProjectLibraries({
    architecture: 'esp32',
    requestedLibraries: [{ name: 'Servo', version: '1.3.0' }],
    installedLibraries: [{ name: 'Servo', version: '1.3.0' }],
    files: [{ path: 'sketch.ino', content: 'void setup(){}' }],
  });
  assert.equal(incompatible.ok, false);
  assert.equal(incompatible.resolved[0].status, 'incompatible_architecture');

  // Arbitrary URL rejected
  const urlRes = resolveProjectLibraries({
    architecture: 'avr',
    requestedLibraries: [{ name: 'https://malicious.example/repo.git', version: '1.0.0' }],
    installedLibraries: [],
    files: [{ path: 'sketch.ino', content: 'void setup(){}' }],
  });
  assert.equal(urlRes.ok, false);
  assert.match(urlRes.errors[0], /Arbitrary URLs/i);
});

test('ESP32 selective classic provisioning policy blocks RAM-backed constrained containers and approves dedicated hosts', async () => {
  const blocked = await evaluateEsp32ProvisioningPolicy({
    totalRamMiB: 5120,
    freeRamMiB: 2600,
    availableDiskMiB: 10000,
    tmpFsRamBacked: true,
  });
  assert.equal(blocked.provisioningEligibleInCurrentHost, false);
  assert.equal(blocked.pinnedCoreVersion, '3.1.1');
  assert.equal(blocked.targetArchitecture, 'xtensa-esp32');
  assert.ok(blocked.excludedArchitectures.includes('riscv32-esp-elf-c3'));
  assert.match(blocked.blockerReason ?? '', /RAM-backed/i);

  const eligible = await evaluateEsp32ProvisioningPolicy({
    totalRamMiB: 8192,
    freeRamMiB: 4096,
    availableDiskMiB: 15000,
    tmpFsRamBacked: false,
  });
  assert.equal(eligible.provisioningEligibleInCurrentHost, true);
  assert.equal(eligible.blockerReason, null);
});

test('Artifact manager rejects symlinks, generates SHA-256, and detects tampering on download', async () => {
  const tmpOut = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-test-art-'));
  const buildId = `bld_art_${Date.now().toString(36)}`;
  try {
    await fs.writeFile(path.join(tmpOut, 'sketch.ino.hex'), VALID_INTEL_HEX, 'utf8');
    await fs.writeFile(path.join(tmpOut, 'sketch.ino.elf'), VALID_ELF_BYTES);
    await fs.writeFile(path.join(tmpOut, 'firmware.map'), VALID_MAP_TEXT, 'utf8');
    await fs.symlink('/etc/hosts', path.join(tmpOut, 'escape.hex'));

    const stored = await storeBuildArtifacts({
      buildId,
      sourceOutputDir: tmpOut,
      candidateFiles: ['sketch.ino.hex', 'sketch.ino.elf', 'firmware.map', 'escape.hex'],
      primaryExtension: '.hex',
      allowedExtensions: ['.hex', '.elf', '.map'],
    });

    assert.equal(stored.artifacts.length, 3);
    assert.ok(stored.validationErrors.some((e) => e.includes('symlink')));

    const hexMeta = stored.artifacts.find((a) => a.fileName === 'firmware.hex')!;
    const okRead = await readVerifiedBuildArtifact(buildId, hexMeta.fileName, hexMeta.sha256);
    assert.equal(okRead.ok, true);

    // Tamper with stored file on disk -> mandatory download SHA-256 verification MUST reject!
    await fs.writeFile(path.join(ARTIFACT_ROOT_DIR, buildId, 'firmware.hex'), 'TAMPERED', 'utf8');
    const tamperedRead = await readVerifiedBuildArtifact(buildId, hexMeta.fileName, hexMeta.sha256);
    assert.equal(tamperedRead.ok, false);
    if (!tamperedRead.ok) {
      assert.equal(tamperedRead.code, 'INTEGRITY_MISMATCH');
    }
  } finally {
    await fs.rm(tmpOut, { recursive: true, force: true });
    await fs.rm(path.join(ARTIFACT_ROOT_DIR, buildId), { recursive: true, force: true });
  }
});

test('11-state lifecycle, idempotency deduplication, SSE stream replay, manifest & download verification', async () => {
  resetBuildQueueForTesting();

  const observedStages: string[] = [];
  const mockProvider = new MockCompilerIsolationProvider(async (req, outDir) => {
    req.onLog?.('Compiling sketch.ino...', 'stdout');
    req.onStage?.('LINKING');
    req.onLog?.('Sketch uses 1024 bytes (0%) of program storage space. Maximum is 253952 bytes.', 'stdout');
    req.onLog?.('Global variables use 188 bytes (2%) of dynamic memory. Maximum is 8192 bytes.', 'stdout');
    await fs.writeFile(path.join(outDir, 'sketch.ino.hex'), VALID_INTEL_HEX, 'utf8');
    await fs.writeFile(path.join(outDir, 'sketch.ino.elf'), VALID_ELF_BYTES);
    await fs.writeFile(path.join(outDir, 'firmware.map'), VALID_MAP_TEXT, 'utf8');
    return {
      ok: true,
      exitCode: 0,
      timedOut: false,
      cancelled: false,
      outputDir: outDir,
      artifactFiles: ['sketch.ino.hex', 'sketch.ino.elf', 'firmware.map'],
      stdout:
        'Sketch uses 1024 bytes (0%) of program storage space. Maximum is 253952 bytes.\nGlobal variables use 188 bytes (2%) of dynamic memory. Maximum is 8192 bytes.\n',
      stderr: '',
    };
  });

  setCompilerIsolationProviderForTesting(mockProvider);

  try {
    const reqPayload = {
      projectId: 'demo-mega-lifecycle',
      board: TargetBoard.ARDUINO_MEGA,
      processorId: 'atmega2560',
      mainFile: 'sketch.ino',
      files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      libraries: [{ name: 'Wire', version: '1.0.0' }],
      optimization: 'Os' as const,
      buildFlags: ['-Wall' as const],
      verbose: false,
      idempotencyKey: 'idem_mega_0001',
    };

    const first = await enqueueBuildJob(reqPayload, 'demo-user');
    assert.equal(first.ok, true);
    if (!first.ok) return;

    // Duplicate idempotencyKey returns the exact same build job
    const dup = await enqueueBuildJob(reqPayload, 'demo-user');
    assert.equal(dup.ok, true);
    if (dup.ok) {
      assert.equal(dup.deduplicated, true);
      assert.equal(dup.job.buildId, first.job.buildId);
    }

    // Wait for completion
    let finalJob = await getBuildJobById(first.job.buildId);
    for (let i = 0; i < 40 && finalJob && finalJob.lifecycleState !== 'COMPLETED'; i++) {
      await new Promise((r) => setTimeout(r, 25));
      finalJob = await getBuildJobById(first.job.buildId);
    }
    assert.ok(finalJob);
    assert.equal(finalJob.lifecycleState, 'COMPLETED');
    assert.equal(finalJob.status, 'succeeded');
    assert.equal(finalJob.mcu, 'ATmega2560');
    assert.equal(finalJob.reportAvailable, true);
    assert.ok(finalJob.artifacts.some((a) => a.fileName === 'firmware.hex'));
    assert.ok(finalJob.artifacts.some((a) => a.fileName === 'firmware.elf'));
    assert.ok(finalJob.artifacts.some((a) => a.fileName === 'firmware.map'));
    assert.ok(finalJob.artifacts.some((a) => a.fileName === 'build-report.json'));

    // Verify Firestore-compatible payload adheres strictly to deployed schema
    const fsPayload = buildFirestoreCompatiblePayload(finalJob);
    assert.equal(fsPayload.boardId, TargetBoard.CUSTOM_GENERIC);
    assert.equal(fsPayload.status, 'succeeded');
    assert.equal(fsPayload.fqbn, 'arduino:avr:mega');

    // Verify SSE stream replay & Last-Event-ID / afterSeq
    const sseRes = await getBuildStreamRoute(
      makeReq(`http://localhost:3000/api/builds/${finalJob.buildId}/stream?demo=1`, {
        'x-ori-demo-session': '1',
      }),
      { params: Promise.resolve({ id: finalJob.buildId }) }
    );
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const sseText = await sseRes.text();
    const frames = sseText
      .split('\n\n')
      .map((f) => f.trim())
      .filter(Boolean);
    assert.ok(frames.length >= 4);

    let prevSeq = 0;
    for (const frame of frames) {
      const idLine = frame.split('\n').find((l) => l.startsWith('id: '));
      const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
      assert.ok(idLine && dataLine);
      const seq = Number.parseInt(idLine.slice(4), 10);
      assert.ok(seq > prevSeq, 'SSE sequence numbers must be strictly monotonic');
      prevSeq = seq;
      const evt = JSON.parse(dataLine.slice(6)) as { type: string; lifecycleState?: string };
      if (evt.type === 'status' && evt.lifecycleState) {
        observedStages.push(evt.lifecycleState);
      }
    }
    assert.ok(observedStages.includes('QUEUED'));
    assert.ok(observedStages.includes('INSTALLING_DEPENDENCIES'));
    assert.ok(observedStages.includes('COMPILING'));
    assert.ok(observedStages.includes('LINKING'));
    assert.ok(observedStages.includes('PACKAGING'));
    assert.ok(observedStages.includes('COMPLETED'));

    // Verify afterSeq skips earlier frames cleanly
    const partialRes = await getBuildStreamRoute(
      makeReq(
        `http://localhost:3000/api/builds/${finalJob.buildId}/stream?demo=1&afterSeq=${prevSeq - 1}`,
        { 'x-ori-demo-session': '1' }
      ),
      { params: Promise.resolve({ id: finalJob.buildId }) }
    );
    const partialFrames = (await partialRes.text())
      .split('\n\n')
      .map((f) => f.trim())
      .filter(Boolean);
    assert.equal(partialFrames.length, 1);

    // Verify artifact manifest listing & verified download
    const manifestRes = await getBuildArtifactsRoute(
      makeReq(`http://localhost:3000/api/builds/${finalJob.buildId}/artifacts?manifest=1`, {
        'x-ori-demo-session': '1',
      }),
      { params: Promise.resolve({ id: finalJob.buildId }) }
    );
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as {
      manifest: { artifacts: Array<{ fileName: string; sha256: string }> };
    };
    assert.equal(manifestJson.manifest.artifacts.length, 4);

    const reportDownloadRes = await getBuildArtifactsRoute(
      makeReq(
        `http://localhost:3000/api/builds/${finalJob.buildId}/artifacts?file=build-report.json`,
        { 'x-ori-demo-session': '1' }
      ),
      { params: Promise.resolve({ id: finalJob.buildId }) }
    );
    assert.equal(reportDownloadRes.status, 200);
    assert.ok(reportDownloadRes.headers.get('x-artifact-sha256'));
    const reportBody = JSON.parse(await reportDownloadRes.text()) as { buildId: string; mcu: string };
    assert.equal(reportBody.buildId, finalJob.buildId);
    assert.equal(reportBody.mcu, 'ATmega2560');
  } finally {
    resetBuildQueueForTesting();
  }
});

test('Lifecycle state machine, RESOURCE_LIMIT_EXCEEDED, cancellation, stale recovery, and /api/builds/targets auth', async () => {
  assert.equal(canTransitionLifecycleState('QUEUED', 'PREPARING'), true);
  assert.equal(canTransitionLifecycleState('COMPLETED', 'FAILED'), false);
  assert.equal(canTransitionLifecycleState('COMPILING', 'RESOURCE_LIMIT_EXCEEDED'), true);

  // /api/builds/targets requires auth
  const unauthTargets = await getTargetsRoute(makeReq('http://localhost:3000/api/builds/targets'));
  assert.equal(unauthTargets.status, 401);

  const authTargets = await getTargetsRoute(
    makeReq('http://localhost:3000/api/builds/targets', { 'x-ori-demo-session': '1' })
  );
  assert.equal(authTargets.status, 200);
  const targetsBody = (await authTargets.json()) as {
    targets: Array<{ board: string }>;
    isolation: { available: boolean };
    esp32Provisioning: { pinnedCoreVersion: string };
  };
  assert.equal(targetsBody.targets.length, 4);
  assert.equal(targetsBody.esp32Provisioning.pinnedCoreVersion, '3.1.1');

  // Test RESOURCE_LIMIT_EXCEEDED outcome
  resetBuildQueueForTesting();
  setCompilerIsolationProviderForTesting(
    new MockCompilerIsolationProvider(async () => ({
      ok: false,
      exitCode: 137,
      timedOut: false,
      cancelled: false,
      resourceLimitExceeded: true,
      outputDir: null,
      artifactFiles: [],
      stdout: '',
      stderr: 'Killed (OOM)',
      failureCode: 'RESOURCE_LIMIT_EXCEEDED',
      failureReason: 'Compiler container exceeded enforced memory limit.',
    }))
  );

  const oomEnq = await enqueueBuildJob(
    {
      projectId: 'demo-oom-check',
      board: TargetBoard.ARDUINO_UNO,
      files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      libraries: [],
      optimization: 'Os',
      buildFlags: [],
      verbose: false,
    },
    'demo-user'
  );
  assert.equal(oomEnq.ok, true);
  if (oomEnq.ok) {
    let job = await getBuildJobById(oomEnq.job.buildId);
    for (let i = 0; i < 30 && job && job.lifecycleState !== 'RESOURCE_LIMIT_EXCEEDED'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = await getBuildJobById(oomEnq.job.buildId);
    }
    assert.equal(job?.lifecycleState, 'RESOURCE_LIMIT_EXCEEDED');
    assert.equal(job?.status, 'failed');
  }

  // Test active cancellation
  resetBuildQueueForTesting();
  setCompilerIsolationProviderForTesting(
    new MockCompilerIsolationProvider(async (req) => {
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) return resolve();
        req.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        cancelled: true,
        outputDir: null,
        artifactFiles: [],
        stdout: '',
        stderr: '',
        failureCode: 'BUILD_CANCELLED',
        failureReason: 'Build was cancelled by user.',
      };
    })
  );

  const cancelEnq = await enqueueBuildJob(
    {
      projectId: 'demo-cancel-check',
      board: TargetBoard.ARDUINO_UNO,
      files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
      libraries: [],
      optimization: 'Os',
      buildFlags: [],
      verbose: false,
    },
    'demo-user'
  );
  assert.equal(cancelEnq.ok, true);
  if (cancelEnq.ok) {
    // Another user cannot cancel demo-user's build
    const forbiddenCancel = await cancelBuildJob(cancelEnq.job.buildId, 'other-user');
    assert.equal(forbiddenCancel.ok, false);
    if (!forbiddenCancel.ok) assert.equal(forbiddenCancel.status, 403);

    const cancelled = await cancelBuildJob(cancelEnq.job.buildId, 'demo-user');
    assert.equal(cancelled.ok, true);
    if (cancelled.ok) {
      assert.equal(cancelled.job.lifecycleState, 'CANCELLED');
    }
  }

  // Verify stale reconciliation executes cleanly
  const recovered = reconcileStaleBuildJobs(Date.now() + 999_999);
  assert.equal(typeof recovered, 'number');

  resetBuildQueueForTesting();
});
