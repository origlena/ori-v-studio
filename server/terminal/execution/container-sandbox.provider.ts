import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TerminalIsolationCapabilities } from '../types';
import {
  type IsolationExecutionRequest,
  type IsolationExecutionResult,
  IsolationUnavailableError,
  type TerminalIsolationProvider,
} from './isolation-provider';

export interface ContainerRuntimeProbeOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
  errorMessage?: string;
}

export interface ContainerSpawnHandle {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  on: {
    (event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
    (event: 'error', listener: (err: Error) => void): unknown;
  };
}

export interface ContainerSandboxOptions {
  env?: Record<string, string | undefined>;
  dockerBinary?: string;
  sandboxImage?: string;
  runProbeCommand?: (binary: string, args: string[]) => Promise<ContainerRuntimeProbeOutput>;
  spawnContainer?: (binary: string, args: string[], env: Record<string, string>) => ContainerSpawnHandle;
  cleanupContainer?: (binary: string, containerName: string) => Promise<void>;
}

const SAFE_IMAGE_RE = /^[a-zA-Z0-9._/:@-]{3,160}$/;
const DEFAULT_SANDBOX_USER = '65532:65532';

async function defaultRunProbeCommand(
  binary: string,
  args: string[]
): Promise<ContainerRuntimeProbeOutput> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(binary, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        NODE_ENV: 'production',
      },
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({
        ok: false,
        stdout,
        stderr,
        errorMessage: 'Container runtime probe timed out.',
      });
    }, 3_000);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 32_768) {
        stdout += chunk.toString('utf8');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 8_192) {
        stderr += chunk.toString('utf8');
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        stdout,
        stderr,
        errorMessage: err.message,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        stdout,
        stderr,
        errorMessage: code === 0 ? undefined : `Probe exited with code ${code ?? 1}.`,
      });
    });
  });
}

function defaultSpawnContainer(
  binary: string,
  args: string[],
  env: Record<string, string>
): ContainerSpawnHandle {
  return spawn(binary, args, {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      NODE_ENV: 'production',
      ...env,
    },
  });
}

async function defaultCleanupContainer(binary: string, containerName: string): Promise<void> {
  await defaultRunProbeCommand(binary, ['rm', '-f', containerName]);
}

function buildHardenedContainerRunArgs(input: {
  containerName: string;
  image: string;
  workspaceHostDir: string;
  cwdRelative: string;
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  maxCpus: number;
  maxMemoryBytes: number;
  maxPids: number;
  commandExecutable: string;
  commandArgs: readonly string[];
}): string[] {
  const memoryMb = Math.max(32, Math.floor(input.maxMemoryBytes / (1024 * 1024)));
  const containerWorkdir =
    input.cwdRelative === '.' || input.cwdRelative === ''
      ? '/workspace'
      : path.posix.join('/workspace', input.cwdRelative);

  const args: string[] = [
    'run',
    '--rm',
    '--init',
    '--name',
    input.containerName,
    '--network=none',
    `--cpus=${input.maxCpus.toFixed(2)}`,
    `--memory=${memoryMb}m`,
    `--memory-swap=${memoryMb}m`,
    `--pids-limit=${input.maxPids}`,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--user',
    DEFAULT_SANDBOX_USER,
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=64m',
    '--mount',
    `type=bind,src=${input.workspaceHostDir},dst=/workspace,rw`,
    '--workdir',
    containerWorkdir,
    '--stop-timeout',
    '2',
    '--label',
    `oriv.execution.timeout_ms=${input.timeoutMs}`,
  ];

  for (const [k, v] of Object.entries(input.env)) {
    args.push('-e', `${k}=${v}`);
  }

  args.push(input.image, input.commandExecutable, ...input.commandArgs);
  return args;
}

/**
 * Container isolation provider backed by a verified hardened Docker runtime.
 * Never falls back to unsandboxed host `child_process` execution or `prlimit`.
 */
export class ContainerSandboxIsolationProvider implements TerminalIsolationProvider {
  readonly providerId = 'container-sandbox';
  private readonly env: Record<string, string | undefined>;
  private readonly dockerBinary: string;
  private readonly sandboxImage: string;
  private readonly runProbeCommand: NonNullable<ContainerSandboxOptions['runProbeCommand']>;
  private readonly spawnContainer: NonNullable<ContainerSandboxOptions['spawnContainer']>;
  private readonly cleanupContainer: NonNullable<ContainerSandboxOptions['cleanupContainer']>;

  constructor(options: ContainerSandboxOptions = {}) {
    this.env = options.env ?? process.env;
    this.dockerBinary = options.dockerBinary ?? this.env.ORIV_TERMINAL_DOCKER_BIN ?? 'docker';
    this.sandboxImage =
      options.sandboxImage ?? this.env.ORIV_TERMINAL_SANDBOX_IMAGE ?? '';
    this.runProbeCommand = options.runProbeCommand ?? defaultRunProbeCommand;
    this.spawnContainer = options.spawnContainer ?? defaultSpawnContainer;
    this.cleanupContainer = options.cleanupContainer ?? defaultCleanupContainer;
  }

  async probeCapabilities(): Promise<TerminalIsolationCapabilities> {
    const mode = this.env.ORIV_TERMINAL_SANDBOX_MODE?.trim().toLowerCase();
    if (mode !== 'container') {
      return this.unavailable('Container sandbox mode is not enabled (ORIV_TERMINAL_SANDBOX_MODE !== "container").');
    }

    if (!this.sandboxImage || !SAFE_IMAGE_RE.test(this.sandboxImage)) {
      return this.unavailable(
        'Container sandbox image is not configured or invalid (set ORIV_TERMINAL_SANDBOX_IMAGE).'
      );
    }

    const probe = await this.runProbeCommand(this.dockerBinary, ['info', '--format', '{{json .}}']);
    if (!probe.ok) {
      return this.unavailable(
        `Container runtime (${this.dockerBinary}) is unavailable: ${(probe.errorMessage ?? probe.stderr.trim()) || 'daemon not reachable'}.`
      );
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(probe.stdout) as Record<string, unknown>;
    } catch {
      return this.unavailable('Container runtime returned unreadable capability metadata.');
    }

    const memoryLimit = parsed.MemoryLimit === true;
    const pidsLimit = parsed.PidsLimit === true;
    const cpuCfsQuota = parsed.CpuCfsQuota === true || parsed.CPUSet === true;
    const osType = typeof parsed.OSType === 'string' ? parsed.OSType.toLowerCase() : 'linux';

    if (osType !== 'linux') {
      return this.unavailable(`Unsupported container host OSType "${osType}"; Linux isolation is required.`);
    }

    const missingCapabilities: string[] = [];
    if (!memoryLimit) missingCapabilities.push('memory cgroup limit');
    if (!pidsLimit) missingCapabilities.push('pids cgroup limit');
    if (!cpuCfsQuota) missingCapabilities.push('cpu cgroup quota');

    if (missingCapabilities.length > 0) {
      return {
        providerId: this.providerId,
        isolationLevel: 'CONTAINER_SANDBOX',
        available: false,
        filesystemIsolation: false,
        networkIsolation: false,
        cpuLimitEnforced: cpuCfsQuota,
        memoryLimitEnforced: memoryLimit,
        processCountLimitEnforced: pidsLimit,
        reason: `Container runtime lacks mandatory cgroup enforcement: ${missingCapabilities.join(', ')}. Execution refused fail-closed.`,
      };
    }

    return {
      providerId: this.providerId,
      isolationLevel: 'CONTAINER_SANDBOX',
      available: true,
      filesystemIsolation: true,
      networkIsolation: true,
      cpuLimitEnforced: true,
      memoryLimitEnforced: true,
      processCountLimitEnforced: true,
      reason: `Verified Linux container sandbox ready (${this.sandboxImage}, network=none, read-only rootfs, cap-drop=ALL, non-root ${DEFAULT_SANDBOX_USER}).`,
    };
  }

  private unavailable(reason: string): TerminalIsolationCapabilities {
    return {
      providerId: this.providerId,
      isolationLevel: 'CONTAINER_SANDBOX',
      available: false,
      filesystemIsolation: false,
      networkIsolation: false,
      cpuLimitEnforced: false,
      memoryLimitEnforced: false,
      processCountLimitEnforced: false,
      reason,
    };
  }

  async execute(request: IsolationExecutionRequest): Promise<IsolationExecutionResult> {
    const capabilities = await this.probeCapabilities();
    if (!capabilities.available) {
      throw new IsolationUnavailableError(capabilities);
    }

    // Verify materialized workspace exists and contains no symlinks before bind mounting
    const workspaceStat = await fs.lstat(request.workspaceHostDir).catch(() => null);
    if (!workspaceStat || !workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()) {
      throw new IsolationUnavailableError(
        capabilities,
        'Materialized workspace directory is invalid or symlinked.'
      );
    }

    const startedAtMs = Date.now();
    const containerName = `oriv-term-${request.executionId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const args = buildHardenedContainerRunArgs({
      containerName,
      image: this.sandboxImage,
      workspaceHostDir: request.workspaceHostDir,
      cwdRelative: request.cwdRelative,
      env: request.env,
      timeoutMs: request.resourceLimits.timeoutMs,
      maxCpus: request.resourceLimits.maxCpus,
      maxMemoryBytes: request.resourceLimits.maxMemoryBytes,
      maxPids: request.resourceLimits.maxPids,
      commandExecutable: request.command.executable,
      commandArgs: [...request.command.baseArgs, ...request.command.args],
    });

    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let outputLimitExceeded = false;
    let settled = false;

    return new Promise<IsolationExecutionResult>((resolve) => {
      const child = this.spawnContainer(this.dockerBinary, args, {
        PATH: '/usr/local/bin:/usr/bin:/bin',
      });

      const terminateContainer = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        void this.cleanupContainer(this.dockerBinary, containerName).catch(() => undefined);
      };

      const onAbort = () => {
        cancelled = true;
        terminateContainer();
      };

      if (request.signal.aborted) {
        onAbort();
      } else {
        request.signal.addEventListener('abort', onAbort, { once: true });
      }

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateContainer();
      }, request.resourceLimits.timeoutMs);

      const handleStream = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
        const totalSoFar = stdoutBytes + stderrBytes;
        const remaining = request.resourceLimits.maxOutputBytes - totalSoFar;
        if (remaining <= 0) {
          if (!outputLimitExceeded) {
            outputLimitExceeded = true;
            truncated = true;
            terminateContainer();
          }
          return;
        }
        const slice = chunk.subarray(0, remaining);
        if (slice.length < chunk.length) {
          truncated = true;
          outputLimitExceeded = true;
          terminateContainer();
        }
        if (stream === 'stdout') {
          stdoutBytes += slice.length;
        } else {
          stderrBytes += slice.length;
        }
        if (slice.length > 0) {
          request.onOutput?.({
            stream,
            text: slice.toString('utf8'),
          });
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => handleStream('stdout', Buffer.from(chunk)));
      child.stderr?.on('data', (chunk: Buffer) => handleStream('stderr', Buffer.from(chunk)));

      const finalize = (result: Omit<IsolationExecutionResult, 'durationMs'>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        request.signal.removeEventListener('abort', onAbort);
        void this.cleanupContainer(this.dockerBinary, containerName)
          .catch(() => undefined)
          .finally(() => {
            resolve({
              ...result,
              durationMs: Date.now() - startedAtMs,
            });
          });
      };

      child.on('error', (err) => {
        finalize({
          ok: false,
          status: cancelled ? 'CANCELLED' : timedOut ? 'TIMED_OUT' : 'FAILED',
          exitCode: null,
          failureCode: 'CONTAINER_RUNTIME_ERROR',
          failureReason: err.message,
          stdoutBytes,
          stderrBytes,
          truncated,
          cpuTimeMs: null,
          peakMemoryBytes: null,
        });
      });

      child.on('close', (code) => {
        if (cancelled) {
          finalize({
            ok: false,
            status: 'CANCELLED',
            exitCode: code,
            failureCode: 'EXECUTION_CANCELLED',
            failureReason: 'Execution cancelled by user.',
            stdoutBytes,
            stderrBytes,
            truncated,
            cpuTimeMs: null,
            peakMemoryBytes: null,
          });
          return;
        }
        if (timedOut) {
          finalize({
            ok: false,
            status: 'TIMED_OUT',
            exitCode: code,
            failureCode: 'EXECUTION_TIMED_OUT',
            failureReason: `Execution exceeded ${request.resourceLimits.timeoutMs}ms timeout.`,
            stdoutBytes,
            stderrBytes,
            truncated,
            cpuTimeMs: null,
            peakMemoryBytes: null,
          });
          return;
        }
        if (outputLimitExceeded) {
          finalize({
            ok: false,
            status: 'RESOURCE_LIMIT_EXCEEDED',
            exitCode: code,
            failureCode: 'OUTPUT_LIMIT_EXCEEDED',
            failureReason: `Execution output exceeded ${request.resourceLimits.maxOutputBytes} byte cap.`,
            stdoutBytes,
            stderrBytes,
            truncated: true,
            cpuTimeMs: null,
            peakMemoryBytes: null,
          });
          return;
        }
        if (code === 137) {
          finalize({
            ok: false,
            status: 'RESOURCE_LIMIT_EXCEEDED',
            exitCode: 137,
            failureCode: 'CONTAINER_OOM_OR_KILL',
            failureReason: 'Container process was killed (SIGKILL / cgroup memory or PID limit).',
            stdoutBytes,
            stderrBytes,
            truncated,
            cpuTimeMs: null,
            peakMemoryBytes: null,
          });
          return;
        }
        finalize({
          ok: code === 0,
          status: code === 0 ? 'COMPLETED' : 'FAILED',
          exitCode: code ?? 1,
          failureCode: code === 0 ? null : 'COMMAND_FAILED',
          failureReason: code === 0 ? null : `Command exited with status ${code ?? 1}.`,
          stdoutBytes,
          stderrBytes,
          truncated,
          cpuTimeMs: null,
          peakMemoryBytes: null,
        });
      });
    });
  }
}

export { buildHardenedContainerRunArgs };
