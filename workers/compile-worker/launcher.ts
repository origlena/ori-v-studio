import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type {
  AllowedBuildFlag,
  BuildLifecycleState,
  OptimizationLevel,
} from '@/features/compiler/types/compiler.types';
import type { CompileSourceFile } from '@/server/compiler/core/compiler.interface';
import { getToolchainPaths } from '@/server/compiler/targets/toolchain-config';

const MAX_LAUNCHER_OUTPUT_BYTES = 256 * 1024;
const MAX_LAUNCHER_LOG_LINES = 1000;

export interface WorkerLaunchInput {
  buildId: string;
  fqbn: string;
  mainFile?: string;
  files: CompileSourceFile[];
  optimization: OptimizationLevel;
  buildFlags?: AllowedBuildFlag[];
  verbose: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  /**
   * Mandatory verified OS-level isolation wrapper (`bwrap` or `nsjail`).
   * `shell: false` alone is NOT isolation and is refused.
   */
  sandboxBinary: 'bwrap' | 'nsjail';
  onEvent?: (event: WorkerStreamEvent) => void;
}

export type WorkerStreamEvent =
  | { type: 'log'; stream: 'stdout' | 'stderr'; line: string }
  | { type: 'stage'; stage: BuildLifecycleState }
  | {
      type: 'result';
      ok: boolean;
      exitCode: number | null;
      timedOut: boolean;
      resourceLimitExceeded?: boolean;
      outputDir: string | null;
      artifactFiles: string[];
      failureCode?: string;
      failureReason?: string;
    };

export interface WorkerExecutionResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  resourceLimitExceeded?: boolean;
  outputDir: string | null;
  artifactFiles: string[];
  stdout: string;
  stderr: string;
  failureCode?: string;
  failureReason?: string;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited
    }
  }
}

/**
 * Spawns `workers/compile-worker/worker.mjs` strictly inside a verified OS sandbox
 * (`bwrap` or `nsjail`) with scrubbed environment, detached process group cleanup,
 * and bounded stdout/stderr buffering.
 */
export async function spawnIsolatedCompileWorker(
  input: WorkerLaunchInput
): Promise<WorkerExecutionResult> {
  if (input.sandboxBinary !== 'bwrap' && input.sandboxBinary !== 'nsjail') {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      cancelled: false,
      outputDir: null,
      artifactFiles: [],
      stdout: '',
      stderr: '',
      failureCode: 'COMPILER_ISOLATION_UNAVAILABLE',
      failureReason:
        'Refused to launch compile worker without a verified OS-level sandbox binary (bwrap or nsjail).',
    };
  }

  const workerScript = path.resolve(process.cwd(), 'workers', 'compile-worker', 'worker.mjs');
  const paths = getToolchainPaths();
  const hostOutDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-sandbox-out-'));

  const minimalEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    PATH: `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${path.dirname(paths.cliBin)}`,
    HOME: '/tmp',
    TMPDIR: '/tmp',
    NODE_OPTIONS: '--max-old-space-size=256',
    ARDUINO_CLI_BIN: paths.cliBin,
    ARDUINO_DIRECTORIES_DATA: paths.dataDir,
    ARDUINO_DIRECTORIES_DOWNLOADS: paths.downloadsDir,
    ARDUINO_DIRECTORIES_USER: paths.userDir,
    ORIV_WORKER_OUTPUT_DIR: '/work-out',
  };

  const nodePrefix = path.resolve(path.dirname(process.execPath), '..');
  const needsNodePrefixBind =
    !process.execPath.startsWith('/usr/') &&
    !process.execPath.startsWith('/bin/') &&
    nodePrefix !== '/';

  const sandboxArgs: string[] =
    input.sandboxBinary === 'bwrap'
      ? [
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
          ...(needsNodePrefixBind ? ['--ro-bind-try', nodePrefix, nodePrefix] : []),
          '--ro-bind',
          paths.rootDir,
          paths.rootDir,
          '--ro-bind',
          workerScript,
          '/worker.mjs',
          '--bind',
          hostOutDir,
          '/work-out',
          '--tmpfs',
          '/tmp',
          '--proc',
          '/proc',
          '--dev',
          '/dev',
          '/bin/sh',
          '-c',
          `ulimit -f 65536 -t ${Math.max(10, Math.ceil(input.timeoutMs / 1000) + 5)} -n 256; exec "$0" "$@"`,
          process.execPath,
          '/worker.mjs',
        ]
      : [
          '--mode',
          'o',
          '--disable_clone_newuser',
          '--time_limit',
          String(Math.ceil(input.timeoutMs / 1000) + 5),
          '--rlimit_as',
          '768',
          '--rlimit_nproc',
          '64',
          '--rlimit_fsize',
          '32',
          '-R',
          '/usr',
          '-R',
          '/lib',
          '-R',
          '/bin',
          '-R',
          paths.rootDir,
          '-R',
          `${workerScript}:/worker.mjs`,
          '-B',
          `${hostOutDir}:/work-out`,
          '-T',
          '/tmp',
          '--',
          process.execPath,
          '/worker.mjs',
        ];

  return new Promise<WorkerExecutionResult>((resolve) => {
    const child = spawn(input.sandboxBinary, sandboxArgs, {
      cwd: os.tmpdir(),
      env: minimalEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: true,
    });

    let stdoutBuffer = '';
    let rawStdout = '';
    let rawStderr = '';
    let totalBytes = 0;
    let totalLines = 0;
    let finalResult: Extract<WorkerStreamEvent, { type: 'result' }> | null = null;
    let cancelled = false;
    let timedOut = false;
    let resourceLimitExceeded = false;

    const terminate = (reason: 'cancel' | 'timeout' | 'limit') => {
      if (reason === 'cancel') cancelled = true;
      if (reason === 'timeout') timedOut = true;
      if (reason === 'limit') resourceLimitExceeded = true;
      killProcessGroup(child.pid, 'SIGTERM');
      setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL');
      }, 700).unref();
    };

    const hardTimeout = setTimeout(() => {
      terminate('timeout');
    }, input.timeoutMs + 3_000);
    hardTimeout.unref();

    const onAbort = () => terminate('cancel');
    if (input.signal.aborted) {
      onAbort();
    } else {
      input.signal.addEventListener('abort', onAbort, { once: true });
    }

    const recordBoundedLine = (line: string, stream: 'stdout' | 'stderr') => {
      totalBytes += Buffer.byteLength(line, 'utf8');
      totalLines += 1;
      if (totalBytes > MAX_LAUNCHER_OUTPUT_BYTES || totalLines > MAX_LAUNCHER_LOG_LINES) {
        if (!resourceLimitExceeded) {
          terminate('limit');
        }
        return;
      }
      if (stream === 'stderr') {
        rawStderr += (rawStderr ? '\n' : '') + line;
      } else {
        rawStdout += (rawStdout ? '\n' : '') + line;
      }
      input.onEvent?.({ type: 'log', stream, line });
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      let nlIndex: number;
      while ((nlIndex = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, nlIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(nlIndex + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as WorkerStreamEvent;
          if (parsed.type === 'log') {
            recordBoundedLine(parsed.line, parsed.stream);
          } else if (parsed.type === 'stage') {
            input.onEvent?.(parsed);
          } else if (parsed.type === 'result') {
            finalResult = parsed;
            input.onEvent?.(parsed);
          }
        } catch {
          recordBoundedLine(line, 'stdout');
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) recordBoundedLine(line, 'stderr');
      }
    });

    child.on('error', (err) => {
      clearTimeout(hardTimeout);
      input.signal.removeEventListener('abort', onAbort);
      resolve({
        ok: false,
        exitCode: null,
        timedOut,
        cancelled,
        resourceLimitExceeded,
        outputDir: hostOutDir,
        artifactFiles: [],
        stdout: rawStdout,
        stderr: rawStderr || err.message,
        failureCode: 'WORKER_SPAWN_ERROR',
        failureReason: `Failed to launch sandboxed compile worker: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      clearTimeout(hardTimeout);
      input.signal.removeEventListener('abort', onAbort);

      if (finalResult && !cancelled && !timedOut && !resourceLimitExceeded) {
        resolve({
          ok: finalResult.ok,
          exitCode: finalResult.exitCode,
          timedOut: finalResult.timedOut,
          cancelled: false,
          resourceLimitExceeded: finalResult.resourceLimitExceeded,
          outputDir: finalResult.ok ? hostOutDir : null,
          artifactFiles: finalResult.artifactFiles ?? [],
          stdout: rawStdout,
          stderr: rawStderr,
          failureCode: finalResult.failureCode,
          failureReason: finalResult.failureReason,
        });
        return;
      }

      resolve({
        ok: false,
        exitCode: code,
        timedOut,
        cancelled,
        resourceLimitExceeded,
        outputDir: hostOutDir,
        artifactFiles: [],
        stdout: rawStdout,
        stderr: rawStderr,
        failureCode: resourceLimitExceeded
          ? 'RESOURCE_LIMIT_EXCEEDED'
          : cancelled
          ? 'BUILD_CANCELLED'
          : timedOut
          ? 'BUILD_TIMEOUT'
          : 'WORKER_CRASHED',
        failureReason: resourceLimitExceeded
          ? 'Sandboxed compile worker exceeded output/memory limits.'
          : cancelled
          ? 'Build was cancelled by user.'
          : timedOut
          ? `Compile worker timed out after ${Math.round(input.timeoutMs / 1000)}s.`
          : `Compile worker exited unexpectedly (code ${code ?? 'unknown'}).`,
      });
    });

    const payload = JSON.stringify({
      buildId: input.buildId,
      fqbn: input.fqbn,
      mainFile: input.mainFile,
      files: input.files,
      optimization: input.optimization,
      buildFlags: input.buildFlags ?? [],
      verbose: input.verbose,
      timeoutMs: input.timeoutMs,
      outputDir: '/work-out',
    });

    child.stdin.write(payload);
    child.stdin.end();
  });
}
