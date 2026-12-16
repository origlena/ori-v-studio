#!/usr/bin/env node
/**
 * ORI V STUDIO — Hardened Isolated Firmware Compile Worker
 *
 * Security invariants:
 * - Invoked exclusively inside a verified container (Docker/OCI) or OS sandbox (bwrap/nsjail).
 * - Never receives Firebase credentials, Gemini API keys, session secrets, or app env vars.
 * - Reads a single bounded JSON payload from stdin (<= 1 MiB).
 * - Validates buildId, FQBN allowlist (Uno, Nano New/Old, Mega 2560, Classic ESP32),
 *   source file paths, #include directives, and allowlisted build flags.
 * - Creates an ephemeral temp workspace with 0o700 permissions and rejects any symlinks.
 * - Executes `arduino-cli compile` with `shell: false` inside a detached process group so
 *   cancellation/timeout cleanly kills child gcc/ld processes with zero orphans.
 * - Bounds stdout/stderr output (256 KB / 1000 lines) and fails with RESOURCE_LIMIT_EXCEEDED if exceeded.
 * - Always cleans up temporary source directories in `finally`.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_FILES = 25;
const MAX_FILE_BYTES = 100 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_LINES = 1000;
const MAX_OUTPUT_ARTIFACTS_TOTAL_BYTES = 32 * 1024 * 1024;

const SAFE_PATH_RE =
  /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+){0,3}\.(?:ino|cpp|c|h|hpp|txt|json)$/;

const ALLOWED_FQBN_RE =
  /^(?:arduino:avr:uno|arduino:avr:nano:cpu=atmega328(?:old)?|arduino:avr:mega|esp32:esp32:esp32doit-devkit-v1|esp32:esp32:esp32(?::(?:(?:CPUFreq=(?:80|160|240)|FlashSize=(?:4M|8M|16M)|FlashMode=(?:qio|dio))(?:,(?:CPUFreq=(?:80|160|240)|FlashSize=(?:4M|8M|16M)|FlashMode=(?:qio|dio))){0,2}))?)$/;

const ALLOWED_OPTIMIZATION_FLAGS = new Set(['Os', 'O2', 'Og']);
const ALLOWED_EXTRA_FLAGS = new Set(['-Wall', '-Wextra', '-fno-exceptions']);

const FORBIDDEN_INCLUDE_RE =
  /#\s*include\s*["<]\s*(?:\/|\.\.\/|\\|[A-Za-z]:\\|\/etc\/|\/proc\/|\/sys\/|\/dev\/|\/var\/|\/home\/|\/root\/)/i;

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function readStdinBounded(limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    process.stdin.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Worker stdin payload exceeded 1 MiB safety limit.'));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Malformed compile worker payload.');
  }
  if (typeof payload.buildId !== 'string' || !/^[a-zA-Z0-9_-]{4,64}$/.test(payload.buildId)) {
    throw new Error('Invalid buildId.');
  }
  if (typeof payload.fqbn !== 'string' || !ALLOWED_FQBN_RE.test(payload.fqbn)) {
    throw new Error(`Disallowed or unsupported FQBN: ${String(payload.fqbn)}`);
  }
  if (!Array.isArray(payload.files) || payload.files.length === 0 || payload.files.length > MAX_FILES) {
    throw new Error(`Invalid source file count (1..${MAX_FILES} allowed).`);
  }
  if (payload.optimization && !ALLOWED_OPTIMIZATION_FLAGS.has(payload.optimization)) {
    throw new Error(`Disallowed optimization flag: ${String(payload.optimization)}`);
  }
  if (payload.buildFlags !== undefined) {
    if (!Array.isArray(payload.buildFlags) || payload.buildFlags.length > 3) {
      throw new Error('Invalid buildFlags array.');
    }
    for (const flag of payload.buildFlags) {
      if (typeof flag !== 'string' || !ALLOWED_EXTRA_FLAGS.has(flag)) {
        throw new Error(`Disallowed compiler flag: ${String(flag)}`);
      }
    }
  }

  let totalBytes = 0;
  const seen = new Set();
  for (const file of payload.files) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw new Error('Malformed file entry in payload.');
    }
    if (!SAFE_PATH_RE.test(file.path) || file.path.includes('..') || file.path.includes('\\')) {
      throw new Error(`Unsafe source file path rejected: ${file.path}`);
    }
    const lower = file.path.toLowerCase();
    if (seen.has(lower)) {
      throw new Error(`Duplicate source file path rejected: ${file.path}`);
    }
    seen.add(lower);

    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      throw new Error(`File ${file.path} exceeds 100 KB limit.`);
    }
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error('Total project source exceeds 512 KB limit.');
    }
    if (FORBIDDEN_INCLUDE_RE.test(file.content)) {
      throw new Error(
        `Security policy blocked forbidden filesystem #include directive in ${file.path}.`
      );
    }
  }
}

async function writeSafeWorkspaceFile(rootDir, relPath, content) {
  const dest = path.resolve(rootDir, relPath);
  if (!dest.startsWith(rootDir + path.sep)) {
    throw new Error(`Path escape rejected: ${relPath}`);
  }
  const parentDir = path.dirname(dest);
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  const parentStat = await fs.lstat(parentDir);
  if (parentStat.isSymbolicLink()) {
    throw new Error(`Symlink parent directory rejected: ${relPath}`);
  }
  await fs.writeFile(dest, content, { encoding: 'utf8', mode: 0o600 });
}

async function writeProjectWorkspace(sketchDir, files, mainFile) {
  const inoFiles = files.filter((f) => f.path.toLowerCase().endsWith('.ino'));
  const cppOrCFiles = files.filter((f) => /\.(cpp|c)$/i.test(f.path));

  let primaryInoSource = null;
  if (inoFiles.length > 0) {
    primaryInoSource =
      (mainFile ? inoFiles.find((f) => f.path === mainFile) : null) ?? inoFiles[0];
  } else if (cppOrCFiles.length > 0) {
    primaryInoSource =
      (mainFile ? cppOrCFiles.find((f) => f.path === mainFile) : null) ?? cppOrCFiles[0];
  }

  for (const file of files) {
    if (primaryInoSource && file.path === primaryInoSource.path) {
      await writeSafeWorkspaceFile(sketchDir, 'sketch.ino', file.content);
      continue;
    }

    if (file.path.toLowerCase().endsWith('.ino')) {
      const normalizedName = file.path.replace(/\//g, '_');
      await writeSafeWorkspaceFile(sketchDir, normalizedName, file.content);
      continue;
    }

    await writeSafeWorkspaceFile(sketchDir, file.path, file.content);

    if (file.path.startsWith('include/') && /\.(h|hpp)$/i.test(file.path)) {
      const baseHeader = path.basename(file.path);
      const existsAtRoot = files.some((f) => f.path === baseHeader);
      if (!existsAtRoot) {
        await writeSafeWorkspaceFile(sketchDir, baseHeader, file.content);
      }
    }
  }
}

function killProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited
    }
  }
}

async function listRegularArtifacts(dirPath) {
  const results = [];
  let totalBytes = 0;
  let entries = [];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { files: results, totalBytes };
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    const lstat = await fs.lstat(full).catch(() => null);
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) {
      continue;
    }
    if (/\.(hex|elf|bin|map)$/i.test(entry.name)) {
      totalBytes += lstat.size;
      results.push(entry.name);
    }
  }
  return { files: results, totalBytes };
}

async function runHealthcheck() {
  const cliBin = process.env.ARDUINO_CLI_BIN || '/opt/oriv-toolchain/bin/arduino-cli';
  const toolchainRoot = process.env.ORIV_TOOLCHAIN_ROOT || '/opt/oriv-toolchain';
  const manifestPath = path.join(toolchainRoot, 'manifest.json');
  try {
    const cliStat = await fs.stat(cliBin);
    if (!cliStat.isFile()) {
      throw new Error('arduino-cli missing');
    }
    const manifestRaw = await fs.readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestRaw);
    if (!Array.isArray(manifest.libraries) || manifest.libraries.length === 0) {
      throw new Error('Trusted compiler manifest is empty or invalid');
    }
    const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-hc-'));
    await fs.rm(probeDir, { recursive: true, force: true });
    process.stdout.write(
      JSON.stringify({
        ok: true,
        arduinoCli: cliBin,
        manifestLibraries: manifest.libraries.length,
        tmpDir: os.tmpdir(),
      }) + '\n'
    );
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : 'Worker healthcheck failed',
      }) + '\n'
    );
    process.exit(1);
  }
}

async function main() {
  if (process.argv.includes('--healthcheck')) {
    await runHealthcheck();
    return;
  }

  let tempRoot = null;
  let activeChildPid = null;

  const forwardSignal = (sig) => {
    if (activeChildPid) {
      killProcessGroup(activeChildPid, sig);
    }
  };
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));
  process.on('SIGINT', () => forwardSignal('SIGINT'));

  try {
    const raw = await readStdinBounded(MAX_STDIN_BYTES);
    const payload = JSON.parse(raw);
    validatePayload(payload);

    const cliBin = process.env.ARDUINO_CLI_BIN || '/opt/oriv-toolchain/bin/arduino-cli';
    const dataDir = process.env.ARDUINO_DIRECTORIES_DATA || '/opt/oriv-toolchain/data';
    const downloadsDir =
      process.env.ARDUINO_DIRECTORIES_DOWNLOADS || '/opt/oriv-toolchain/downloads';
    const userDir = process.env.ARDUINO_DIRECTORIES_USER || '/opt/oriv-toolchain/user';

    try {
      const stat = await fs.stat(cliBin);
      if (!stat.isFile()) {
        throw new Error('not a file');
      }
    } catch {
      emit({
        type: 'result',
        ok: false,
        exitCode: null,
        timedOut: false,
        artifactFiles: [],
        outputDir: null,
        failureCode: 'TOOLCHAIN_UNAVAILABLE',
        failureReason: 'arduino-cli binary is not installed in the isolated compiler worker.',
      });
      return;
    }

    emit({ type: 'stage', stage: 'PREPARING' });

    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-build-'));
    await fs.chmod(tempRoot, 0o700);
    const sketchDir = path.join(tempRoot, 'sketch');
    const buildCacheDir = path.join(tempRoot, 'cache');
    const coreCacheKey = `${payload.fqbn.replace(/[^a-zA-Z0-9._-]/g, '_')}_${payload.optimization || 'Os'}`;
    const coreCacheDir = path.join(tempRoot, 'core-cache', coreCacheKey);
    const configuredOutputDir =
      typeof payload.outputDir === 'string' && payload.outputDir === '/work-out'
        ? '/work-out'
        : process.env.ORIV_WORKER_OUTPUT_DIR === '/work-out'
        ? '/work-out'
        : path.join(tempRoot, 'out');

    await fs.mkdir(sketchDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(buildCacheDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(coreCacheDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(configuredOutputDir, { recursive: true, mode: 0o700 });

    await writeProjectWorkspace(sketchDir, payload.files, payload.mainFile);

    const optFlag =
      payload.optimization === 'O2'
        ? '-O2'
        : payload.optimization === 'Og'
        ? '-Og'
        : '-Os';

    const extraFlags = Array.isArray(payload.buildFlags) ? payload.buildFlags : [];
    const combinedFlags = [optFlag, ...extraFlags].join(' ');
    const mapFilePath = path.join(configuredOutputDir, 'firmware.map');

    const cliArgs = [
      'compile',
      '--fqbn',
      payload.fqbn,
      '--output-dir',
      configuredOutputDir,
      '--build-path',
      buildCacheDir,
      '--build-cache-path',
      coreCacheDir,
      '--no-color',
      '--warnings',
      'default',
      '--build-property',
      `compiler.cpp.extra_flags=${combinedFlags}`,
      '--build-property',
      `compiler.c.extra_flags=${combinedFlags}`,
      '--build-property',
      `compiler.c.elf.extra_flags=-Wl,-Map=${mapFilePath}`,
    ];

    if (payload.verbose) {
      cliArgs.push('--verbose');
    }

    cliArgs.push(sketchDir);

    const sanitizedEnv = {
      PATH: `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${path.dirname(cliBin)}`,
      HOME: tempRoot,
      TMPDIR: tempRoot,
      ARDUINO_DIRECTORIES_DATA: dataDir,
      ARDUINO_DIRECTORIES_DOWNLOADS: downloadsDir,
      ARDUINO_DIRECTORIES_USER: userDir,
      ARDUINO_METRICS_ENABLED: 'false',
      ARDUINO_UPDATER_ENABLE_NOTIFICATION: 'false',
      LANG: 'C.UTF-8',
    };

    const timeoutMs = Math.max(5_000, Math.min(90_000, Number(payload.timeoutMs) || 35_000));

    emit({ type: 'stage', stage: 'COMPILING' });

    const runResult = await new Promise((resolve) => {
      const child = spawn(cliBin, cliArgs, {
        cwd: tempRoot,
        env: sanitizedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });

      activeChildPid = child.pid ?? null;

      let timedOut = false;
      let resourceLimitExceeded = false;
      let totalOutputBytes = 0;
      let totalOutputLines = 0;
      let emittedLinking = false;

      const terminateChild = (reason) => {
        if (reason === 'timeout') timedOut = true;
        if (reason === 'limit') resourceLimitExceeded = true;
        killProcessGroup(child.pid, 'SIGTERM');
        setTimeout(() => {
          killProcessGroup(child.pid, 'SIGKILL');
        }, 700).unref();
      };

      const timer = setTimeout(() => {
        terminateChild('timeout');
      }, timeoutMs);
      timer.unref();

      const forwardLines = (chunk, streamName) => {
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const bytes = Buffer.byteLength(line, 'utf8');
          totalOutputBytes += bytes;
          totalOutputLines += 1;
          if (totalOutputBytes > MAX_OUTPUT_BYTES || totalOutputLines > MAX_OUTPUT_LINES) {
            if (!resourceLimitExceeded) {
              emit({
                type: 'log',
                stream: 'stderr',
                line: '[worker] Output buffer limit exceeded (256 KB / 1000 lines). Stopping compilation.',
              });
              terminateChild('limit');
            }
            return;
          }

          if (
            !emittedLinking &&
            /Linking everything together|avr-gcc.*-o.*\.elf|xtensa-esp32-elf-g\+\+.*-o.*\.elf/i.test(
              line
            )
          ) {
            emittedLinking = true;
            emit({ type: 'stage', stage: 'LINKING' });
          }

          emit({ type: 'log', stream: streamName, line });
        }
      };

      child.stdout.on('data', (chunk) => forwardLines(chunk, 'stdout'));
      child.stderr.on('data', (chunk) => forwardLines(chunk, 'stderr'));

      child.on('error', (err) => {
        clearTimeout(timer);
        activeChildPid = null;
        resolve({
          exitCode: null,
          timedOut,
          resourceLimitExceeded,
          spawnError: err.message,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        activeChildPid = null;
        resolve({
          exitCode: code,
          timedOut,
          resourceLimitExceeded,
          spawnError: null,
        });
      });
    });

    if (runResult.resourceLimitExceeded) {
      emit({
        type: 'result',
        ok: false,
        exitCode: runResult.exitCode,
        timedOut: false,
        resourceLimitExceeded: true,
        outputDir: null,
        artifactFiles: [],
        failureCode: 'RESOURCE_LIMIT_EXCEEDED',
        failureReason: 'Compiler output exceeded worker resource limits (256 KB / 1000 lines).',
      });
      return;
    }

    if (runResult.timedOut) {
      emit({
        type: 'result',
        ok: false,
        exitCode: runResult.exitCode,
        timedOut: true,
        outputDir: null,
        artifactFiles: [],
        failureCode: 'BUILD_TIMEOUT',
        failureReason: `Compilation exceeded the ${Math.round(timeoutMs / 1000)}s execution timeout.`,
      });
      return;
    }

    if (runResult.spawnError) {
      emit({
        type: 'result',
        ok: false,
        exitCode: null,
        timedOut: false,
        outputDir: null,
        artifactFiles: [],
        failureCode: 'WORKER_SPAWN_ERROR',
        failureReason: runResult.spawnError,
      });
      return;
    }

    if (runResult.exitCode !== 0) {
      emit({
        type: 'result',
        ok: false,
        exitCode: runResult.exitCode,
        timedOut: false,
        outputDir: null,
        artifactFiles: [],
        failureCode: 'COMPILE_FAILED',
        failureReason: `Compiler exited with status ${runResult.exitCode}.`,
      });
      return;
    }

    emit({ type: 'stage', stage: 'PACKAGING' });
    const artifactScan = await listRegularArtifacts(configuredOutputDir);
    if (artifactScan.totalBytes > MAX_OUTPUT_ARTIFACTS_TOTAL_BYTES) {
      emit({
        type: 'result',
        ok: false,
        exitCode: 0,
        timedOut: false,
        resourceLimitExceeded: true,
        outputDir: null,
        artifactFiles: [],
        failureCode: 'RESOURCE_LIMIT_EXCEEDED',
        failureReason: 'Compiled firmware artifacts exceeded 32 MiB disk output limit.',
      });
      return;
    }

    emit({
      type: 'result',
      ok: true,
      exitCode: 0,
      timedOut: false,
      outputDir: configuredOutputDir,
      artifactFiles: artifactScan.files,
    });
  } catch (err) {
    emit({
      type: 'result',
      ok: false,
      exitCode: null,
      timedOut: false,
      outputDir: null,
      artifactFiles: [],
      failureCode: 'WORKER_VALIDATION_ERROR',
      failureReason: err instanceof Error ? err.message : 'Unexpected compile worker failure.',
    });
  } finally {
    if (tempRoot) {
      // Remove ephemeral workspace/cache; if using external /work-out, leave validated output dir for caller cleanup.
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}

void main();
