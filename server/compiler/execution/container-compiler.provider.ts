import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { CompilerIsolationCapabilities } from '@/features/compiler/types/compiler.types';
import { computeArchitectureResourceBudgets } from '@/server/compiler/queue/queue-adapter';
import {
  CompilerIsolationUnavailableError,
  type CompilerIsolationProvider,
  type CompilerWorkerExecutionRequest,
  type CompilerWorkerExecutionResult,
} from './isolation-provider';

const execFileAsync = promisify(execFile);

const DEFAULT_WORKER_IMAGE = 'oriv-compile-worker:latest';
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_LOG_LINES = 1000;

export interface ContainerCompilerProviderOptions {
  env?: Record<string, string | undefined>;
  runtimeBinary?: string;
  workerImage?: string;
  expectedDigest?: string;
  memoryLimitMb?: number;
  cpuLimit?: string;
  pidsLimit?: number;
}

/**
 * Verified Linux Docker/OCI container isolation provider for firmware compilation.
 *
 * Enforces:
 * - --network=none (zero outbound network access during compilation)
 * - --read-only root filesystem with bounded tmpfs & ephemeral build mount
 * - --cap-drop=ALL and --security-opt=no-new-privileges
 * - --memory, --cpus, --pids-limit resource quotas
 * - Dedicated container cleanup (`docker rm -f`) on cancellation or timeout
 * - Fails closed with COMPILER_ISOLATION_UNAVAILABLE when Docker/OCI daemon or image is missing
 */
export class ContainerCompilerIsolationProvider implements CompilerIsolationProvider {
  readonly providerId = 'container-compiler-isolation';

  private readonly env: Record<string, string | undefined>;
  private readonly runtimeBinary: string;
  private readonly workerImage: string;
  private readonly expectedDigest: string | undefined;
  private readonly memoryLimitMbOverride?: number;
  private readonly cpuLimitOverride?: string;
  private readonly pidsLimitOverride?: number;

  constructor(options?: ContainerCompilerProviderOptions) {
    this.env = options?.env ?? process.env;
    this.runtimeBinary =
      options?.runtimeBinary ||
      this.env.ORIV_COMPILER_CONTAINER_RUNTIME?.trim() ||
      'docker';
    this.workerImage =
      options?.workerImage ||
      this.env.ORIV_COMPILER_WORKER_IMAGE?.trim() ||
      DEFAULT_WORKER_IMAGE;
    this.expectedDigest =
      options?.expectedDigest?.trim() ||
      this.env.ORIV_COMPILER_WORKER_DIGEST?.trim() ||
      undefined;
    this.memoryLimitMbOverride = options?.memoryLimitMb;
    this.cpuLimitOverride = options?.cpuLimit;
    this.pidsLimitOverride = options?.pidsLimit;
  }

  async cleanupOrphanContainers(): Promise<number> {
    if (!['docker', 'podman'].includes(this.runtimeBinary)) return 0;
    try {
      const { stdout } = await execFileAsync(
        this.runtimeBinary,
        ['ps', '-a', '--filter', 'name=oriv-build-', '--format', '{{.Names}}'],
        { timeout: 4_000 }
      );
      const names = stdout
        .split(/\r?\n/)
        .map((n) => n.trim())
        .filter((n) => n.startsWith('oriv-build-'));
      for (const name of names) {
        await execFileAsync(this.runtimeBinary, ['rm', '-f', name], { timeout: 4_000 }).catch(
          () => {}
        );
      }
      return names.length;
    } catch {
      return 0;
    }
  }

  async probeCapabilities(): Promise<CompilerIsolationCapabilities> {
    if (!['docker', 'podman'].includes(this.runtimeBinary)) {
      return {
        available: false,
        providerId: this.providerId,
        mode: 'container',
        runtimeBinary: null,
        verifiedIsolation: false,
        networkIsolated: false,
        filesystemIsolated: false,
        resourceLimitsEnforced: false,
        reason: `Unsupported container runtime "${this.runtimeBinary}". Only docker or podman is allowed.`,
      };
    }

    try {
      await execFileAsync(this.runtimeBinary, ['info', '--format', '{{.ServerVersion}}'], {
        timeout: 4_000,
      });
    } catch {
      return {
        available: false,
        providerId: this.providerId,
        mode: 'container',
        runtimeBinary: this.runtimeBinary,
        verifiedIsolation: false,
        networkIsolated: false,
        filesystemIsolated: false,
        resourceLimitsEnforced: false,
        reason: `Container runtime "${this.runtimeBinary}" daemon is not reachable in this environment.`,
      };
    }

    try {
      const { stdout } = await execFileAsync(
        this.runtimeBinary,
        ['image', 'inspect', '--format', '{{json .RepoDigests}}', this.workerImage],
        { timeout: 4_000 }
      );
      if (this.expectedDigest) {
        let digests: string[] = [];
        try {
          const parsed = JSON.parse(stdout.trim());
          if (Array.isArray(parsed)) {
            digests = parsed.filter((d): d is string => typeof d === 'string');
          }
        } catch {
          digests = [];
        }
        const matched =
          this.workerImage.includes(`@${this.expectedDigest}`) ||
          digests.some((d) => d.endsWith(`@${this.expectedDigest}`) || d === this.expectedDigest);
        if (!matched) {
          return {
            available: false,
            providerId: this.providerId,
            mode: 'container',
            runtimeBinary: this.runtimeBinary,
            verifiedIsolation: false,
            networkIsolated: false,
            filesystemIsolated: false,
            resourceLimitsEnforced: false,
            reason: `Compiler worker image "${this.workerImage}" failed pinned digest verification (expected ${this.expectedDigest}).`,
          };
        }
      }
    } catch {
      return {
        available: false,
        providerId: this.providerId,
        mode: 'container',
        runtimeBinary: this.runtimeBinary,
        verifiedIsolation: false,
        networkIsolated: false,
        filesystemIsolated: false,
        resourceLimitsEnforced: false,
        reason: `Hardened compiler worker image "${this.workerImage}" is not present locally. Build workers/compile-worker/Dockerfile first.`,
      };
    }

    return {
      available: true,
      providerId: this.providerId,
      mode: 'container',
      runtimeBinary: this.runtimeBinary,
      verifiedIsolation: true,
      networkIsolated: true,
      filesystemIsolated: true,
      resourceLimitsEnforced: true,
      reason: `Verified ${this.runtimeBinary} isolation active with hardened worker image "${this.workerImage}".`,
    };
  }

  async execute(
    request: CompilerWorkerExecutionRequest
  ): Promise<CompilerWorkerExecutionResult> {
    const caps = await this.probeCapabilities();
    if (!caps.available) {
      throw new CompilerIsolationUnavailableError(caps);
    }

    const tempOutputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-container-out-'));
    const containerName = `oriv-build-${request.buildId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)}`;

    const budgets = computeArchitectureResourceBudgets();
    const archBudget = request.fqbn.startsWith('esp32:') ? budgets.esp32 : budgets.avr;
    const memoryLimitMb = this.memoryLimitMbOverride ?? archBudget.containerMemoryLimitMb;
    const cpuLimit = this.cpuLimitOverride ?? archBudget.containerCpuLimit;
    const pidsLimit = this.pidsLimitOverride ?? archBudget.pidsLimit;
    const tmpfsSizeMb = archBudget.tmpfsSizeMb;

    const dockerArgs = [
      'run',
      '--rm',
      '-i',
      '--name',
      containerName,
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      '--memory',
      `${memoryLimitMb}m`,
      '--memory-swap',
      `${memoryLimitMb}m`,
      '--cpus',
      cpuLimit,
      '--pids-limit',
      String(pidsLimit),
      '--tmpfs',
      `/tmp:rw,noexec,nosuid,size=${tmpfsSizeMb}m`,
      '-v',
      `${tempOutputDir}:/work-out:rw`,
      '-e',
      'ORIV_WORKER_OUTPUT_DIR=/work-out',
      this.workerImage,
    ];

    const payload = JSON.stringify({
      buildId: request.buildId,
      fqbn: request.fqbn,
      mainFile: request.mainFile,
      files: request.files,
      optimization: request.optimization,
      buildFlags: request.buildFlags ?? [],
      verbose: request.verbose,
      timeoutMs: request.timeoutMs,
      outputDir: '/work-out',
    });

    const cleanup = async () => {
      await fs.rm(tempOutputDir, { recursive: true, force: true }).catch(() => {});
    };

    const forceRemoveContainer = () => {
      execFile(this.runtimeBinary, ['rm', '-f', containerName], { timeout: 5_000 }, () => {});
    };

    return new Promise<CompilerWorkerExecutionResult>((resolve) => {
      const child = spawn(this.runtimeBinary, dockerArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });

      let stdoutLineBuffer = '';
      let rawStdout = '';
      let rawStderr = '';
      let totalOutputBytes = 0;
      let logLines = 0;
      let timedOut = false;
      let cancelled = false;
      let resourceLimitExceeded = false;
      let finalResult: {
        ok: boolean;
        exitCode: number | null;
        artifactFiles: string[];
        failureCode?: string;
        failureReason?: string;
      } | null = null;

      const terminate = (reason: 'timeout' | 'cancel' | 'limit') => {
        if (reason === 'timeout') timedOut = true;
        if (reason === 'cancel') cancelled = true;
        if (reason === 'limit') resourceLimitExceeded = true;
        forceRemoveContainer();
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            child.kill('SIGTERM');
          }
          setTimeout(() => {
            if (!child.killed && child.pid) {
              try {
                process.kill(-child.pid, 'SIGKILL');
              } catch {
                child.kill('SIGKILL');
              }
            }
          }, 700).unref();
        }
      };

      const timeoutHandle = setTimeout(() => {
        terminate('timeout');
      }, request.timeoutMs + 3_000);
      timeoutHandle.unref();

      const onAbort = () => terminate('cancel');
      if (request.signal.aborted) {
        onAbort();
      } else {
        request.signal.addEventListener('abort', onAbort, { once: true });
      }

      const appendBoundedLog = (line: string, stream: 'stdout' | 'stderr' | 'system') => {
        const bytes = Buffer.byteLength(line, 'utf8');
        totalOutputBytes += bytes;
        logLines += 1;
        if (totalOutputBytes > MAX_OUTPUT_BYTES || logLines > MAX_LOG_LINES) {
          if (!resourceLimitExceeded) {
            request.onLog?.(
              '[compiler-isolation] Output size limit exceeded (256 KB / 1000 lines). Terminating container.',
              'system'
            );
            terminate('limit');
          }
          return;
        }
        if (stream === 'stderr') {
          rawStderr += (rawStderr ? '\n' : '') + line;
        } else {
          rawStdout += (rawStdout ? '\n' : '') + line;
        }
        request.onLog?.(line, stream);
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutLineBuffer += chunk.toString('utf8');
        let idx: number;
        while ((idx = stdoutLineBuffer.indexOf('\n')) !== -1) {
          const line = stdoutLineBuffer.slice(0, idx).trim();
          stdoutLineBuffer = stdoutLineBuffer.slice(idx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed.type === 'log' && typeof parsed.line === 'string') {
              appendBoundedLog(
                parsed.line,
                parsed.stream === 'stderr' ? 'stderr' : 'stdout'
              );
            } else if (parsed.type === 'stage' && typeof parsed.stage === 'string') {
              request.onStage?.(parsed.stage as CompilerWorkerExecutionRequest['onStage'] extends ((s: infer S) => void) | undefined ? S : never);
            } else if (parsed.type === 'result') {
              finalResult = {
                ok: Boolean(parsed.ok),
                exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : null,
                artifactFiles: Array.isArray(parsed.artifactFiles)
                  ? parsed.artifactFiles.filter((f): f is string => typeof f === 'string')
                  : [],
                failureCode: typeof parsed.failureCode === 'string' ? parsed.failureCode : undefined,
                failureReason:
                  typeof parsed.failureReason === 'string' ? parsed.failureReason : undefined,
              };
            }
          } catch {
            appendBoundedLog(line, 'stdout');
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) appendBoundedLog(line, 'stderr');
        }
      });

      child.on('close', (code) => {
        clearTimeout(timeoutHandle);
        request.signal.removeEventListener('abort', onAbort);

        if (code === 137 && !cancelled && !timedOut) {
          resourceLimitExceeded = true;
        }

        if (finalResult && !resourceLimitExceeded && !cancelled && !timedOut) {
          resolve({
            ok: finalResult.ok,
            exitCode: finalResult.exitCode,
            timedOut: false,
            cancelled: false,
            resourceLimitExceeded: false,
            outputDir: tempOutputDir,
            artifactFiles: finalResult.artifactFiles,
            stdout: rawStdout,
            stderr: rawStderr,
            failureCode: finalResult.failureCode,
            failureReason: finalResult.failureReason,
            isolationProvider: this.providerId,
            cleanup,
          });
          return;
        }

        resolve({
          ok: false,
          exitCode: code,
          timedOut,
          cancelled,
          resourceLimitExceeded,
          outputDir: tempOutputDir,
          artifactFiles: [],
          stdout: rawStdout,
          stderr: rawStderr,
          failureCode: resourceLimitExceeded
            ? 'RESOURCE_LIMIT_EXCEEDED'
            : timedOut
            ? 'BUILD_TIMEOUT'
            : cancelled
            ? 'BUILD_CANCELLED'
            : 'WORKER_CRASHED',
          failureReason: resourceLimitExceeded
            ? 'Compiler container exceeded enforced memory/output resource limits.'
            : timedOut
            ? `Compilation exceeded ${Math.round(request.timeoutMs / 1000)}s container timeout.`
            : cancelled
            ? 'Build was cancelled by user.'
            : `Isolated compiler container exited unexpectedly (code ${code ?? 'unknown'}).`,
          isolationProvider: this.providerId,
          cleanup,
        });
      });

      child.on('error', (err) => {
        clearTimeout(timeoutHandle);
        request.signal.removeEventListener('abort', onAbort);
        void cleanup();
        resolve({
          ok: false,
          exitCode: null,
          timedOut: false,
          cancelled: false,
          resourceLimitExceeded: false,
          outputDir: null,
          artifactFiles: [],
          stdout: rawStdout,
          stderr: err.message,
          failureCode: 'COMPILER_ISOLATION_UNAVAILABLE',
          failureReason: `Failed to start isolated compiler container: ${err.message}`,
          isolationProvider: this.providerId,
        });
      });

      child.stdin.write(payload);
      child.stdin.end();
    });
  }
}
