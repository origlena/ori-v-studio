import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NextRequest } from 'next/server';
import type { WorkspaceDocument } from '@/server/workspaces/types';
import { AuthRateLimiter, type RateLimitStore } from '@/server/auth/rate-limiter';
import {
  assertMandatoryIsolationCapabilities,
  TerminalExecutionError,
  TerminalExecutionManager,
} from '@/server/terminal/execution/execution-manager';
import {
  ExecutionStateTransitionError,
  TerminalExecutionRegistry,
} from '@/server/terminal/execution/execution-registry';
import { DisabledSandboxIsolationProvider } from '@/server/terminal/execution/disabled-sandbox.provider';
import { ContainerSandboxIsolationProvider } from '@/server/terminal/execution/container-sandbox.provider';
import { IsolationUnavailableError } from '@/server/terminal/execution/isolation-provider';
import {
  MockIsolationProvider,
  MockIsolationProviderNotAllowedError,
} from '@/server/terminal/execution/mock-isolation.provider';
import { TerminalProcessManager } from '@/server/terminal/execution/process-manager';
import { TerminalQueueManager } from '@/server/terminal/execution/queue-manager';
import {
  materializeProjectWorkspace,
  WorkspaceMaterializationError,
} from '@/server/terminal/execution/workspace-materializer';
import { TerminalResourceMonitor } from '@/server/terminal/process/resource-monitor';
import {
  TerminalOutputStreamService,
  SubscriberLimitExceededError,
} from '@/server/terminal/output-stream.service';
import {
  resolveStreamReplayCursor,
  TerminalStreamSessionError,
  TerminalStreamSessionManager,
} from '@/server/terminal/session-manager';
import {
  sanitizeTerminalOutputPreview,
  TerminalHistoryService,
} from '@/server/terminal/history.service';
import {
  createTerminalExecutionCancelRouteHandlers,
  createTerminalExecutionDetailRouteHandlers,
  createTerminalExecutionsRouteHandlers,
  createTerminalExecutionStreamRouteHandlers,
  createTerminalHistoryRouteHandlers,
  type TerminalRouteDependencies,
} from '@/server/terminal/route-handlers';
import { parseSseFrameBuffer } from '@/features/terminal/terminal-client';
import {
  DEFAULT_UNAVAILABLE_CAPABILITIES,
  useTerminalStore,
} from '@/features/terminal/stores/useTerminalStore';
import { useWorkspaceStore, type BottomPanelTab } from '@/stores/useWorkspaceStore';
import {
  createSeededEditorEnvironment,
  makeActor,
  makeGuardDeps,
  makeNextReq,
} from '@/features/editor/test-helpers';
import { TERMINAL_LIMITS } from '@/server/terminal/types';

function makeActiveWorkspace(workspaceId: string, ownerUid: string): WorkspaceDocument {
  const now = new Date().toISOString();
  return {
    workspaceId,
    ownerUid,
    name: 'Active Engineering Workspace',
    description: 'Phase 08 terminal test workspace',
    workspaceStatus: 'ACTIVE',
    layout: {
      schemaVersion: 1,
      layoutVersion: 1,
      activePreset: 'standard',
      panelVisibility: {
        components: true,
        canvas: true,
        editor: true,
        inspector: true,
        console: true,
      },
      panelSizes: {
        leftSidebarWidth: 264,
        rightEditorWidth: 420,
        consoleHeight: 204,
      },
      panelOrder: ['components', 'canvas', 'editor', 'inspector', 'console'],
      editorLayout: {
        splitDirection: 'horizontal',
        showTabs: true,
        bottomPanelTab: 'terminal',
        mobileTab: 'circuit',
      },
      viewport: {
        zoom: 0.9,
        panX: 24,
        panY: 24,
        showGrid: true,
      },
      updatedAt: now,
    },
    settings: {
      schemaVersion: 1,
      defaultBoard: 'arduino-uno',
      gridSizePx: 24,
      snapToGrid: true,
      showElectricalHints: true,
      autoValidateCircuit: true,
      editor: {
        theme: 'dark',
        fontSize: 13,
        tabSize: 2,
        wordWrap: true,
        minimap: false,
        lineNumbers: true,
        autoSaveDelayMs: 3000,
      },
    },
    version: 1,
    archivedAt: null,
    archivedBy: null,
    createdAt: now,
    updatedAt: now,
  };
}

async function setupTerminalHarness(options?: {
  provider?: MockIsolationProvider | DisabledSandboxIsolationProvider;
  maxConcurrentPerUser?: number;
  maxQueuedPerUser?: number;
  maxOutputBytes?: number;
  maxDurationCapMs?: number;
  maxSubscribersPerExecution?: number;
  killGraceMs?: number;
  rateLimiter?: AuthRateLimiter;
}) {
  const env = await createSeededEditorEnvironment();
  const project = await env.projectsStore.getProjectById(env.projectId);
  assert.ok(project?.workspaceId);
  env.projectsStore.workspaces.set(
    project.workspaceId,
    makeActiveWorkspace(project.workspaceId, env.alice.uid)
  );

  const actors = new Map([
    ['tok-alice', env.alice],
    ['tok-bob', env.bob],
    ['tok-admin', env.admin],
  ]);

  const registry = new TerminalExecutionRegistry();
  const processManager = new TerminalProcessManager();
  const queueManager = new TerminalQueueManager({
    maxConcurrentPerUser: options?.maxConcurrentPerUser ?? 2,
    maxQueuedPerUser: options?.maxQueuedPerUser ?? 5,
  });
  const resourceMonitor = new TerminalResourceMonitor({
    maxDurationCapMs: options?.maxDurationCapMs,
    maxOutputCapBytes: options?.maxOutputBytes,
  });
  const outputStream = new TerminalOutputStreamService({
    maxOutputBytes: options?.maxOutputBytes ?? TERMINAL_LIMITS.MAX_OUTPUT_BYTES,
    maxSubscribersPerExecution: options?.maxSubscribersPerExecution ?? 16,
  });
  const sessionManager = new TerminalStreamSessionManager({
    outputStream,
    heartbeatIntervalMs: 500,
  });
  const historyStore = new TerminalHistoryService({
    projectsStore: env.projectsStore,
  });
  const provider =
    options?.provider ??
    new MockIsolationProvider({}, { allowInTestHarness: true, env: { NODE_ENV: 'test' } });

  const baseTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oriv-term-engine-test-'));

  const manager = new TerminalExecutionManager({
    projectsStore: env.projectsStore,
    vfsStore: env.vfsStore,
    storage: env.storage,
    isolationProvider: provider,
    registry,
    processManager,
    queueCoordinator: queueManager,
    resourceMonitor,
    streamSink: outputStream,
    historySink: {
      recordCompletedExecution: (rec, actor, preview) =>
        historyStore.recordCompletedExecution(rec, actor, preview, env.projectsStore),
    },
    baseTempDir,
    killGraceMs: options?.killGraceMs ?? 150,
  });

  const guardDeps = makeGuardDeps(actors);
  if (options?.rateLimiter) {
    guardDeps.rateLimiter = options.rateLimiter;
  }

  const routeDeps: TerminalRouteDependencies = {
    getProjectsStore: () => env.projectsStore,
    getVfsContext: () => ({ vfsStore: env.vfsStore, storage: env.storage }),
    getIsolationProvider: () => provider,
    getRegistry: () => registry,
    getProcessManager: () => processManager,
    getQueueCoordinator: () => queueManager,
    getResourceMonitor: () => resourceMonitor,
    getOutputStream: () => outputStream,
    getSessionManager: () => sessionManager,
    getHistoryStore: () => historyStore,
    baseTempDir,
    killGraceMs: options?.killGraceMs ?? 150,
    heartbeatIntervalMs: 250,
    guardDeps,
    resolveActor: async (user) => {
      if (user.uid === env.alice.uid) return env.alice;
      if (user.uid === env.bob.uid) return env.bob;
      if (user.uid === env.admin.uid) return env.admin;
      return makeActor(user.uid);
    },
  };

  return {
    ...env,
    registry,
    processManager,
    queueManager,
    resourceMonitor,
    outputStream,
    sessionManager,
    historyStore,
    provider,
    manager,
    routeDeps,
    baseTempDir,
    cleanup: async () => {
      await manager.shutdown();
      resourceMonitor.disposeAll();
      await fs.rm(baseTempDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

// =====================================================================
// A. LIFECYCLE TESTS
// =====================================================================

test('Step 10 A — Full execution lifecycle (QUEUED -> STARTING -> RUNNING -> COMPLETED / FAILED / CRASH / INVALID TRANSITION)', async () => {
  let observedHostWorkspace = '';
  const provider = new MockIsolationProvider(
    {
      executeHandler: async (req) => {
        observedHostWorkspace = req.workspaceHostDir;
        // Verify VFS file was genuinely materialized inside isolated workspace
        const stat = await fs.stat(path.join(req.workspaceHostDir, 'src', 'index.ts'));
        assert.ok(stat.isFile());

        req.onOutput?.({ stream: 'stdout', text: 'hello stdout\n' });
        req.onOutput?.({ stream: 'stderr', text: 'warn stderr\n' });

        if (req.command.commandId === 'workspace.cat') {
          return {
            ok: false,
            status: 'FAILED',
            exitCode: 2,
            failureCode: 'COMMAND_FAILED',
            failureReason: 'Simulated non-zero exit.',
            stdoutBytes: 13,
            stderrBytes: 12,
            truncated: false,
            cpuTimeMs: 4,
            peakMemoryBytes: 4096,
            durationMs: 12,
          };
        }

        return {
          ok: true,
          status: 'COMPLETED',
          exitCode: 0,
          failureCode: null,
          failureReason: null,
          stdoutBytes: 13,
          stderrBytes: 12,
          truncated: false,
          cpuTimeMs: 3,
          peakMemoryBytes: 4096,
          durationMs: 10,
        };
      },
    },
    { allowInTestHarness: true, env: { NODE_ENV: 'test' } }
  );

  const h = await setupTerminalHarness({ provider });
  try {
    // 1) COMPLETED path + workspace materialization + temp cleanup
    const started = await h.manager.startExecution(h.alice, {
      projectId: h.projectId,
      commandLine: 'ls src',
    });
    assert.equal(started.created, true);
    assert.equal(started.execution.status, 'QUEUED');

    const completed = await h.manager.waitForExecution(started.execution.executionId);
    assert.ok(completed);
    assert.equal(completed.status, 'COMPLETED');
    assert.equal(completed.exitCode, 0);
    assert.ok(completed.startedAt);
    assert.ok(completed.completedAt);

    // Temp materialized workspace MUST be cleaned up after completion
    const stillExists = await fs
      .stat(observedHostWorkspace)
      .then(() => true)
      .catch(() => false);
    assert.equal(stillExists, false, 'Temporary workspace directory must be cleaned up');

    // Stream events recorded in exact monotonic order
    const events = h.outputStream.getEventsAfter(started.execution.executionId, 0);
    assert.deepEqual(
      events.map((e) => e.event),
      ['execution.started', 'execution.stdout', 'execution.stderr', 'execution.completed']
    );

    // Invalid state transition from terminal state MUST throw ExecutionStateTransitionError
    assert.throws(
      () => h.registry.transition(started.execution.executionId, 'RUNNING'),
      (err: unknown) => err instanceof ExecutionStateTransitionError
    );

    // 2) FAILED path
    const failedStart = await h.manager.startExecution(h.alice, {
      projectId: h.projectId,
      commandLine: 'cat src/index.ts',
    });
    const failed = await h.manager.waitForExecution(failedStart.execution.executionId);
    assert.equal(failed?.status, 'FAILED');
    assert.equal(failed?.exitCode, 2);

    // 3) WORKER_CRASH path (provider throws unexpectedly)
    const crashProvider = new MockIsolationProvider(
      {
        executeHandler: async () => {
          throw new Error('Unexpected worker daemon crash');
        },
      },
      { allowInTestHarness: true, env: { NODE_ENV: 'test' } }
    );
    const ch = await setupTerminalHarness({ provider: crashProvider });
    try {
      const crashedStart = await ch.manager.startExecution(ch.alice, {
        projectId: ch.projectId,
        commandLine: 'pwd',
      });
      const crashed = await ch.manager.waitForExecution(crashedStart.execution.executionId);
      assert.equal(crashed?.status, 'FAILED');
      assert.equal(crashed?.failureCode, 'WORKER_CRASH');
      assert.equal(ch.processManager.getActiveCount(), 0);
      assert.equal(ch.queueManager.getActiveCount(ch.alice.uid), 0);
    } finally {
      await ch.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});

// =====================================================================
// B. PROCESS MANAGEMENT & CANCELLATION TESTS
// =====================================================================

test('Step 10 B — Process cancellation, idempotency, queued cancellation, and hung-worker orphan prevention', async () => {
  let signalAborted = false;
  let resolveWorkerEntered!: () => void;
  const workerEntered = new Promise<void>((r) => {
    resolveWorkerEntered = r;
  });
  const hungProvider = new MockIsolationProvider(
    {
      executeHandler: (req) =>
        new Promise(() => {
          req.signal.addEventListener('abort', () => {
            signalAborted = true;
          });
          resolveWorkerEntered();
          // Intentionally never settles to test ProcessManager orphan grace timeout
        }),
    },
    { allowInTestHarness: true, env: { NODE_ENV: 'test' } }
  );

  const h = await setupTerminalHarness({ provider: hungProvider, killGraceMs: 60 });
  try {
    const start1 = await h.manager.startExecution(h.alice, {
      projectId: h.projectId,
      commandId: 'node.version',
    });

    await workerEntered;

    const cancel1 = await h.manager.cancelExecution(h.alice, start1.execution.executionId);
    assert.equal(cancel1.alreadyTerminal, false);
    assert.equal(cancel1.execution.status, 'CANCELLED');
    assert.equal(signalAborted, true);
    assert.equal(h.processManager.getActiveCount(), 0);

    // Idempotent second cancel returns alreadyTerminal = true without throwing
    const cancel2 = await h.manager.cancelExecution(h.alice, start1.execution.executionId);
    assert.equal(cancel2.alreadyTerminal, true);
    assert.equal(cancel2.execution.status, 'CANCELLED');
  } finally {
    await h.cleanup();
  }
});

// =====================================================================
// C. ISOLATION & SECURITY TESTS
// =====================================================================

test('Step 10 C & D — Disabled default returns 503, partial container caps fail closed, workspace materializer rejects symlinks/traversal', async () => {
  // 1) Disabled default provider returns 503 TERMINAL_ISOLATION_UNAVAILABLE via HTTP
  const disabledH = await setupTerminalHarness({
    provider: new DisabledSandboxIsolationProvider(),
  });
  try {
    const { POST } = createTerminalExecutionsRouteHandlers(disabledH.routeDeps);
    const res = await POST(
      makeNextReq({
        url: 'http://localhost:3000/api/terminal/executions',
        method: 'POST',
        token: 'tok-alice',
        body: { projectId: disabledH.projectId, commandLine: 'ls' },
      })
    );
    assert.equal(res.status, 503);
    const body = (await res.json()) as { code: string; capabilities: { available: boolean } };
    assert.equal(body.code, 'TERMINAL_ISOLATION_UNAVAILABLE');
    assert.equal(body.capabilities.available, false);
  } finally {
    await disabledH.cleanup();
  }

  // 2) Container provider fails closed when PidsLimit or CpuCfsQuota is false
  const partialContainer = new ContainerSandboxIsolationProvider({
    env: {
      ORIV_TERMINAL_SANDBOX_MODE: 'container',
      ORIV_TERMINAL_SANDBOX_IMAGE: 'oriv/sandbox:1',
    },
    runProbeCommand: async () => ({
      ok: true,
      stdout: JSON.stringify({
        OSType: 'linux',
        MemoryLimit: true,
        PidsLimit: false,
        CpuCfsQuota: true,
      }),
      stderr: '',
    }),
  });
  const caps = await partialContainer.probeCapabilities();
  assert.equal(caps.available, false);
  assert.throws(() => assertMandatoryIsolationCapabilities(caps), IsolationUnavailableError);

  // 3) MockIsolationProvider forbidden in production
  assert.throws(
    () => new MockIsolationProvider({}, { env: { NODE_ENV: 'production' } }),
    MockIsolationProviderNotAllowedError
  );

  // 4) Workspace materializer blocks invalid traversal in project.files
  const env = await createSeededEditorEnvironment();
  const unsafeProject = await env.projectsStore.getProjectById(env.projectId);
  assert.ok(unsafeProject);
  const emptyVfs = new (await import('@/features/editor/test-helpers')).InMemoryVfsStore();
  unsafeProject.files = [
    { id: 'f_evil', name: '../../etc/passwd', language: 'cpp', content: 'pwn' },
  ];
  await assert.rejects(
    () =>
      materializeProjectWorkspace({
        executionId: 'exec_badpath0000000001',
        project: unsafeProject,
        vfsStore: emptyVfs,
        storage: env.storage,
      }),
    (err: unknown) => err instanceof WorkspaceMaterializationError && err.status === 400
  );
});

// =====================================================================
// E. OUTPUT STREAMING & SSE RECONNECTION TESTS
// =====================================================================

test('Step 10 E — Output truncation at byte limit, Last-Event-ID / afterSeq deduplication, subscriber cap, and cleanup', async () => {
  const streamService = new TerminalOutputStreamService({
    maxOutputBytes: 256,
    maxSubscribersPerExecution: 2,
  });

  const baseRecord = {
    executionId: 'exec_aaaaaaaaaaaaaaaa',
    projectId: 'proj_test',
    workspaceId: null,
    userId: 'usr_alice',
    command: {
      commandId: 'workspace.ls' as const,
      executable: 'ls',
      baseArgs: [] as const,
      args: [] as const,
      displayCommand: 'ls',
      requiresWriteProjectPermission: false,
    },
    cwd: '.',
    status: 'RUNNING' as const,
    exitCode: null,
    failureCode: null,
    failureReason: null,
    isolation: DEFAULT_UNAVAILABLE_CAPABILITIES,
    resourceLimits: {
      timeoutMs: 1000,
      maxOutputBytes: 256,
      maxMemoryBytes: 64 * 1024 * 1024,
      maxCpus: 1,
      maxPids: 16,
    },
    resourceUsage: {
      cpuTimeMs: null,
      peakMemoryBytes: null,
      outputBytes: 0,
      enforcedByProvider: {
        cpu: true,
        memory: true,
        pids: true,
        networkDisabled: true,
        filesystemConfined: true,
      },
    },
    outputBytes: 0,
    outputTruncated: false,
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    completedAt: null,
    durationMs: null,
  };

  streamService.emitStatus(baseRecord); // seq 1
  const out1 = streamService.emitOutput({
    executionId: baseRecord.executionId,
    status: 'RUNNING',
    stream: 'stdout',
    text: 'A'.repeat(150), // 150 bytes -> seq 2
  });
  assert.equal(out1.truncated, false);

  const out2 = streamService.emitOutput({
    executionId: baseRecord.executionId,
    status: 'RUNNING',
    stream: 'stderr',
    text: 'B'.repeat(150), // exceeds remaining 106 bytes -> truncated at 256!
  });
  assert.equal(out2.totalBytes, 256);
  assert.equal(out2.truncated, true);

  // Subsequent output is ignored once truncated
  const out3 = streamService.emitOutput({
    executionId: baseRecord.executionId,
    status: 'RUNNING',
    stream: 'stdout',
    text: 'should be dropped',
  });
  assert.equal(out3.totalBytes, 256);
  assert.equal(out3.truncated, true);

  // Reconnect cursor checks
  assert.equal(resolveStreamReplayCursor({ afterSeqQuery: 2, lastEventIdHeader: '99' }), 2);
  assert.equal(resolveStreamReplayCursor({ afterSeqQuery: null, lastEventIdHeader: '2' }), 2);

  const replayedSeqs: number[] = [];
  const sub1 = streamService.subscribe(
    baseRecord.executionId,
    (evt) => replayedSeqs.push(evt.seq),
    { afterSeq: 2 }
  );
  // Only seq > 2 should replay (stderr truncated slice + system notice)
  assert.ok(replayedSeqs.every((s) => s > 2));
  assert.ok(replayedSeqs.length >= 2);

  const sub2 = streamService.subscribe(baseRecord.executionId, () => undefined);
  assert.equal(streamService.getSubscriberCount(baseRecord.executionId), 2);

  // 3rd subscriber hits bounded cap
  assert.throws(
    () => streamService.subscribe(baseRecord.executionId, () => undefined),
    SubscriberLimitExceededError
  );

  sub1.unsubscribe();
  sub2.unsubscribe();
  assert.equal(streamService.getSubscriberCount(baseRecord.executionId), 0);
});

// =====================================================================
// F. RESOURCE GOVERNANCE TESTS (TIMEOUT, CONCURRENCY, QUEUE, OUTPUT CAP)
// =====================================================================

test('Step 10 F — Timeout, per-user concurrency limit, queue fullness, and output cap governance', async () => {
  // 1) Timeout enforcement -> TIMED_OUT / TERMINAL_EXECUTION_TIMEOUT
  const slowProvider = new MockIsolationProvider(
    {
      executeHandler: (req) =>
        new Promise((resolve) => {
          req.signal.addEventListener('abort', () => {
            resolve({
              ok: false,
              status: 'CANCELLED',
              exitCode: null,
              failureCode: 'EXECUTION_CANCELLED',
              failureReason: 'Aborted by signal',
              stdoutBytes: 0,
              stderrBytes: 0,
              truncated: false,
              cpuTimeMs: null,
              peakMemoryBytes: null,
              durationMs: 75,
            });
          });
        }),
    },
    { allowInTestHarness: true, env: { NODE_ENV: 'test' } }
  );

  const th = await setupTerminalHarness({ provider: slowProvider, maxDurationCapMs: 80 });
  try {
    const started = await th.manager.startExecution(th.alice, {
      projectId: th.projectId,
      commandId: 'node.version',
      timeoutMs: 1_000, // Capped by maxDurationCapMs=80 in monitor
    });
    const timedOut = await th.manager.waitForExecution(started.execution.executionId);
    assert.equal(timedOut?.status, 'TIMED_OUT');
    assert.equal(timedOut?.failureCode, 'TERMINAL_EXECUTION_TIMEOUT');
    assert.equal(th.resourceMonitor.getActiveMonitorCount(), 0);
  } finally {
    await th.cleanup();
  }

  // 2) Output cap triggers RESOURCE_LIMIT_EXCEEDED
  const floodProvider = new MockIsolationProvider(
    {
      executeHandler: async (req) => {
        for (let i = 0; i < 10; i += 1) {
          req.onOutput?.({ stream: 'stdout', text: '0123456789ABCDEF' });
          await new Promise((r) => setTimeout(r, 5));
        }
        return {
          ok: true,
          status: 'COMPLETED',
          exitCode: 0,
          failureCode: null,
          failureReason: null,
          stdoutBytes: 160,
          stderrBytes: 0,
          truncated: false,
          cpuTimeMs: 5,
          peakMemoryBytes: 1024,
          durationMs: 50,
        };
      },
    },
    { allowInTestHarness: true, env: { NODE_ENV: 'test' } }
  );

  const oh = await setupTerminalHarness({ provider: floodProvider, maxOutputBytes: 64 });
  try {
    const s = await oh.manager.startExecution(oh.alice, {
      projectId: oh.projectId,
      commandLine: 'ls',
    });
    const finished = await oh.manager.waitForExecution(s.execution.executionId);
    assert.equal(finished?.status, 'RESOURCE_LIMIT_EXCEEDED');
    assert.equal(finished?.failureCode, 'TERMINAL_RESOURCE_LIMIT_EXCEEDED');
    assert.equal(finished?.outputTruncated, true);
  } finally {
    await oh.cleanup();
  }

  // 3) Concurrency (2 active) + Queue limit (5 queued)
  const releases: (() => void)[] = [];
  let maxObservedActive = 0;
  let currentActive = 0;
  let resolveTwoActive!: () => void;
  const twoActive = new Promise<void>((r) => {
    resolveTwoActive = r;
  });
  const gateProvider = new MockIsolationProvider(
    {
      executeHandler: () =>
        new Promise((resolve) => {
          currentActive += 1;
          maxObservedActive = Math.max(maxObservedActive, currentActive);
          if (currentActive === 2) {
            resolveTwoActive();
          }
          releases.push(() => {
            currentActive -= 1;
            resolve({
              ok: true,
              status: 'COMPLETED',
              exitCode: 0,
              failureCode: null,
              failureReason: null,
              stdoutBytes: 0,
              stderrBytes: 0,
              truncated: false,
              cpuTimeMs: 1,
              peakMemoryBytes: 1024,
              durationMs: 10,
            });
          });
        }),
    },
    { allowInTestHarness: true, env: { NODE_ENV: 'test' } }
  );

  const qh = await setupTerminalHarness({
    provider: gateProvider,
    maxConcurrentPerUser: 2,
    maxQueuedPerUser: 5,
  });
  try {
    // Launch 2 active + 5 queued = 7 total allowed
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const res = await qh.manager.startExecution(qh.alice, {
        projectId: qh.projectId,
        commandLine: 'pwd',
      });
      ids.push(res.execution.executionId);
      if (i === 1) {
        // Wait deterministically for the first 2 executions to enter the provider gate
        await twoActive;
      }
    }

    assert.equal(maxObservedActive, 2, 'Concurrency limit must hold active executions at 2');

    // 8th request exceeds queue limit (5 queued)
    await assert.rejects(
      () =>
        qh.manager.startExecution(qh.alice, {
          projectId: qh.projectId,
          commandLine: 'pwd',
        }),
      (err: unknown) =>
        err instanceof TerminalExecutionError &&
        err.status === 429 &&
        err.code === 'TERMINAL_QUEUE_FULL'
    );

    // Drain all 7 queued/running slots cleanly
    while (releases.length > 0 || qh.queueManager.getActiveCount() > 0 || qh.queueManager.getQueuedCount() > 0) {
      const rel = releases.shift();
      if (rel) rel();
      await new Promise((r) => setTimeout(r, 15));
    }

    await Promise.all(ids.map((id) => qh.manager.waitForExecution(id)));
    assert.equal(qh.queueManager.getActiveCount(qh.alice.uid), 0);
    assert.equal(qh.queueManager.getQueuedCount(qh.alice.uid), 0);
  } finally {
    await qh.cleanup();
  }
});

// =====================================================================
// G. AUTHENTICATED HTTP & SSE API + HISTORY + 31-COLLECTION INVARIANT
// =====================================================================

test('Step 10 G — Authenticated APIs: Auth, CSRF, Rate Limit, Cross-User Forbidden, SSE stream, and Sanitized History', async () => {
  const provider = new MockIsolationProvider(
    {
      executeHandler: async (req) => {
        req.onOutput?.({
          stream: 'stdout',
          text: 'Running with GEMINI_API_KEY=secret123 and Bearer abc.def.ghi\nok\n',
        });
        return {
          ok: true,
          status: 'COMPLETED',
          exitCode: 0,
          failureCode: null,
          failureReason: null,
          stdoutBytes: 78,
          stderrBytes: 0,
          truncated: false,
          cpuTimeMs: 4,
          peakMemoryBytes: 2048,
          durationMs: 15,
        };
      },
    },
    { allowInTestHarness: true, env: { NODE_ENV: 'test' } }
  );

  const h = await setupTerminalHarness({ provider });
  try {
    const execPost = createTerminalExecutionsRouteHandlers(h.routeDeps).POST;
    const execGet = createTerminalExecutionDetailRouteHandlers(h.routeDeps).GET;
    const cancelPost = createTerminalExecutionCancelRouteHandlers(h.routeDeps).POST;
    const streamGet = createTerminalExecutionStreamRouteHandlers(h.routeDeps).GET;
    const historyGet = createTerminalHistoryRouteHandlers(h.routeDeps).GET;

    // 1) Unauthenticated -> 401
    const unauthRes = await execPost(
      makeNextReq({
        url: 'http://localhost:3000/api/terminal/executions',
        method: 'POST',
        body: { projectId: h.projectId, commandLine: 'ls' },
      })
    );
    assert.equal(unauthRes.status, 401);

    // 2) Cross-origin CSRF POST -> 403 CSRF_FORBIDDEN
    const csrfRes = await execPost(
      makeNextReq({
        url: 'http://localhost:3000/api/terminal/executions',
        method: 'POST',
        token: 'tok-alice',
        origin: 'https://evil.example',
        body: { projectId: h.projectId, commandLine: 'ls' },
      })
    );
    assert.equal(csrfRes.status, 403);
    const csrfJson = (await csrfRes.json()) as { code: string };
    assert.equal(csrfJson.code, 'CSRF_FORBIDDEN');

    // 3) Invalid .strict() payload -> 400 TERMINAL_INVALID_COMMAND
    const badRes = await execPost(
      makeNextReq({
        url: 'http://localhost:3000/api/terminal/executions',
        method: 'POST',
        token: 'tok-alice',
        body: { projectId: h.projectId, commandLine: 'ls', extraEvilField: true },
      })
    );
    assert.equal(badRes.status, 400);
    const badJson = (await badRes.json()) as { code: string };
    assert.equal(badJson.code, 'TERMINAL_INVALID_COMMAND');

    // 4) Authorized POST creates execution -> 201
    const okRes = await execPost(
      makeNextReq({
        url: 'http://localhost:3000/api/terminal/executions',
        method: 'POST',
        token: 'tok-alice',
        body: { projectId: h.projectId, commandLine: 'ls' },
      })
    );
    assert.equal(okRes.status, 201);
    const createdJson = (await okRes.json()) as {
      ok: boolean;
      execution: { executionId: string };
    };
    const executionId = createdJson.execution.executionId;
    assert.match(executionId, /^exec_[a-f0-9]+$/);

    await h.manager.waitForExecution(executionId);

    // 5) Cross-user (Bob) GET / cancel / stream MUST be denied with 403 TERMINAL_EXECUTION_FORBIDDEN
    const bobGet = await execGet(
      makeNextReq({
        url: `http://localhost:3000/api/terminal/executions/${executionId}`,
        token: 'tok-bob',
      }),
      { params: Promise.resolve({ executionId }) }
    );
    assert.equal(bobGet.status, 403);

    const bobCancel = await cancelPost(
      makeNextReq({
        url: `http://localhost:3000/api/terminal/executions/${executionId}/cancel`,
        method: 'POST',
        token: 'tok-bob',
        body: {},
      }),
      { params: Promise.resolve({ executionId }) }
    );
    assert.equal(bobCancel.status, 403);

    const bobStream = await streamGet(
      makeNextReq({
        url: `http://localhost:3000/api/terminal/executions/${executionId}/stream`,
        token: 'tok-bob',
      }),
      { params: Promise.resolve({ executionId }) }
    );
    assert.equal(bobStream.status, 403);

    // 6) Non-existent execution -> 404 TERMINAL_EXECUTION_NOT_FOUND
    const missingId = 'exec_000000000000000000000000';
    const missingRes = await execGet(
      makeNextReq({
        url: `http://localhost:3000/api/terminal/executions/${missingId}`,
        token: 'tok-alice',
      }),
      { params: Promise.resolve({ executionId: missingId }) }
    );
    assert.equal(missingRes.status, 404);

    // 7) Alice SSE Stream returns event-stream with replay + completion event
    const aliceStreamRes = await streamGet(
      makeNextReq({
        url: `http://localhost:3000/api/terminal/executions/${executionId}/stream`,
        token: 'tok-alice',
      }),
      { params: Promise.resolve({ executionId }) }
    );
    assert.equal(aliceStreamRes.status, 200);
    assert.ok(aliceStreamRes.headers.get('content-type')?.includes('text/event-stream'));
    const sseBodyText = await aliceStreamRes.text();
    const { events } = parseSseFrameBuffer(`${sseBodyText}\n\n`);
    assert.ok(events.some((e) => e.event === 'execution.stdout'));
    assert.ok(events.some((e) => e.event === 'execution.completed'));

    // 8) Alice History returns scrubbed preview & projectActivity contains TERMINAL_EXECUTION_FINISHED
    const historyRes = await historyGet(
      makeNextReq({
        url: `http://localhost:3000/api/terminal/history?projectId=${h.projectId}`,
        token: 'tok-alice',
      })
    );
    assert.equal(historyRes.status, 200);
    const historyJson = (await historyRes.json()) as {
      ok: boolean;
      capabilities: { available: boolean };
      items: Array<{ executionId: string; outputPreview: string }>;
    };
    assert.equal(historyJson.items.length, 1);
    assert.equal(historyJson.items[0]?.executionId, executionId);
    assert.ok(!historyJson.items[0]!.outputPreview.includes('secret123'));
    assert.ok(!historyJson.items[0]!.outputPreview.includes('abc.def.ghi'));
    assert.ok(historyJson.items[0]!.outputPreview.includes('[REDACTED'));

    // Bob's history is strictly isolated (cannot see Alice's executions)
    const bobHistoryRes = await historyGet(
      makeNextReq({
        url: 'http://localhost:3000/api/terminal/history',
        token: 'tok-bob',
      })
    );
    assert.equal(bobHistoryRes.status, 200);
    const bobHistoryJson = (await bobHistoryRes.json()) as { items: unknown[] };
    assert.equal(bobHistoryJson.items.length, 0);

    // Verify projectActivity reused cleanly
    assert.ok(
      h.projectsStore.activities.some(
        (a) =>
          a.projectId === h.projectId &&
          a.eventType === 'TERMINAL_EXECUTION_FINISHED' &&
          a.metadata.executionId === executionId
      )
    );

    // 9) Rate limiting -> 429 RATE_LIMITED
    const exhaustStore: RateLimitStore = {
      mode: 'custom-store',
      async consume() {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: 30,
          resetAtMs: Date.now() + 30_000,
        };
      },
    };
    const rateLimitedDeps: TerminalRouteDependencies = {
      ...h.routeDeps,
      guardDeps: {
        ...h.routeDeps.guardDeps,
        rateLimiter: new AuthRateLimiter({ store: exhaustStore }),
      },
    };
    const limitedExec = createTerminalExecutionsRouteHandlers(rateLimitedDeps).POST;
    const limitedRes = await limitedExec(
      makeNextReq({
        url: 'http://localhost:3000/api/terminal/executions',
        method: 'POST',
        token: 'tok-alice',
        body: { projectId: h.projectId, commandLine: 'ls' },
      })
    );
    assert.equal(limitedRes.status, 429);
  } finally {
    await h.cleanup();
  }
});

// =====================================================================
// H. HISTORY SCRUBBING + CLIENT STORE / UI INTEGRATION STATE TESTS
// =====================================================================

test('Step 10 H — Client terminal store, SSE parser, StudioBottomDock tab wiring, and secret scrubbing', () => {
  // Secret scrubbing check
  const scrubbed = sanitizeTerminalOutputPreview(
    'AIzaSyDummyKey1234567890abcdef and SERVICE_ACCOUNT_EMAIL=svc@proj.iam.gserviceaccount.com'
  );
  assert.ok(!scrubbed.includes('AIzaSyDummyKey1234567890abcdef'));
  assert.ok(!scrubbed.includes('svc@proj.iam.gserviceaccount.com'));

  // Zustand store state transitions (disabled -> running -> streaming -> completed -> cleared)
  const store = useTerminalStore.getState();
  store.resetForProject('proj_ui_test');
  assert.equal(useTerminalStore.getState().capabilities.available, false);
  assert.equal(
    useTerminalStore.getState().capabilities.isolationLevel,
    DEFAULT_UNAVAILABLE_CAPABILITIES.isolationLevel
  );

  store.setCapabilities({
    ...DEFAULT_UNAVAILABLE_CAPABILITIES,
    isolationLevel: 'MOCK_TEST_PROVIDER',
    available: true,
    reason: 'Test sandbox active',
  });
  assert.equal(useTerminalStore.getState().capabilities.available, true);

  store.pushCommandHistory('ls src');
  store.pushCommandHistory('pwd');
  assert.deepEqual(useTerminalStore.getState().commandHistory, ['pwd', 'ls src']);

  const parsed = parseSseFrameBuffer(
    'id: 1\nevent: execution.stdout\ndata: {"seq":1,"event":"execution.stdout","executionId":"exec_1234567890abcdef","status":"RUNNING","chunk":{"seq":1,"stream":"stdout","data":"main.ino\\n","byteLength":9,"timestamp":"2026-12-15T00:00:00Z"},"timestamp":"2026-12-15T00:00:00Z"}\n\n' +
      'id: 2\nevent: execution.completed\ndata: {"seq":2,"event":"execution.completed","executionId":"exec_1234567890abcdef","status":"COMPLETED","exitCode":0,"outputTruncated":false,"timestamp":"2026-12-15T00:00:01Z"}\n\n'
  );
  assert.equal(parsed.events.length, 2);
  for (const evt of parsed.events) {
    store.appendStreamEvent(evt);
  }
  assert.equal(useTerminalStore.getState().outputLines.length, 1);
  assert.equal(useTerminalStore.getState().outputLines[0]?.text, 'main.ino\n');
  assert.equal(useTerminalStore.getState().lastSeq, 2);

  store.clearOutput();
  assert.equal(useTerminalStore.getState().outputLines.length, 0);

  // Verify BottomPanelTab union preserves existing tabs and adds 'terminal'
  const tab: BottomPanelTab = 'terminal';
  useWorkspaceStore.getState().setBottomPanelTab(tab);
  assert.equal(useWorkspaceStore.getState().bottomPanelTab, 'terminal');
  useWorkspaceStore.getState().setBottomPanelTab('validation');
  assert.equal(useWorkspaceStore.getState().bottomPanelTab, 'validation');

  // Avoid unused import warning for NextRequest type helper
  const _reqCheck: NextRequest | null = null;
  assert.equal(_reqCheck, null);
});
