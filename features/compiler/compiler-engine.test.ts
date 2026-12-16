import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { TargetBoard } from '@/types';
import {
  createBuildRequestSchema,
  resolveBoardFqbn,
} from '@/features/compiler/types/compiler.types';
import {
  parseCompilerDiagnostics,
  parseMemoryUsageReport,
  sanitizeCompilerPath,
} from '@/server/compiler/diagnostics/diagnostic-parser';
import {
  validateBuildReportJsonBuffer,
  validateElfBuffer,
  validateEsp32BinBuffer,
  validateIntelHexBuffer,
  validateLinkerMapBuffer,
} from '@/server/compiler/artifacts/artifact-manager';
import { ArduinoAvrCompilerAdapter } from '@/server/compiler/targets/arduino-avr.adapter';
import { Esp32CompilerAdapter } from '@/server/compiler/targets/esp32.adapter';
import { getActiveCompilerIsolationProvider } from '@/server/compiler/build-queue';
import { GET as getBuildsEnv, POST as postBuild } from '@/app/api/builds/route';

function makeRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
): NextRequest {
  const headers = new Headers(options.headers ?? {});
  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers,
  };
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
    init.body = JSON.stringify(options.body);
  }
  return new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]);
}

test('Build request Zod schema enforces safe source paths, curated libraries, Mega 2560, and payload limits', () => {
  const valid = createBuildRequestSchema.safeParse({
    projectId: 'demo-avr-01',
    board: TargetBoard.ARDUINO_MEGA,
    processorId: 'atmega2560',
    mainFile: 'sketch.ino',
    files: [
      { path: 'sketch.ino', content: 'void setup() {} void loop() {}' },
      { path: 'include/config.h', content: '#pragma once\n#define LED_PIN 13' },
    ],
    libraries: [{ name: 'Servo', version: '1.3.0' }],
    optimization: 'Os',
    buildFlags: ['-Wall'],
    idempotencyKey: 'build_req_12345678',
    verbose: false,
  });
  assert.equal(valid.success, true);

  const traversal = createBuildRequestSchema.safeParse({
    projectId: 'demo-avr-01',
    board: TargetBoard.ARDUINO_UNO,
    files: [{ path: '../etc/passwd', content: 'void setup() {}' }],
  });
  assert.equal(traversal.success, false);

  const arbitraryLib = createBuildRequestSchema.safeParse({
    projectId: 'demo-avr-01',
    board: TargetBoard.ARDUINO_UNO,
    files: [{ path: 'sketch.ino', content: 'void setup() {}' }],
    libraries: [{ name: 'https://evil.example/lib.git', version: '1.0.0' }],
  });
  assert.equal(arbitraryLib.success, false);

  const duplicateLib = createBuildRequestSchema.safeParse({
    projectId: 'demo-avr-01',
    board: TargetBoard.ARDUINO_UNO,
    files: [{ path: 'sketch.ino', content: 'void setup() {}' }],
    libraries: [
      { name: 'Servo', version: '1.3.0' },
      { name: 'Servo', version: '1.3.0' },
    ],
  });
  assert.equal(duplicateLib.success, false);

  const duplicateFiles = createBuildRequestSchema.safeParse({
    projectId: 'demo-avr-01',
    board: TargetBoard.ARDUINO_UNO,
    files: [
      { path: 'sketch.ino', content: 'void setup() {}' },
      { path: 'SKETCH.INO', content: 'void loop() {}' },
    ],
  });
  assert.equal(duplicateFiles.success, false);
});

test('Board-to-toolchain FQBN resolution accurately distinguishes Uno, Classic Nano variants, Mega 2560, and ESP32', () => {
  const uno = resolveBoardFqbn(TargetBoard.ARDUINO_UNO);
  assert.equal(uno?.fqbn, 'arduino:avr:uno');
  assert.equal(uno?.mcu, 'ATmega328P');

  const nanoNew = resolveBoardFqbn(TargetBoard.ARDUINO_NANO, 'atmega328');
  assert.equal(nanoNew?.fqbn, 'arduino:avr:nano:cpu=atmega328');

  const nanoOld = resolveBoardFqbn(TargetBoard.ARDUINO_NANO, 'atmega328old');
  assert.equal(nanoOld?.fqbn, 'arduino:avr:nano:cpu=atmega328old');

  const mega = resolveBoardFqbn(TargetBoard.ARDUINO_MEGA);
  assert.equal(mega?.fqbn, 'arduino:avr:mega');
  assert.equal(mega?.mcu, 'ATmega2560');
  assert.equal(mega?.processorId, 'atmega2560');

  const esp32 = resolveBoardFqbn(TargetBoard.ESP32_DEVKIT, 'esp32doit-devkit-v1');
  assert.equal(esp32?.fqbn, 'esp32:esp32:esp32doit-devkit-v1');

  const esp32Generic = resolveBoardFqbn(TargetBoard.ESP32_DEVKIT, 'esp32', {
    clockFrequency: '160MHz',
    flashSize: '8MB',
    flashMode: 'dio',
  });
  assert.equal(esp32Generic?.fqbn, 'esp32:esp32:esp32:CPUFreq=160,FlashSize=8M,FlashMode=dio');

  const invalidProc = resolveBoardFqbn(TargetBoard.ARDUINO_NANO, 'nonexistent');
  assert.equal(invalidProc, null);
});

test('Diagnostic parser extracts real GCC errors, warnings, memory stats, and strips host temp paths', () => {
  const sampleOutput = [
    '/tmp/oriv-build-abc123/sketch/sketch.ino:4:15: error: expected \';\' before \'}\' token',
    '/tmp/oriv-build-abc123/sketch/sensor.cpp:12:7: warning: unused variable \'rawVal\' [-Wunused-variable]',
    'Sketch uses 924 bytes (2%) of program storage space. Maximum is 32256 bytes.',
    'Global variables use 9 bytes (0%) of dynamic memory, leaving 2039 bytes for local variables. Maximum is 2048 bytes.',
  ].join('\n');

  const diagnostics = parseCompilerDiagnostics(sampleOutput, 'main.ino');
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0].severity, 'error');
  assert.equal(diagnostics[0].file, 'main.ino');
  assert.equal(diagnostics[0].line, 4);
  assert.equal(diagnostics[0].column, 15);
  assert.equal(diagnostics[0].rawLine?.includes('/tmp/oriv-build-'), false);

  assert.equal(diagnostics[1].severity, 'warning');
  assert.equal(diagnostics[1].file, 'sensor.cpp');
  assert.equal(diagnostics[1].code, '-Wunused-variable');

  const memory = parseMemoryUsageReport(sampleOutput);
  assert.ok(memory);
  assert.equal(memory.flashBytes, 924);
  assert.equal(memory.flashMaxBytes, 32256);
  assert.equal(memory.ramBytes, 9);
  assert.equal(memory.ramMaxBytes, 2048);

  assert.equal(
    sanitizeCompilerPath('/opt/oriv-toolchain/data/packages/arduino/hardware/avr/1.8.8/Arduino.h'),
    '<toolchain>/arduino/hardware/avr/1.8.8/Arduino.h'
  );
});

test('Artifact validators strictly verify Intel HEX, ELF, ESP32 BIN, GNU ld MAP, and JSON build reports', () => {
  const validHex = Buffer.from(':100000000C945C000C946E000C946E000C946E00CA\n:00000001FF\n', 'utf8');
  assert.equal(validateIntelHexBuffer(validHex).valid, true);

  const badChecksumHex = Buffer.from(':100000000C945C000C946E000C946E000C946E00FF\n:00000001FF\n', 'utf8');
  assert.equal(validateIntelHexBuffer(badChecksumHex).valid, false);

  const missingEofHex = Buffer.from(':100000000C945C000C946E000C946E000C946E00CA\n', 'utf8');
  assert.equal(validateIntelHexBuffer(missingEofHex).valid, false);

  const validElf = Buffer.alloc(64);
  validElf[0] = 0x7f;
  validElf[1] = 0x45;
  validElf[2] = 0x4c;
  validElf[3] = 0x46;
  assert.equal(validateElfBuffer(validElf).valid, true);
  assert.equal(validateElfBuffer(Buffer.from('not an elf')).valid, false);

  const validEspBin = Buffer.alloc(512);
  validEspBin[0] = 0xe9;
  assert.equal(validateEsp32BinBuffer(validEspBin).valid, true);
  assert.equal(validateEsp32BinBuffer(Buffer.alloc(512)).valid, false);

  const validMap = Buffer.from('Memory Configuration\n.text 0x00000000 0x3a0\n', 'utf8');
  assert.equal(validateLinkerMapBuffer(validMap).valid, true);
  assert.equal(validateLinkerMapBuffer(Buffer.from('invalid')).valid, false);

  const validReport = Buffer.from(JSON.stringify({ buildId: 'bld_1234' }), 'utf8');
  assert.equal(validateBuildReportJsonBuffer(validReport).valid, true);
  assert.equal(validateBuildReportJsonBuffer(Buffer.from('{}')).valid, false);
});

test('LIVE AVR INTEGRATION — Uno, Classic Nano (New/Old), and Mega 2560 (skips honestly if toolchain/isolation unavailable)', async (t) => {
  const adapter = new ArduinoAvrCompilerAdapter();
  const probe = await adapter.probe();
  const isolation = await getActiveCompilerIsolationProvider().probeCapabilities();

  if (!probe.installed || !isolation.available) {
    t.skip(
      `INFRASTRUCTURE BLOCKER: Live AVR compilation skipped because toolchain installed=${probe.installed}, isolation available=${isolation.available} (${isolation.reason}).`
    );
    return;
  }

  const targets = [
    { board: TargetBoard.ARDUINO_UNO, fqbn: 'arduino:avr:uno', proc: 'atmega328p' },
    { board: TargetBoard.ARDUINO_NANO, fqbn: 'arduino:avr:nano:cpu=atmega328', proc: 'atmega328' },
    { board: TargetBoard.ARDUINO_NANO, fqbn: 'arduino:avr:nano:cpu=atmega328old', proc: 'atmega328old' },
    { board: TargetBoard.ARDUINO_MEGA, fqbn: 'arduino:avr:mega', proc: 'atmega2560' },
  ];

  for (const target of targets) {
    const res = await adapter.compile({
      buildId: `live_avr_${target.proc}_${Date.now().toString(36)}`,
      projectId: 'demo-live-avr',
      userId: 'demo-user',
      board: target.board,
      fqbn: target.fqbn,
      processorId: target.proc,
      mainFile: 'sketch.ino',
      files: [
        {
          path: 'sketch.ino',
          content: 'void setup(){ pinMode(LED_BUILTIN, OUTPUT); } void loop(){ digitalWrite(LED_BUILTIN, HIGH); }',
        },
      ],
      libraries: [],
      optimization: 'Os',
      verbose: false,
      timeoutMs: 30_000,
      signal: new AbortController().signal,
    });
    assert.equal(res.ok, true, `${target.fqbn} failed: ${res.failureReason}`);
    assert.equal(res.lifecycleState, 'COMPLETED');
    assert.ok(res.artifacts.some((a) => a.extension === '.hex' && a.validated));
    assert.ok(res.artifacts.some((a) => a.extension === '.elf' && a.validated));
    assert.ok(res.artifacts.some((a) => a.fileName === 'build-report.json' && a.validated));
  }
});

test('LIVE ESP32 INTEGRATION — Classic ESP32 adapter probes honestly and never mocks build success', async (t) => {
  const adapter = new Esp32CompilerAdapter();
  const probe = await adapter.probe();
  const isolation = await getActiveCompilerIsolationProvider().probeCapabilities();

  if (!probe.installed || !isolation.available) {
    const result = await adapter.compile({
      buildId: `esp32_honest_${Date.now().toString(36)}`,
      projectId: 'demo-esp32-check',
      userId: 'demo-user',
      board: TargetBoard.ESP32_DEVKIT,
      fqbn: 'esp32:esp32:esp32doit-devkit-v1',
      processorId: 'esp32doit-devkit-v1',
      mainFile: 'sketch.ino',
      files: [{ path: 'sketch.ino', content: 'void setup() {} void loop() {}' }],
      libraries: [],
      optimization: 'Os',
      verbose: false,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    });

    assert.equal(result.ok, false);
    assert.ok(
      result.failureCode === 'COMPILER_ISOLATION_UNAVAILABLE' ||
        result.failureCode === 'TOOLCHAIN_UNAVAILABLE'
    );
    assert.equal(result.artifacts.length, 0);
    t.diagnostic(
      `Honest ESP32 unavailable behavior verified (code=${result.failureCode}); live ESP32 binary compile requires CI/Docker worker.`
    );
    return;
  }

  const espTargets = [
    { fqbn: 'esp32:esp32:esp32doit-devkit-v1', processorId: 'esp32doit-devkit-v1' },
    { fqbn: 'esp32:esp32:esp32', processorId: 'esp32' },
  ];

  for (const target of espTargets) {
    const result = await adapter.compile({
      buildId: `live_esp32_${target.processorId.replace(/[^a-z0-9]/gi, '_')}_${Date.now().toString(36)}`,
      projectId: 'demo-live-esp32',
      userId: 'demo-user',
      board: TargetBoard.ESP32_DEVKIT,
      fqbn: target.fqbn,
      processorId: target.processorId,
      mainFile: 'sketch.ino',
      files: [{ path: 'sketch.ino', content: 'void setup() { Serial.begin(115200); } void loop() {}' }],
      libraries: [],
      optimization: 'Os',
      verbose: false,
      timeoutMs: 55_000,
      signal: new AbortController().signal,
    });
    assert.equal(result.ok, true, `${target.fqbn} compile failed: ${result.failureReason}`);
    assert.ok(result.artifacts.some((a) => a.extension === '.bin' && a.validated));
    assert.ok(result.artifacts.some((a) => a.extension === '.elf' && a.validated));
    assert.ok(result.artifacts.some((a) => a.fileName === 'build-report.json' && a.validated));
  }
});

test('Build API routes require authentication on GET /api/builds, enforce CSRF, and fail closed under default isolation', async () => {
  // 1. Unauthenticated GET /api/builds must return 401
  const unauthGetRes = await getBuildsEnv(makeRequest('http://localhost:3000/api/builds'));
  assert.equal(unauthGetRes.status, 401);

  // 2. Demo-authenticated GET /api/builds returns 200 with Mega 2560 and fail-closed isolation info
  const authGetRes = await getBuildsEnv(
    makeRequest('http://localhost:3000/api/builds', {
      headers: { 'x-ori-demo-session': '1' },
    })
  );
  assert.equal(authGetRes.status, 200);
  const envJson = (await authGetRes.json()) as {
    environment: {
      workerIsolationMode: string;
      boards: Array<{ board: string; mcu: string }>;
    };
  };
  assert.equal(envJson.environment.workerIsolationMode, 'disabled');
  assert.ok(envJson.environment.boards.some((b) => b.board === TargetBoard.ARDUINO_MEGA && b.mcu === 'ATmega2560'));

  // 3. Cross-origin POST rejected with 403 CSRF
  const csrfRes = await postBuild(
    makeRequest('http://localhost:3000/api/builds', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        host: 'localhost:3000',
        'x-ori-demo-session': '1',
      },
      body: {
        projectId: 'demo-csrf',
        board: TargetBoard.ARDUINO_UNO,
        files: [{ path: 'sketch.ino', content: 'void setup() {} void loop() {}' }],
      },
    })
  );
  assert.equal(csrfRes.status, 403);

  // 4. Unauthenticated POST rejected with 401
  const unauthPostRes = await postBuild(
    makeRequest('http://localhost:3000/api/builds', {
      method: 'POST',
      headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
      body: {
        projectId: 'demo-unauth',
        board: TargetBoard.ARDUINO_UNO,
        files: [{ path: 'sketch.ino', content: 'void setup() {} void loop() {}' }],
      },
    })
  );
  assert.equal(unauthPostRes.status, 401);

  // 5. Demo Mode targeting non-demo project rejected with 403
  const demoEscapeRes = await postBuild(
    makeRequest('http://localhost:3000/api/builds', {
      method: 'POST',
      headers: {
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
        'x-ori-demo-session': '1',
      },
      body: {
        projectId: 'personal-user-project-999',
        board: TargetBoard.ARDUINO_UNO,
        files: [{ path: 'sketch.ino', content: 'void setup() {} void loop() {}' }],
      },
    })
  );
  assert.equal(demoEscapeRes.status, 403);

  // 6. Default fail-closed isolation returns 503 COMPILER_ISOLATION_UNAVAILABLE
  const failClosedRes = await postBuild(
    makeRequest('http://localhost:3000/api/builds', {
      method: 'POST',
      headers: {
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
        'x-ori-demo-session': '1',
      },
      body: {
        projectId: 'demo-avr-failclosed',
        board: TargetBoard.ARDUINO_MEGA,
        files: [{ path: 'sketch.ino', content: 'void setup() {} void loop() {}' }],
      },
    })
  );
  assert.equal(failClosedRes.status, 503);
  const failClosedJson = (await failClosedRes.json()) as { code?: string };
  assert.equal(failClosedJson.code, 'COMPILER_ISOLATION_UNAVAILABLE');
});
