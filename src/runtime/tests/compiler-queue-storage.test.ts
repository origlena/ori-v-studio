import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { TargetBoard, type CircuitComponentNode, type CircuitWire } from '@/types';
import {
  InMemoryQueueBackendAdapter,
  RedisQueueBackendAdapter,
  computeArchitectureResourceBudgets,
} from '@/server/compiler/queue/queue-adapter';
import { computeCompilerCacheKeys } from '@/server/compiler/cache/compiler-cache';
import {
  CloudObjectArtifactStorage,
  LocalTempArtifactStorage,
} from '@/server/compiler/artifacts/storage-adapter';
import {
  ARTIFACT_ROOT_DIR,
  storeBuildArtifacts,
} from '@/server/compiler/artifacts/artifact-manager';
import {
  enqueueBuildJob,
  getBuildJobById,
  getBuildQueueMetrics,
  resetBuildQueueForTesting,
  setCompilerIsolationProviderForTesting,
} from '@/server/compiler/build-queue';
import { MockCompilerIsolationProvider } from '@/server/compiler/execution/mock-compiler.provider';
import { ArduinoAvrCompilerAdapter } from '@/server/compiler/targets/arduino-avr.adapter';
import { readTrustedCompilerManifest } from '@/server/compiler/targets/toolchain-config';
import { GET as getArtifactsRoute } from '@/app/api/builds/[id]/artifacts/route';
import { POST as postBuildRoute } from '@/app/api/builds/route';
import { AvrEmulatorAdapter } from '../adapters/avr-adapter';
import { CircuitRuntimeBridge } from '../circuit/circuit-runtime-bridge';
import { encodeIntelHex, wordsToBytesLE } from './test-firmware-builders';

process.env.ORIV_ALLOW_TEST_PROVIDERS = '1';

const ldi = (r: number, k: number) => 0xe000 | ((k & 0xf0) << 4) | ((r - 16) << 4) | (k & 0x0f);
const outIo = (ioAddr: number, r: number) =>
  0xb800 | ((ioAddr & 0x30) << 5) | ((r & 0x1f) << 4) | (ioAddr & 0x0f);
const rjmp = (relWords: number) => 0xc000 | (relWords & 0x0fff);

test('Queue governance: honest in-memory mode, Redis fail-closed check, and measured resource concurrency budgets', async () => {
  const local = new InMemoryQueueBackendAdapter();
  assert.equal(local.distributed, false);
  assert.equal(local.persistent, false);
  assert.equal((await local.probeHealth()).ok, true);

  const missingRedis = new RedisQueueBackendAdapter({});
  assert.equal(missingRedis.distributed, true);
  assert.equal((await missingRedis.probeHealth()).ok, false);

  const validRedis = new RedisQueueBackendAdapter({ ORIV_REDIS_URL: 'rediss://cache.example.internal:6380' });
  const okHealth = await validRedis.probeHealth();
  assert.equal(okHealth.ok, true);
  assert.match(okHealth.reason, /rediss:\/\/cache\.example\.internal:6380/);

  const tinyHost = computeArchitectureResourceBudgets(1024 * 1024 * 1024, 1);
  assert.equal(tinyHost.avr.maxConcurrentWorkers, 1);
  assert.equal(tinyHost.esp32.maxConcurrentWorkers, 1);

  const smallHost = computeArchitectureResourceBudgets(2048 * 1024 * 1024, 2);
  assert.equal(smallHost.avr.maxConcurrentWorkers, 2);
  assert.equal(smallHost.esp32.maxConcurrentWorkers, 1);

  const largeHost = computeArchitectureResourceBudgets(16 * 1024 * 1024 * 1024, 8);
  assert.ok(largeHost.avr.maxConcurrentWorkers >= 2);
  assert.ok(largeHost.esp32.maxConcurrentWorkers <= 2);

  const metrics = await getBuildQueueMetrics();
  assert.equal(metrics.backend, 'in-memory-local');
  assert.equal(metrics.distributed, false);
});

test('Compiler cache keys are deterministic and invalidate cleanly across board/opt/lib/source changes', () => {
  const base = {
    fqbn: 'arduino:avr:uno',
    platformId: 'arduino:avr',
    coreVersion: '1.8.8',
    arduinoCliVersion: '1.6.0',
    optimization: 'Os' as const,
    buildFlags: ['-Wall' as const],
    libraries: [{ name: 'Servo', version: '1.3.0' }],
    files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
  };

  const k1 = computeCompilerCacheKeys(base);
  const k2 = computeCompilerCacheKeys({ ...base });
  assert.equal(k1.coreArchiveKey, k2.coreArchiveKey);
  assert.equal(k1.buildCacheKey, k2.buildCacheKey);

  const kOpt = computeCompilerCacheKeys({ ...base, optimization: 'O2' });
  assert.notEqual(kOpt.coreArchiveKey, k1.coreArchiveKey);
  assert.notEqual(kOpt.buildCacheKey, k1.buildCacheKey);

  const kSrc = computeCompilerCacheKeys({
    ...base,
    files: [{ path: 'sketch.ino', content: 'void setup(){pinMode(13,OUTPUT);} void loop(){}' }],
  });
  assert.equal(kSrc.coreArchiveKey, k1.coreArchiveKey);
  assert.notEqual(kSrc.buildCacheKey, k1.buildCacheKey);
});

test('Artifact storage abstraction and ESP32 bootloader/partitions/merged retention', async () => {
  const cloudUnconfigured = new CloudObjectArtifactStorage({});
  assert.equal((await cloudUnconfigured.probeReadiness()).ok, false);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-storage-test-'));
  const workerOut = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-esp32-out-'));
  const buildId = `bld_esp32_multi_${Date.now().toString(36)}`;

  try {
    const localStorage = new LocalTempArtifactStorage(tmpRoot);
    assert.equal((await localStorage.probeReadiness()).ok, true);
    await localStorage.writeObject(buildId, 'test.bin', Buffer.from([1, 2, 3, 4]));
    assert.equal((await localStorage.readObject(buildId, 'test.bin')).length, 4);

    // ESP32 multi-binary retention test
    const espImg = Buffer.alloc(512);
    espImg[0] = 0xe9;
    const partImg = Buffer.alloc(64);
    partImg[0] = 0xaa;
    partImg[1] = 0x50;

    await fs.writeFile(path.join(workerOut, 'sketch.ino.bin'), espImg);
    await fs.writeFile(path.join(workerOut, 'sketch.ino.bootloader.bin'), espImg);
    await fs.writeFile(path.join(workerOut, 'sketch.ino.partitions.bin'), partImg);
    await fs.writeFile(path.join(workerOut, 'sketch.ino.merged.bin'), espImg);

    const stored = await storeBuildArtifacts({
      buildId,
      sourceOutputDir: workerOut,
      candidateFiles: [
        'sketch.ino.bin',
        'sketch.ino.bootloader.bin',
        'sketch.ino.partitions.bin',
        'sketch.ino.merged.bin',
      ],
      primaryExtension: '.bin',
      allowedExtensions: ['.bin', '.elf', '.map'],
    });

    assert.equal(stored.validationErrors.length, 0);
    const names = stored.artifacts.map((a) => a.fileName);
    assert.ok(names.includes('firmware.bin'));
    assert.ok(names.includes('bootloader.bin'));
    assert.ok(names.includes('partitions.bin'));
    assert.ok(names.includes('merged.bin'));
    assert.equal(stored.artifacts.find((a) => a.fileName === 'firmware.bin')?.isPrimary, true);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
    await fs.rm(workerOut, { recursive: true, force: true });
    await fs.rm(path.join(ARTIFACT_ROOT_DIR, buildId), { recursive: true, force: true });
  }
});

test('End-to-End Integration: Editor -> POST /api/builds -> Queue -> Artifact Storage -> Browser AvrEmulatorAdapter -> Circuit LED', async () => {
  resetBuildQueueForTesting();
  const createdBuildIds: string[] = [];

  // Real AVR machine-code HEX driving D13 HIGH (DDRB=0x20, PORTB=0x20)
  const realAvrHex = encodeIntelHex(
    wordsToBytesLE([ldi(16, 0x20), outIo(0x04, 16), outIo(0x05, 16), rjmp(-1)])
  );

  setCompilerIsolationProviderForTesting(
    new MockCompilerIsolationProvider(async (_req, outDir) => {
      await fs.writeFile(path.join(outDir, 'sketch.ino.hex'), realAvrHex, 'utf8');
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
        outputDir: outDir,
        artifactFiles: ['sketch.ino.hex'],
        stdout: 'Sketch uses 8 bytes (0%) of program storage space. Maximum is 32256 bytes.\n',
        stderr: '',
      };
    })
  );

  try {
    const req = new NextRequest('http://localhost:3000/api/builds', {
      method: 'POST',
      headers: new Headers({
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
        'content-type': 'application/json',
        'x-ori-demo-session': '1',
      }),
      body: JSON.stringify({
        projectId: 'demo-e2e-blink',
        board: TargetBoard.ARDUINO_UNO,
        files: [
          {
            path: 'sketch.ino',
            content: 'void setup(){pinMode(13, OUTPUT); digitalWrite(13, HIGH);} void loop(){}',
          },
        ],
        libraries: [],
        optimization: 'Os',
        buildFlags: [],
        verbose: false,
      }),
    });

    const postRes = await postBuildRoute(req);
    assert.equal(postRes.status, 202);
    const postJson = (await postRes.json()) as { build: { buildId: string } };
    const buildId = postJson.build.buildId;
    createdBuildIds.push(buildId);

    // Wait for queue completion
    let job = await getBuildJobById(buildId);
    for (let i = 0; i < 40 && job && job.lifecycleState !== 'COMPLETED'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = await getBuildJobById(buildId);
    }
    assert.equal(job?.lifecycleState, 'COMPLETED');

    // Fetch real compiled artifact via HTTP route
    const artifactRes = await getArtifactsRoute(
      new NextRequest(`http://localhost:3000/api/builds/${buildId}/artifacts?demo=1`, {
        method: 'GET',
        headers: new Headers({
          origin: 'http://localhost:3000',
          host: 'localhost:3000',
          'x-ori-demo-session': '1',
        }),
      }),
      { params: Promise.resolve({ id: buildId }) }
    );
    assert.equal(artifactRes.status, 200);
    const artifactBytes = new Uint8Array(await artifactRes.arrayBuffer());

    // Load fetched bytes into AVR browser adapter & drive circuit bridge LED
    const adapter = new AvrEmulatorAdapter();
    await adapter.initialize({ board: TargetBoard.ARDUINO_UNO });
    const loaded = await adapter.loadFirmware({
      format: 'ihex',
      board: TargetBoard.ARDUINO_UNO,
      fileName: 'firmware.hex',
      data: artifactBytes,
      buildId,
    });
    assert.equal(loaded.ok, true);

    const nodes: CircuitComponentNode[] = [
      {
        instanceId: 'uno',
        componentId: 'mcu-arduino-uno',
        label: 'Arduino Uno R3',
        category: 'Microcontrollers',
        x: 48,
        y: 48,
        rotation: 0,
        pins: ['D13', 'GND_1'],
      },
      {
        instanceId: 'led',
        componentId: 'passive-led-5mm',
        label: 'Status LED',
        category: 'Power & Passives',
        x: 320,
        y: 48,
        rotation: 0,
        pins: ['ANODE', 'CATHODE'],
      },
    ];
    const wires: CircuitWire[] = [
      { id: 'w1', fromInstanceId: 'uno', fromPin: 'D13', toInstanceId: 'led', toPin: 'ANODE', color: '#22C55E' },
      { id: 'w2', fromInstanceId: 'uno', fromPin: 'GND_1', toInstanceId: 'led', toPin: 'CATHODE', color: '#1E293B' },
    ];

    const bridge = new CircuitRuntimeBridge();
    bridge.setCircuit(TargetBoard.ARDUINO_UNO, nodes, wires);

    adapter.start();
    adapter.stepSlice(500);
    const snap = bridge.synchronize(adapter);

    assert.equal(adapter.getState().pins['D13'].digitalHigh, true);
    assert.equal(snap.peripherals['led'].active, true);
    assert.equal(snap.peripherals['led'].outputs.brightness, 1);

    adapter.dispose();
  } finally {
    resetBuildQueueForTesting();
    for (const id of createdBuildIds) {
      await fs.rm(path.join(ARTIFACT_ROOT_DIR, id), { recursive: true, force: true });
    }
  }
});

test('Queue fails closed when ORIV_QUEUE_BACKEND=redis without ORIV_REDIS_URL', async () => {
  const prevBackend = process.env.ORIV_QUEUE_BACKEND;
  const prevUrl = process.env.ORIV_REDIS_URL;
  const prevUrl2 = process.env.REDIS_URL;
  process.env.ORIV_QUEUE_BACKEND = 'redis';
  delete process.env.ORIV_REDIS_URL;
  delete process.env.REDIS_URL;

  try {
    const res = await enqueueBuildJob(
      {
        projectId: 'proj-redis-fail',
        board: TargetBoard.ARDUINO_UNO,
        files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
        libraries: [],
        optimization: 'Os',
        buildFlags: [],
        verbose: false,
      },
      'demo-user'
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 503);
      assert.equal(res.code, 'QUEUE_BACKEND_UNCONFIGURED');
    }
  } finally {
    if (prevBackend === undefined) delete process.env.ORIV_QUEUE_BACKEND;
    else process.env.ORIV_QUEUE_BACKEND = prevBackend;
    if (prevUrl !== undefined) process.env.ORIV_REDIS_URL = prevUrl;
    if (prevUrl2 !== undefined) process.env.REDIS_URL = prevUrl2;
  }
});

test('Security: container mode verifies libraries against trusted compiler manifest, rejecting unlisted/forged libraries', async () => {
  const manifest = await readTrustedCompilerManifest();
  assert.ok(manifest.some((l) => l.name === 'Servo' && l.version === '1.3.0'));

  const adapter = new ArduinoAvrCompilerAdapter();
  const fakeContainerProvider = {
    providerId: 'container-compiler-isolation',
    async probeCapabilities() {
      return {
        available: true,
        providerId: 'container-compiler-isolation',
        mode: 'container' as const,
        runtimeBinary: 'docker',
        verifiedIsolation: true,
        networkIsolated: true,
        filesystemIsolated: true,
        resourceLimitsEnforced: true,
        reason: 'test container cap',
      };
    },
    async execute() {
      throw new Error('Should not execute compiler when library manifest check fails');
    },
  };

  const res = await adapter.compile({
    buildId: 'bld_untrusted_lib_test',
    projectId: 'proj-sec',
    userId: 'demo-user',
    board: TargetBoard.ARDUINO_UNO,
    fqbn: 'arduino:avr:uno',
    processorId: 'atmega328p',
    files: [{ path: 'sketch.ino', content: 'void setup(){} void loop(){}' }],
    libraries: [{ name: 'UnlistedEvilLib', version: '9.9.9' }],
    optimization: 'Os',
    verbose: false,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    isolationProvider: fakeContainerProvider,
  });

  assert.equal(res.ok, false);
  assert.equal(res.failureCode, 'DEPENDENCY_RESOLUTION_FAILED');
});
