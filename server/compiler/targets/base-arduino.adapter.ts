import {
  getSupportedBoardToolchain,
  type CompilerArchitecture,
  type CompilerDiagnostic,
  type FirmwareArtifactExtension,
  type ResolvedLibraryRecord,
} from '@/features/compiler/types/compiler.types';
import type {
  CompileRequest,
  CompileResult,
  CompilerAdapter,
  PlatformProbeResult,
} from '@/server/compiler/core/compiler.interface';
import {
  storeBuildArtifacts,
  storeBuildReportArtifact,
} from '@/server/compiler/artifacts/artifact-manager';
import {
  parseCompilerDiagnostics,
  parseMemoryUsageReport,
  sanitizeCompilerLogLine,
} from '@/server/compiler/diagnostics/diagnostic-parser';
import {
  CompilerIsolationUnavailableError,
  resolveDefaultCompilerIsolationProvider,
} from '@/server/compiler/execution/isolation-provider';
import { resolveProjectLibraries } from '@/server/compiler/libraries/library-manager';
import {
  listInstalledLibraries,
  readTrustedCompilerManifest,
} from '@/server/compiler/targets/toolchain-config';

export interface BaseArduinoAdapterConfig {
  architecture: Exclude<CompilerArchitecture, 'unsupported'>;
  platformId: string;
  primaryExtension: '.hex' | '.bin';
  allowedExtensions: readonly FirmwareArtifactExtension[];
  defaultFlashMax: number;
  defaultRamMax: number;
  probePlatform: () => Promise<PlatformProbeResult>;
}

/**
 * Shared hardened compilation pipeline for Arduino-CLI-based targets (AVR & Classic ESP32).
 *
 * Enforces:
 * 1. Verified CompilerIsolationProvider boundary (fail-closed by default — NEVER unsandboxed host execution)
 * 2. Real toolchain availability probe (honest TOOLCHAIN_UNAVAILABLE when absent)
 * 3. Server-side curated library resolution (`INSTALLING_DEPENDENCIES` stage)
 * 4. Isolated worker execution (`COMPILING` -> `LINKING` -> `PACKAGING`)
 * 5. Binary validation (HEX/ELF/BIN/MAP) + SHA-256 checksums + JSON build report artifact
 */
export class BaseArduinoCompilerAdapter implements CompilerAdapter {
  readonly architecture: Exclude<CompilerArchitecture, 'unsupported'>;
  readonly platformId: string;

  private readonly config: BaseArduinoAdapterConfig;

  constructor(config: BaseArduinoAdapterConfig) {
    this.config = config;
    this.architecture = config.architecture;
    this.platformId = config.platformId;
  }

  async probe(): Promise<PlatformProbeResult> {
    return this.config.probePlatform();
  }

  async compile(request: CompileRequest): Promise<CompileResult> {
    const startedAt = Date.now();
    const logs: string[] = [];
    const primaryFile = request.mainFile || request.files[0]?.path || 'sketch.ino';
    const provider = request.isolationProvider ?? resolveDefaultCompilerIsolationProvider();

    const pushLog = (line: string, stream: 'stdout' | 'stderr' | 'system' = 'system') => {
      const clean = sanitizeCompilerLogLine(line);
      if (logs.length < 1000) {
        logs.push(clean);
      }
      request.onLog?.(clean, stream);
    };

    // 1. Fail-closed isolation verification
    const isolationCaps = await provider.probeCapabilities();
    if (!isolationCaps.available || !isolationCaps.verifiedIsolation) {
      const reason = isolationCaps.reason;
      pushLog(`[isolation] ${reason}`, 'stderr');
      return {
        ok: false,
        status: 'failed',
        lifecycleState: 'FAILED',
        toolchainVersion: `${this.platformId} (isolation unavailable)`,
        durationMs: Date.now() - startedAt,
        diagnostics: [
          {
            id: 'diag-isolation-unavailable',
            severity: 'error',
            file: primaryFile,
            line: 1,
            column: 1,
            message: reason,
            code: 'COMPILER_ISOLATION_UNAVAILABLE',
          },
        ],
        artifacts: [],
        logs,
        failureReason: reason,
        failureCode: 'COMPILER_ISOLATION_UNAVAILABLE',
        isolationProvider: isolationCaps.providerId,
      };
    }

    // 2. Verify target toolchain availability (for container/mock providers, trust verified provider;
    //    for local-isolated providers, probe local /opt/oriv-toolchain directly)
    let toolchainVersion = `${this.platformId} (container-worker)`;
    let installedLibraries = await listInstalledLibraries();

    if (isolationCaps.mode === 'local-isolated') {
      const probe = await this.probe();
      if (!probe.installed) {
        pushLog(`[toolchain] ${probe.statusMessage}`, 'stderr');
        return {
          ok: false,
          status: 'failed',
          lifecycleState: 'FAILED',
          toolchainVersion: `${this.platformId} (unavailable)`,
          durationMs: Date.now() - startedAt,
          diagnostics: [
            {
              id: 'diag-toolchain-unavailable',
              severity: 'error',
              file: primaryFile,
              line: 1,
              column: 1,
              message: probe.statusMessage,
              code: 'TOOLCHAIN_UNAVAILABLE',
            },
          ],
          artifacts: [],
          logs,
          failureReason: probe.statusMessage,
          failureCode: 'TOOLCHAIN_UNAVAILABLE',
          isolationProvider: isolationCaps.providerId,
        };
      }
      toolchainVersion = `${this.platformId}@${probe.installedVersion}${
        probe.compilerVersion ? ` (${probe.compilerVersion})` : ''
      }`;
    } else if (isolationCaps.mode === 'mock') {
      toolchainVersion = `${this.platformId}@mock-test`;
      // In mock test mode, assume requested curated libraries are installed unless explicitly omitted
      if (installedLibraries.length === 0) {
        installedLibraries = request.libraries.map((l) => ({
          name: l.name,
          version: l.version,
        }));
      }
    }

    // 3. INSTALLING_DEPENDENCIES — verify & resolve curated project libraries
    request.onStageChange?.('INSTALLING_DEPENDENCIES');
    pushLog(
      `[dependencies] Verifying ${request.libraries.length} declared curated library dependency(ies) for ${this.architecture}...`
    );

    const trustedManifestLibraries =
      isolationCaps.mode === 'container' && installedLibraries.length === 0
        ? await readTrustedCompilerManifest()
        : installedLibraries;

    const libResolution = resolveProjectLibraries({
      architecture: this.architecture,
      requestedLibraries: request.libraries,
      installedLibraries: trustedManifestLibraries,
      files: request.files,
    });

    for (const warning of libResolution.warnings) {
      pushLog(`[dependencies] Warning: ${warning}`, 'stderr');
    }

    if (!libResolution.ok) {
      const diagnostics: CompilerDiagnostic[] = libResolution.errors.map((errMsg, idx) => ({
        id: `diag-lib-${idx + 1}`,
        severity: 'error',
        file: primaryFile,
        line: 1,
        column: 1,
        message: errMsg,
        code: 'DEPENDENCY_RESOLUTION_FAILED',
      }));
      for (const errMsg of libResolution.errors) {
        pushLog(`[dependencies] Error: ${errMsg}`, 'stderr');
      }
      return {
        ok: false,
        status: 'failed',
        lifecycleState: 'FAILED',
        toolchainVersion,
        durationMs: Date.now() - startedAt,
        diagnostics,
        artifacts: [],
        resolvedLibraries: libResolution.resolved,
        logs,
        failureReason: libResolution.errors[0],
        failureCode: 'DEPENDENCY_RESOLUTION_FAILED',
        isolationProvider: isolationCaps.providerId,
      };
    }

    // 4. COMPILING / LINKING — invoke verified CompilerIsolationProvider
    request.onStageChange?.('COMPILING');
    pushLog(
      `[compiler] Starting isolated compilation (${isolationCaps.providerId}) for ${request.fqbn} (-${request.optimization})`
    );

    let workerResult;
    try {
      workerResult = await provider.execute({
        buildId: request.buildId,
        fqbn: request.fqbn,
        mainFile: request.mainFile,
        files: request.files,
        optimization: request.optimization,
        buildFlags: request.buildFlags,
        verbose: request.verbose,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        onLog: (line, stream) => pushLog(line, stream ?? 'stdout'),
        onStage: (stage) => request.onStageChange?.(stage),
      });
    } catch (err) {
      if (err instanceof CompilerIsolationUnavailableError) {
        pushLog(`[isolation] ${err.message}`, 'stderr');
        return {
          ok: false,
          status: 'failed',
          lifecycleState: 'FAILED',
          toolchainVersion,
          durationMs: Date.now() - startedAt,
          diagnostics: [
            {
              id: 'diag-isolation-unavailable',
              severity: 'error',
              file: primaryFile,
              line: 1,
              column: 1,
              message: err.message,
              code: 'COMPILER_ISOLATION_UNAVAILABLE',
            },
          ],
          artifacts: [],
          resolvedLibraries: libResolution.resolved,
          logs,
          failureReason: err.message,
          failureCode: 'COMPILER_ISOLATION_UNAVAILABLE',
          isolationProvider: err.capabilities.providerId,
        };
      }
      throw err;
    }

    try {
      const combinedOutput = [workerResult.stdout, workerResult.stderr].filter(Boolean).join('\n');
      const diagnostics = parseCompilerDiagnostics(combinedOutput, primaryFile);
      for (const diag of diagnostics) {
        request.onDiagnostic?.(diag);
      }

      const boardMeta = getSupportedBoardToolchain(request.board);
      const memoryUsage = parseMemoryUsageReport(
        combinedOutput,
        boardMeta?.flashMaxBytes ?? this.config.defaultFlashMax,
        boardMeta?.ramMaxBytes ?? this.config.defaultRamMax
      );

      if (workerResult.cancelled) {
        return {
          ok: false,
          status: 'cancelled',
          lifecycleState: 'CANCELLED',
          toolchainVersion,
          durationMs: Date.now() - startedAt,
          diagnostics,
          artifacts: [],
          memoryUsage,
          resolvedLibraries: libResolution.resolved,
          logs,
          failureReason: workerResult.failureReason || 'Build was cancelled by user.',
          failureCode: 'BUILD_CANCELLED',
          isolationProvider: workerResult.isolationProvider,
        };
      }

      if (workerResult.resourceLimitExceeded || workerResult.failureCode === 'RESOURCE_LIMIT_EXCEEDED') {
        return {
          ok: false,
          status: 'failed',
          lifecycleState: 'RESOURCE_LIMIT_EXCEEDED',
          toolchainVersion,
          durationMs: Date.now() - startedAt,
          diagnostics,
          artifacts: [],
          memoryUsage,
          resolvedLibraries: libResolution.resolved,
          logs,
          failureReason:
            workerResult.failureReason ||
            'Compiler worker exceeded enforced CPU, memory, or output limits.',
          failureCode: 'RESOURCE_LIMIT_EXCEEDED',
          isolationProvider: workerResult.isolationProvider,
        };
      }

      if (workerResult.timedOut) {
        return {
          ok: false,
          status: 'timed_out',
          lifecycleState: 'TIMED_OUT',
          toolchainVersion,
          durationMs: Date.now() - startedAt,
          diagnostics,
          artifacts: [],
          memoryUsage,
          resolvedLibraries: libResolution.resolved,
          logs,
          failureReason:
            workerResult.failureReason ||
            `Compilation exceeded the ${Math.round(request.timeoutMs / 1000)}s limit.`,
          failureCode: 'BUILD_TIMEOUT',
          isolationProvider: workerResult.isolationProvider,
        };
      }

      if (!workerResult.ok || !workerResult.outputDir) {
        const failureReason =
          workerResult.failureReason ||
          diagnostics.find((d) => d.severity === 'error')?.message ||
          'Compilation failed.';
        const finalDiagnostics =
          diagnostics.length > 0
            ? diagnostics
            : [
                {
                  id: 'diag-compile-failed',
                  severity: 'error' as const,
                  file: primaryFile,
                  line: 1,
                  column: 1,
                  message: failureReason,
                  code: workerResult.failureCode || 'COMPILE_FAILED',
                },
              ];

        return {
          ok: false,
          status: 'failed',
          lifecycleState: 'FAILED',
          toolchainVersion,
          durationMs: Date.now() - startedAt,
          diagnostics: finalDiagnostics,
          artifacts: [],
          memoryUsage,
          resolvedLibraries: libResolution.resolved,
          logs,
          failureReason,
          failureCode: workerResult.failureCode || 'COMPILE_FAILED',
          isolationProvider: workerResult.isolationProvider,
        };
      }

      // 5. PACKAGING — validate binary artifacts (HEX/ELF/BIN/MAP) & generate JSON build report
      request.onStageChange?.('PACKAGING');
      pushLog('[packaging] Validating compiled firmware binaries and SHA-256 checksums...');

      const { artifacts, validationErrors } = await storeBuildArtifacts({
        buildId: request.buildId,
        sourceOutputDir: workerResult.outputDir,
        candidateFiles: workerResult.artifactFiles,
        primaryExtension: this.config.primaryExtension,
        allowedExtensions: this.config.allowedExtensions,
        storageAdapter: request.storageAdapter,
      });

      const primaryArtifact = artifacts.find(
        (a) => a.extension === this.config.primaryExtension && a.validated
      );

      if (!primaryArtifact) {
        const reason =
          validationErrors[0] ||
          `Compiler exited 0 but failed to emit a validated ${this.config.primaryExtension} firmware artifact.`;
        pushLog(`[packaging] ${reason}`, 'stderr');
        return {
          ok: false,
          status: 'failed',
          lifecycleState: 'FAILED',
          toolchainVersion,
          durationMs: Date.now() - startedAt,
          diagnostics: [
            ...diagnostics,
            {
              id: 'diag-artifact-invalid',
              severity: 'error',
              file: primaryFile,
              line: 1,
              column: 1,
              message: reason,
              code: 'ARTIFACT_VALIDATION_FAILED',
            },
          ],
          artifacts: [],
          memoryUsage,
          resolvedLibraries: libResolution.resolved,
          logs,
          failureReason: reason,
          failureCode: 'ARTIFACT_VALIDATION_FAILED',
          isolationProvider: workerResult.isolationProvider,
        };
      }

      // Store structured JSON build report alongside verified firmware binaries
      const durationMs = Date.now() - startedAt;
      const reportArtifact = await storeBuildReportArtifact(
        request.buildId,
        {
          schemaVersion: '1.0',
          buildId: request.buildId,
          projectId: request.projectId,
          board: request.board,
          fqbn: request.fqbn,
          processorId: request.processorId,
          mcu: request.mcu ?? boardMeta?.mcu ?? null,
          clockFrequency: request.clockFrequency ?? boardMeta?.defaultClockFrequency ?? null,
          flashSize: request.flashSize ?? boardMeta?.defaultFlashSize ?? null,
          architecture: this.architecture,
          toolchainVersion,
          isolationProvider: workerResult.isolationProvider,
          optimization: request.optimization,
          buildFlags: request.buildFlags ?? [],
          durationMs,
          memoryUsage: memoryUsage ?? null,
          resolvedLibraries: libResolution.resolved as ResolvedLibraryRecord[],
          errorCount: diagnostics.filter((d) => d.severity === 'error').length,
          warningCount: diagnostics.filter((d) => d.severity === 'warning').length,
          artifacts: artifacts.map((a) => ({
            fileName: a.fileName,
            extension: a.extension,
            sizeBytes: a.sizeBytes,
            sha256: a.sha256,
            isPrimary: a.isPrimary,
          })),
          generatedAt: new Date().toISOString(),
        },
        request.storageAdapter
      );

      const allArtifacts = [...artifacts, reportArtifact];
      pushLog(
        `[packaging] Verified ${artifacts.length} firmware binary artifact(s) + build-report.json (${primaryArtifact.fileName}, ${primaryArtifact.sizeBytes} B, sha256:${primaryArtifact.sha256.slice(0, 12)})`
      );

      return {
        ok: true,
        status: 'succeeded',
        lifecycleState: 'COMPLETED',
        toolchainVersion,
        durationMs,
        diagnostics,
        artifacts: allArtifacts,
        memoryUsage,
        resolvedLibraries: libResolution.resolved,
        logs,
        isolationProvider: workerResult.isolationProvider,
      };
    } finally {
      if (workerResult.cleanup) {
        await workerResult.cleanup().catch(() => {});
      }
    }
  }
}
