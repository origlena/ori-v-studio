import crypto from 'node:crypto';
import {
  SUPPORTED_BOARD_TOOLCHAINS,
  type BoardToolchainAvailability,
  type BuildJobRecord,
  type BuildLifecycleState,
  type CompilerEnvironmentStatus,
  type CreateBuildRequestInput,
} from '@/features/compiler/types/compiler.types';
import { pruneExpiredArtifacts } from '@/server/compiler/artifacts/artifact-manager';
import {
  ALL_SUPPORTED_COMPILER_BOARDS,
  validateBoardBuildConfiguration,
} from '@/server/compiler/boards/board-profiles';
import type { CompilerAdapter } from '@/server/compiler/core/compiler.interface';
import { getBuildEventBus } from '@/server/compiler/core/event-bus';
import {
  isTerminalLifecycleState,
  transitionBuildJobState,
} from '@/server/compiler/core/lifecycle';
import {
  resolveDefaultCompilerIsolationProvider,
  type CompilerIsolationProvider,
} from '@/server/compiler/execution/isolation-provider';
import {
  loadHistoryCacheFromDisk,
  persistBuildJobToFirestore,
  readFirestoreBuildHistory,
  saveHistoryCacheToDisk,
} from '@/server/compiler/history/build-store';
import { ArduinoAvrCompilerAdapter } from '@/server/compiler/targets/arduino-avr.adapter';
import { Esp32CompilerAdapter } from '@/server/compiler/targets/esp32.adapter';
import {
  evaluateEsp32ProvisioningPolicy,
  listInstalledLibraries,
  probeArduinoCliVersion,
} from '@/server/compiler/targets/toolchain-config';
import {
  computeArchitectureResourceBudgets,
  resolveBuildQueueBackendAdapter,
  type QueueMetricsSnapshot,
} from '@/server/compiler/queue/queue-adapter';

const INITIAL_BUDGETS = computeArchitectureResourceBudgets();
export const MAX_CONCURRENT_BUILDS = Math.max(
  2,
  INITIAL_BUDGETS.avr.maxConcurrentWorkers
);
export const MAX_QUEUED_BUILDS = 10;
export const MAX_USER_CONCURRENT_BUILDS = 1;
export const MAX_USER_QUEUED_BUILDS = 3;
export const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
export const RATE_LIMIT_MAX_BUILDS = 12;
export const AVR_TIMEOUT_MS = INITIAL_BUDGETS.avr.timeoutMs;
export const ESP32_TIMEOUT_MS = INITIAL_BUDGETS.esp32.timeoutMs;
export const STALE_JOB_TIMEOUT_MS = 120_000;
export const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
export const MAX_WORKER_RETRY_ATTEMPTS = 1;
const MAX_STORED_JOBS = 120;

interface QueuedTask {
  buildId: string;
  userId: string;
  input: CreateBuildRequestInput;
  fqbn: string;
  processorId: string;
  mcu: string;
  clockFrequency: string;
  flashSize: string;
  flashMode?: string;
  adapter: CompilerAdapter;
  controller: AbortController;
  provider: CompilerIsolationProvider;
}

interface IdempotencyEntry {
  buildId: string;
  createdAt: number;
}

interface BuildQueueState {
  jobs: Map<string, BuildJobRecord>;
  pendingQueue: QueuedTask[];
  activeControllers: Map<string, AbortController>;
  activeUserCounts: Map<string, number>;
  activeArchitectureCounts: Map<string, number>;
  rateLimits: Map<string, number[]>;
  idempotencyIndex: Map<string, IdempotencyEntry>;
  historyHydrated: boolean;
  lastPruneAt: number;
  isolationProviderOverride: CompilerIsolationProvider | null;
}

declare global {
  var __ORIV_BUILD_QUEUE_STATE__: BuildQueueState | undefined;
}

function getQueueState(): BuildQueueState {
  if (!globalThis.__ORIV_BUILD_QUEUE_STATE__) {
    globalThis.__ORIV_BUILD_QUEUE_STATE__ = {
      jobs: new Map(),
      pendingQueue: [],
      activeControllers: new Map(),
      activeUserCounts: new Map(),
      activeArchitectureCounts: new Map(),
      rateLimits: new Map(),
      idempotencyIndex: new Map(),
      historyHydrated: false,
      lastPruneAt: 0,
      isolationProviderOverride: null,
    };
  }
  return globalThis.__ORIV_BUILD_QUEUE_STATE__;
}

const avrAdapter = new ArduinoAvrCompilerAdapter();
const esp32Adapter = new Esp32CompilerAdapter();

export function getCompilerAdapterForArchitecture(
  architecture: 'avr' | 'esp32' | 'unsupported'
): CompilerAdapter | null {
  if (architecture === 'avr') return avrAdapter;
  if (architecture === 'esp32') return esp32Adapter;
  return null;
}

export function getActiveCompilerIsolationProvider(): CompilerIsolationProvider {
  const state = getQueueState();
  return state.isolationProviderOverride ?? resolveDefaultCompilerIsolationProvider();
}

/**
 * Allows automated tests to inject a deterministic `CompilerIsolationProvider`
 * (e.g., `MockCompilerIsolationProvider` or a custom provider) without modifying global env.
 */
export function setCompilerIsolationProviderForTesting(
  provider: CompilerIsolationProvider | null
): void {
  if (
    provider !== null &&
    process.env.NODE_ENV !== 'test' &&
    process.env.ORIV_ALLOW_TEST_PROVIDERS !== '1'
  ) {
    throw new Error('Compiler isolation provider overrides are strictly restricted to tests.');
  }
  getQueueState().isolationProviderOverride = provider;
}

export function resetBuildQueueForTesting(): void {
  if (process.env.NODE_ENV !== 'test' && process.env.ORIV_ALLOW_TEST_PROVIDERS !== '1') {
    throw new Error('resetBuildQueueForTesting is strictly restricted to tests.');
  }
  const state = getQueueState();
  for (const controller of state.activeControllers.values()) {
    controller.abort();
  }
  state.jobs.clear();
  state.pendingQueue.length = 0;
  state.activeControllers.clear();
  state.activeUserCounts.clear();
  state.activeArchitectureCounts.clear();
  state.rateLimits.clear();
  state.idempotencyIndex.clear();
  state.historyHydrated = true;
  state.isolationProviderOverride = null;
  getBuildEventBus().resetForTesting();
}

function evictOldJobs(state: BuildQueueState): void {
  if (state.jobs.size <= MAX_STORED_JOBS) return;
  const sorted = Array.from(state.jobs.values()).sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );
  for (const job of sorted) {
    if (state.jobs.size <= MAX_STORED_JOBS) break;
    if (isTerminalLifecycleState(job.lifecycleState)) {
      state.jobs.delete(job.buildId);
    }
  }
}

/**
 * Reconciles orphaned/crashed in-flight jobs loaded from disk after a server restart
 * or active jobs that exceeded STALE_JOB_TIMEOUT_MS.
 */
export function reconcileStaleBuildJobs(nowMs = Date.now()): number {
  const state = getQueueState();
  const bus = getBuildEventBus();
  let recovered = 0;

  for (const job of state.jobs.values()) {
    if (isTerminalLifecycleState(job.lifecycleState)) continue;
    const hasController = state.activeControllers.has(job.buildId);
    const inQueue = state.pendingQueue.some((t) => t.buildId === job.buildId);
    const createdMs = Date.parse(job.startedAt ?? job.createdAt);
    const isStale = Number.isFinite(createdMs) && nowMs - createdMs > STALE_JOB_TIMEOUT_MS;

    if ((!hasController && !inQueue) || isStale) {
      if (hasController) {
        state.activeControllers.get(job.buildId)?.abort();
        state.activeControllers.delete(job.buildId);
      }
      transitionBuildJobState(job, 'FAILED');
      job.completedAt = new Date(nowMs).toISOString();
      job.failureCode = 'WORKER_CRASH_RECOVERED';
      job.failureReason =
        'Previous compiler worker process did not complete cleanly (recovered after restart or stale timeout).';
      job.logs.push(`[recovery] ${job.failureReason}`);
      bus.publish(job.buildId, {
        type: 'status',
        lifecycleState: job.lifecycleState,
        status: job.status,
      });
      bus.publish(job.buildId, {
        type: 'done',
        lifecycleState: job.lifecycleState,
        status: job.status,
        build: { ...job },
      });
      recovered += 1;
    }
  }

  // Prune expired idempotency entries
  for (const [key, entry] of state.idempotencyIndex.entries()) {
    if (nowMs - entry.createdAt > IDEMPOTENCY_TTL_MS) {
      state.idempotencyIndex.delete(key);
    }
  }

  return recovered;
}

async function hydrateHistoryOnce(): Promise<void> {
  const state = getQueueState();
  if (state.historyHydrated) return;
  state.historyHydrated = true;
  const cached = await loadHistoryCacheFromDisk();
  for (const job of cached) {
    if (!state.jobs.has(job.buildId)) {
      state.jobs.set(job.buildId, job);
    }
  }
  const recovered = reconcileStaleBuildJobs();
  if (recovered > 0) {
    await saveHistoryCacheToDisk(Array.from(state.jobs.values()));
  }
}

function checkRateLimit(userId: string): { allowed: boolean; retryAfterSec?: number } {
  const state = getQueueState();
  const now = Date.now();
  const recent = (state.rateLimits.get(userId) ?? []).filter(
    (ts) => now - ts < RATE_LIMIT_WINDOW_MS
  );
  if (recent.length >= RATE_LIMIT_MAX_BUILDS) {
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (now - oldest)) / 1000));
    state.rateLimits.set(userId, recent);
    return { allowed: false, retryAfterSec };
  }
  recent.push(now);
  state.rateLimits.set(userId, recent);
  return { allowed: true };
}

function computeContentFingerprint(input: CreateBuildRequestInput): string {
  const hash = crypto.createHash('sha256');
  hash.update(input.projectId);
  hash.update('|');
  hash.update(input.board);
  hash.update('|');
  hash.update(input.processorId ?? '');
  hash.update('|');
  hash.update(input.optimization);
  hash.update('|');
  hash.update((input.buildFlags ?? []).join(','));
  for (const f of [...input.files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(`|${f.path}:${f.content}`);
  }
  return hash.digest('hex').slice(0, 24);
}

function publishStage(job: BuildJobRecord, nextStage: BuildLifecycleState): void {
  if (!transitionBuildJobState(job, nextStage)) return;
  getBuildEventBus().publish(job.buildId, {
    type: 'status',
    lifecycleState: job.lifecycleState,
    status: job.status,
  });
}

function drainQueue(): void {
  const state = getQueueState();
  const budgets = computeArchitectureResourceBudgets();

  while (state.activeControllers.size < MAX_CONCURRENT_BUILDS && state.pendingQueue.length > 0) {
    const nextIdx = state.pendingQueue.findIndex((task) => {
      const userOk =
        (state.activeUserCounts.get(task.userId) ?? 0) < MAX_USER_CONCURRENT_BUILDS;
      if (!userOk) return false;
      const arch = task.adapter.architecture;
      if (arch === 'avr' || arch === 'esp32') {
        const archActive = state.activeArchitectureCounts.get(arch) ?? 0;
        return archActive < budgets[arch].maxConcurrentWorkers;
      }
      return true;
    });
    if (nextIdx === -1) break;

    const [task] = state.pendingQueue.splice(nextIdx, 1);
    const job = state.jobs.get(task.buildId);
    if (!job || job.lifecycleState === 'CANCELLED') continue;

    state.activeControllers.set(task.buildId, task.controller);
    state.activeUserCounts.set(task.userId, (state.activeUserCounts.get(task.userId) ?? 0) + 1);
    const arch = task.adapter.architecture;
    state.activeArchitectureCounts.set(arch, (state.activeArchitectureCounts.get(arch) ?? 0) + 1);
    void executeQueuedTask(task, job);
  }
}

async function executeQueuedTask(task: QueuedTask, job: BuildJobRecord): Promise<void> {
  const state = getQueueState();
  const bus = getBuildEventBus();

  job.startedAt = new Date().toISOString();
  publishStage(job, 'PREPARING');

  const timeoutMs =
    task.adapter.architecture === 'esp32' ? ESP32_TIMEOUT_MS : AVR_TIMEOUT_MS;

  try {
    const result = await task.adapter.compile({
      buildId: task.buildId,
      projectId: task.input.projectId,
      userId: task.userId,
      board: task.input.board,
      fqbn: task.fqbn,
      processorId: task.processorId,
      mcu: task.mcu,
      clockFrequency: task.clockFrequency,
      flashSize: task.flashSize,
      flashMode: task.flashMode,
      mainFile: task.input.mainFile,
      files: task.input.files,
      libraries: task.input.libraries ?? [],
      optimization: task.input.optimization,
      buildFlags: task.input.buildFlags,
      verbose: task.input.verbose,
      timeoutMs,
      signal: task.controller.signal,
      isolationProvider: task.provider,
      onStageChange: (stage) => {
        if (!isTerminalLifecycleState(job.lifecycleState)) {
          publishStage(job, stage);
        }
      },
      onLog: (line, stream = 'stdout') => {
        if (job.logs.length < 1000) {
          job.logs.push(line);
        }
        bus.publish(job.buildId, {
          type: 'log',
          line,
          stream,
        });
      },
      onDiagnostic: (diagnostic) => {
        bus.publish(job.buildId, {
          type: 'diagnostic',
          diagnostic,
        });
      },
    });

    if (job.lifecycleState !== 'CANCELLED') {
      transitionBuildJobState(job, result.lifecycleState);
      job.toolchainVersion = result.toolchainVersion;
      job.durationMs = result.durationMs;
      job.diagnostics = result.diagnostics;
      job.errorCount = result.diagnostics.filter((d) => d.severity === 'error').length;
      job.warningCount = result.diagnostics.filter((d) => d.severity === 'warning').length;
      job.artifacts = result.artifacts;
      job.memoryUsage = result.memoryUsage;
      job.resolvedLibraries = result.resolvedLibraries;
      job.logs = result.logs;
      job.failureReason = result.failureReason;
      job.failureCode = result.failureCode;
      job.isolationProvider = result.isolationProvider;
      job.reportAvailable = result.artifacts.some((a) => a.fileName === 'build-report.json');
      job.completedAt = new Date().toISOString();

      if (result.artifacts.length > 0) {
        bus.publish(job.buildId, {
          type: 'artifact',
          artifacts: result.artifacts,
        });
      }

      bus.publish(job.buildId, {
        type: 'status',
        lifecycleState: job.lifecycleState,
        status: job.status,
      });
      bus.publish(job.buildId, {
        type: 'done',
        lifecycleState: job.lifecycleState,
        status: job.status,
        build: { ...job },
      });
    }
  } catch (err) {
    if (job.lifecycleState !== 'CANCELLED') {
      transitionBuildJobState(job, 'FAILED');
      job.failureCode = 'INTERNAL_COMPILER_ERROR';
      job.failureReason =
        err instanceof Error ? err.message : 'Unexpected firmware compiler server error.';
      job.completedAt = new Date().toISOString();
      job.logs.push(`[compiler] ${job.failureReason}`);

      bus.publish(job.buildId, {
        type: 'status',
        lifecycleState: job.lifecycleState,
        status: job.status,
      });
      bus.publish(job.buildId, {
        type: 'done',
        lifecycleState: job.lifecycleState,
        status: job.status,
        build: { ...job },
      });
    }
  } finally {
    state.activeControllers.delete(task.buildId);
    const prevUserActive = state.activeUserCounts.get(task.userId) ?? 1;
    if (prevUserActive <= 1) {
      state.activeUserCounts.delete(task.userId);
    } else {
      state.activeUserCounts.set(task.userId, prevUserActive - 1);
    }
    const arch = task.adapter.architecture;
    const prevArchActive = state.activeArchitectureCounts.get(arch) ?? 1;
    if (prevArchActive <= 1) {
      state.activeArchitectureCounts.delete(arch);
    } else {
      state.activeArchitectureCounts.set(arch, prevArchActive - 1);
    }

    evictOldJobs(state);
    await saveHistoryCacheToDisk(Array.from(state.jobs.values()));
    await persistBuildJobToFirestore(job);

    if (Date.now() - state.lastPruneAt > 15 * 60 * 1000) {
      state.lastPruneAt = Date.now();
      void pruneExpiredArtifacts();
    }

    drainQueue();
  }
}

export async function getCompilerEnvironmentStatus(
  userId?: string
): Promise<CompilerEnvironmentStatus> {
  await hydrateHistoryOnce();
  const state = getQueueState();
  const provider = getActiveCompilerIsolationProvider();

  const [cliVersion, avrProbe, esp32Probe, installedLibraries, isolation, esp32Provisioning] =
    await Promise.all([
      probeArduinoCliVersion(),
      avrAdapter.probe(),
      esp32Adapter.probe(),
      listInstalledLibraries(),
      provider.probeCapabilities(),
      evaluateEsp32ProvisioningPolicy(),
    ]);

  const boards: BoardToolchainAvailability[] = ALL_SUPPORTED_COMPILER_BOARDS.map((boardKey) => {
    const spec = SUPPORTED_BOARD_TOOLCHAINS[boardKey];
    const probe = spec.architecture === 'esp32' ? esp32Probe : avrProbe;
    const installed = isolation.mode === 'container' ? isolation.available : probe.installed;
    const statusMessage = !isolation.available
      ? isolation.reason
      : probe.statusMessage;

    return {
      board: spec.board,
      displayName: spec.displayName,
      architecture: spec.architecture,
      platformId: spec.platformId,
      pinnedCoreVersion: spec.pinnedCoreVersion,
      mcu: spec.mcu,
      installed,
      installedVersion: probe.installedVersion,
      compilerVersion: probe.compilerVersion,
      isolationReady: isolation.available && isolation.verifiedIsolation,
      statusMessage,
      processors: spec.processors,
      clockOptions: spec.clockOptions,
      flashSizeOptions: spec.flashSizeOptions,
      flashModeOptions: spec.flashModeOptions,
    };
  });

  // Scope exposed active/queued metrics to caller when userId is provided (zero cross-user leakage)
  const activeJobs = userId
    ? state.activeUserCounts.get(userId) ?? 0
    : state.activeControllers.size;
  const queuedJobs = userId
    ? state.pendingQueue.filter((t) => t.userId === userId).length
    : state.pendingQueue.length;

  const workerIsolationMode: CompilerEnvironmentStatus['workerIsolationMode'] =
    isolation.mode === 'container'
      ? 'container-worker'
      : isolation.mode === 'local-isolated'
      ? 'local-isolated-worker'
      : isolation.mode === 'mock'
      ? 'mock-test'
      : 'disabled';

  return {
    arduinoCliInstalled: Boolean(cliVersion),
    arduinoCliVersion: cliVersion,
    workerIsolationMode,
    isolation,
    esp32Provisioning,
    installedLibraries,
    boards,
    activeJobs,
    queuedJobs,
  };
}

export async function enqueueBuildJob(
  input: CreateBuildRequestInput,
  userId: string
): Promise<
  | { ok: true; job: BuildJobRecord; deduplicated?: boolean }
  | { ok: false; status: number; error: string; code: string }
> {
  await hydrateHistoryOnce();
  reconcileStaleBuildJobs();
  const state = getQueueState();

  const boardValidation = validateBoardBuildConfiguration({
    board: input.board,
    processorId: input.processorId,
    clockFrequency: input.clockFrequency,
    flashSize: input.flashSize,
    flashMode: input.flashMode,
    buildFlags: input.buildFlags,
  });

  if (!boardValidation.ok) {
    return {
      ok: false,
      status: boardValidation.status,
      code: boardValidation.code,
      error: boardValidation.error,
    };
  }

  const { config } = boardValidation;
  const adapter = getCompilerAdapterForArchitecture(config.toolchain.architecture);
  if (!adapter) {
    return {
      ok: false,
      status: 400,
      code: 'UNSUPPORTED_ARCHITECTURE',
      error: `No compiler adapter registered for architecture "${config.toolchain.architecture}".`,
    };
  }

  // Idempotency key deduplication
  if (input.idempotencyKey) {
    const scopedKey = `${userId}:${input.projectId}:${input.idempotencyKey}`;
    const existingEntry = state.idempotencyIndex.get(scopedKey);
    if (existingEntry && Date.now() - existingEntry.createdAt < IDEMPOTENCY_TTL_MS) {
      const existingJob = state.jobs.get(existingEntry.buildId);
      if (existingJob) {
        return { ok: true, job: existingJob, deduplicated: true };
      }
    }
  }

  // Duplicate active build suppression for identical payload fingerprint
  const fingerprint = computeContentFingerprint(input);
  const activeDuplicateKey = `active:${userId}:${fingerprint}`;
  const activeDup = state.idempotencyIndex.get(activeDuplicateKey);
  if (activeDup) {
    const existingActiveJob = state.jobs.get(activeDup.buildId);
    if (existingActiveJob && !isTerminalLifecycleState(existingActiveJob.lifecycleState)) {
      return { ok: true, job: existingActiveJob, deduplicated: true };
    }
  }

  // 0. Queue backend readiness check (fail closed if Redis mode requested without REDIS_URL)
  const queueBackend = resolveBuildQueueBackendAdapter();
  const queueHealth = await queueBackend.probeHealth();
  if (!queueHealth.ok) {
    return {
      ok: false,
      status: 503,
      code: 'QUEUE_BACKEND_UNCONFIGURED',
      error: queueHealth.reason,
    };
  }

  // 1. Fail-closed isolation check BEFORE queuing
  const provider = getActiveCompilerIsolationProvider();
  const isolationCaps = await provider.probeCapabilities();
  if (!isolationCaps.available || !isolationCaps.verifiedIsolation) {
    return {
      ok: false,
      status: 503,
      code: 'COMPILER_ISOLATION_UNAVAILABLE',
      error: isolationCaps.reason,
    };
  }

  // 2. Verify local toolchain availability honestly when running local-isolated mode
  if (isolationCaps.mode === 'local-isolated') {
    const probe = await adapter.probe();
    if (!probe.installed) {
      return {
        ok: false,
        status: 503,
        code: 'TOOLCHAIN_UNAVAILABLE',
        error: probe.statusMessage,
      };
    }
  }

  // 3. Per-user and global queue / rate limit enforcement
  const rateCheck = checkRateLimit(userId);
  if (!rateCheck.allowed) {
    return {
      ok: false,
      status: 429,
      code: 'RATE_LIMITED',
      error: `Build rate limit exceeded (max ${RATE_LIMIT_MAX_BUILDS} builds per 5 minutes). Try again in ${rateCheck.retryAfterSec}s.`,
    };
  }

  if (state.pendingQueue.length >= MAX_QUEUED_BUILDS) {
    return {
      ok: false,
      status: 429,
      code: 'QUEUE_FULL',
      error: 'Firmware build queue is currently full. Please retry in a few seconds.',
    };
  }

  const userQueued = state.pendingQueue.filter((t) => t.userId === userId).length;
  if (userQueued >= MAX_USER_QUEUED_BUILDS) {
    return {
      ok: false,
      status: 429,
      code: 'USER_QUEUE_LIMIT_REACHED',
      error: `You already have ${userQueued} queued builds. Wait for a build to finish or cancel one before submitting another.`,
    };
  }

  const buildId = `bld_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date().toISOString();

  const job: BuildJobRecord = {
    buildId,
    projectId: input.projectId,
    userId,
    board: config.board,
    fqbn: config.fqbn,
    processorId: config.processorId,
    mcu: config.mcu,
    clockFrequency: config.clockFrequency,
    flashSize: config.flashSize,
    flashMode: config.flashMode,
    architecture: config.toolchain.architecture,
    toolchainVersion: `${config.toolchain.platformId}@${config.toolchain.pinnedCoreVersion}`,
    status: 'queued',
    lifecycleState: 'QUEUED',
    durationMs: 0,
    errorCount: 0,
    warningCount: 0,
    diagnostics: [],
    artifacts: [],
    libraries: input.libraries ?? [],
    logs: [
      `[queue] Enqueued build ${buildId} for ${config.toolchain.displayName} (${config.fqbn}, MCU: ${config.mcu}, isolation: ${isolationCaps.providerId})`,
    ],
    idempotencyKey: input.idempotencyKey,
    isolationProvider: isolationCaps.providerId,
    reportAvailable: false,
    createdAt: nowIso,
  };

  state.jobs.set(buildId, job);
  state.idempotencyIndex.set(activeDuplicateKey, { buildId, createdAt: Date.now() });
  if (input.idempotencyKey) {
    state.idempotencyIndex.set(`${userId}:${input.projectId}:${input.idempotencyKey}`, {
      buildId,
      createdAt: Date.now(),
    });
  }

  const bus = getBuildEventBus();
  bus.publish(buildId, {
    type: 'status',
    lifecycleState: 'QUEUED',
    status: 'queued',
  });
  bus.publish(buildId, {
    type: 'log',
    stream: 'system',
    line: job.logs[0],
  });

  state.pendingQueue.push({
    buildId,
    userId,
    input,
    fqbn: config.fqbn,
    processorId: config.processorId,
    mcu: config.mcu,
    clockFrequency: config.clockFrequency,
    flashSize: config.flashSize,
    flashMode: config.flashMode,
    adapter,
    controller: new AbortController(),
    provider,
  });

  drainQueue();

  return { ok: true, job };
}

export async function getBuildJobById(buildId: string): Promise<BuildJobRecord | null> {
  await hydrateHistoryOnce();
  reconcileStaleBuildJobs();
  return getQueueState().jobs.get(buildId) ?? null;
}

export async function cancelBuildJob(
  buildId: string,
  userId: string
): Promise<
  | { ok: true; job: BuildJobRecord }
  | { ok: false; status: number; error: string }
> {
  await hydrateHistoryOnce();
  const state = getQueueState();
  const job = state.jobs.get(buildId);
  if (!job) {
    return { ok: false, status: 404, error: 'Build job not found.' };
  }
  if (job.userId !== userId) {
    return { ok: false, status: 403, error: 'Forbidden: you do not own this build job.' };
  }
  if (isTerminalLifecycleState(job.lifecycleState)) {
    return { ok: true, job };
  }

  const queueIdx = state.pendingQueue.findIndex((t) => t.buildId === buildId);
  if (queueIdx !== -1) {
    state.pendingQueue.splice(queueIdx, 1);
  }

  transitionBuildJobState(job, 'CANCELLED');
  job.failureCode = 'BUILD_CANCELLED';
  job.failureReason = 'Build was cancelled by user.';
  job.completedAt = new Date().toISOString();
  job.logs.push('[queue] Build cancelled by user.');

  const controller = state.activeControllers.get(buildId);
  if (controller) {
    controller.abort();
  }

  const bus = getBuildEventBus();
  bus.publish(buildId, {
    type: 'log',
    stream: 'system',
    line: '[queue] Build cancelled by user.',
  });
  bus.publish(buildId, {
    type: 'status',
    lifecycleState: 'CANCELLED',
    status: 'cancelled',
  });
  bus.publish(buildId, {
    type: 'done',
    lifecycleState: 'CANCELLED',
    status: 'cancelled',
    build: { ...job },
  });

  await saveHistoryCacheToDisk(Array.from(state.jobs.values()));
  await persistBuildJobToFirestore(job);

  return { ok: true, job };
}

export async function listUserBuildHistory(
  userId: string,
  projectId?: string,
  limit = 25
): Promise<BuildJobRecord[]> {
  await hydrateHistoryOnce();
  reconcileStaleBuildJobs();
  const safeLimit = Math.max(1, Math.min(50, limit));
  const merged = new Map<string, BuildJobRecord>();

  for (const job of getQueueState().jobs.values()) {
    if (job.userId !== userId) continue;
    if (projectId && job.projectId !== projectId) continue;
    merged.set(job.buildId, job);
  }

  const firestoreBuilds = await readFirestoreBuildHistory(userId, projectId, safeLimit);
  for (const job of firestoreBuilds) {
    if (!merged.has(job.buildId)) {
      merged.set(job.buildId, job);
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, safeLimit);
}

export async function getBuildQueueMetrics(): Promise<QueueMetricsSnapshot> {
  const state = getQueueState();
  const backend = resolveBuildQueueBackendAdapter();
  const health = await backend.probeHealth();
  return {
    backend: backend.backendId,
    distributed: backend.distributed,
    persistent: backend.persistent,
    activeTotal: state.activeControllers.size,
    queuedTotal: state.pendingQueue.length,
    activeByArchitecture: Object.fromEntries(state.activeArchitectureCounts.entries()),
    maxConcurrentGlobal: MAX_CONCURRENT_BUILDS,
    maxQueuedGlobal: MAX_QUEUED_BUILDS,
    maxUserConcurrent: MAX_USER_CONCURRENT_BUILDS,
    maxUserQueued: MAX_USER_QUEUED_BUILDS,
    retryMaxAttempts: MAX_WORKER_RETRY_ATTEMPTS,
    backpressureActive: state.pendingQueue.length >= MAX_QUEUED_BUILDS,
    redisConfigured: backend.backendId === 'redis-bullmq' && health.ok,
    note: health.reason,
  };
}
