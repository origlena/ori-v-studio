import { NextRequest, NextResponse } from 'next/server';
import type { AuthGuardDependencies, AuthenticatedUser } from '@/server/auth/auth-guard';
import type { VfsContext } from '@/server/filesystem/types';
import { createProductionVfsAdapters } from '@/server/filesystem/firestore-adapter';
import type { ProjectsDataStore } from '@/server/projects/types';
import { createProductionProjectsStore } from '@/server/projects/firestore-adapter';
import type { TerminalActor } from './types';
import {
  cancelTerminalExecutionSchema,
  createTerminalExecutionSchema,
  listTerminalHistoryQuerySchema,
  streamAfterSeqQuerySchema,
  terminalExecutionIdSchema,
} from './validation';
import {
  authenticateTerminalHttpRequest,
  resolveDefaultTerminalActor,
} from './security/permissions';
import {
  IsolationUnavailableError,
  resolveDefaultIsolationProvider,
  type TerminalIsolationProvider,
} from './execution/isolation-provider';
import {
  TerminalExecutionError,
  type ExecutionQueueCoordinator,
  type ExecutionResourceMonitor,
} from './execution/execution-manager';
import {
  defaultTerminalExecutionRegistry,
  type TerminalExecutionRegistry,
} from './execution/execution-registry';
import {
  defaultTerminalProcessManager,
  type TerminalProcessManager,
} from './execution/process-manager';
import { defaultTerminalQueueManager } from './execution/queue-manager';
import { defaultTerminalResourceMonitor } from './process/resource-monitor';
import {
  defaultTerminalOutputStreamService,
  type TerminalOutputStreamService,
} from './output-stream.service';
import {
  defaultTerminalStreamSessionManager,
  resolveStreamReplayCursor,
  TerminalStreamSessionError,
  type TerminalStreamSessionManager,
} from './session-manager';
import {
  createTerminalExecutionManager,
  listAuthorizedTerminalHistory,
  type TerminalHistoryReadStore,
} from './terminal.service';

export interface TerminalRouteDependencies {
  getProjectsStore?: () => ProjectsDataStore | null;
  getVfsContext?: () => VfsContext | null;
  getIsolationProvider?: () => TerminalIsolationProvider;
  getRegistry?: () => TerminalExecutionRegistry;
  getProcessManager?: () => TerminalProcessManager;
  getQueueCoordinator?: () => ExecutionQueueCoordinator;
  getResourceMonitor?: () => ExecutionResourceMonitor;
  getOutputStream?: () => TerminalOutputStreamService;
  getSessionManager?: () => TerminalStreamSessionManager;
  getHistoryStore?: () => TerminalHistoryReadStore | undefined;
  resolveActor?: (authUser: AuthenticatedUser) => Promise<TerminalActor>;
  guardDeps?: AuthGuardDependencies;
  baseTempDir?: string;
  killGraceMs?: number;
  heartbeatIntervalMs?: number;
  nowMs?: () => number;
}

function noStoreHeaders(base: Record<string, string>): Record<string, string> {
  return {
    ...base,
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  };
}

function adminUnavailableResponse(headers: Record<string, string>): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      code: 'ADMIN_SERVICE_ACCOUNT_REQUIRED',
      error:
        'Firebase Admin service account credentials and storage bucket are not configured on the server.',
    },
    { status: 503, headers: noStoreHeaders(headers) }
  );
}

async function parseJsonBody(
  req: NextRequest,
  headers: Record<string, string>,
  optional = false
): Promise<{ ok: true; body: unknown } | { ok: false; response: NextResponse }> {
  const contentType = req.headers.get('content-type') ?? '';
  const contentLength = req.headers.get('content-length');
  if (optional && (!contentType.includes('application/json') || contentLength === '0')) {
    return { ok: true, body: {} };
  }
  try {
    const text = await req.text();
    if (!text.trim()) {
      if (optional) return { ok: true, body: {} };
      return {
        ok: false,
        response: NextResponse.json(
          {
            ok: false,
            code: 'TERMINAL_INVALID_COMMAND',
            error: 'Request body must be valid JSON.',
          },
          { status: 400, headers: noStoreHeaders(headers) }
        ),
      };
    }
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          code: 'TERMINAL_INVALID_COMMAND',
          error: 'Malformed JSON request body.',
        },
        { status: 400, headers: noStoreHeaders(headers) }
      ),
    };
  }
}

function resolveTerminalDeps(deps: TerminalRouteDependencies) {
  const projectsStore = deps.getProjectsStore
    ? deps.getProjectsStore()
    : createProductionProjectsStore();
  const vfsContext = deps.getVfsContext
    ? deps.getVfsContext()
    : createProductionVfsAdapters();
  const isolationProvider = deps.getIsolationProvider
    ? deps.getIsolationProvider()
    : resolveDefaultIsolationProvider();
  const registry = deps.getRegistry ? deps.getRegistry() : defaultTerminalExecutionRegistry;
  const processManager = deps.getProcessManager
    ? deps.getProcessManager()
    : defaultTerminalProcessManager;
  const queueCoordinator = deps.getQueueCoordinator
    ? deps.getQueueCoordinator()
    : defaultTerminalQueueManager;
  const resourceMonitor = deps.getResourceMonitor
    ? deps.getResourceMonitor()
    : defaultTerminalResourceMonitor;
  const outputStream = deps.getOutputStream
    ? deps.getOutputStream()
    : defaultTerminalOutputStreamService;
  const sessionManager = deps.getSessionManager
    ? deps.getSessionManager()
    : defaultTerminalStreamSessionManager;
  const historyStore = deps.getHistoryStore ? deps.getHistoryStore() : undefined;

  return {
    projectsStore,
    vfsContext,
    isolationProvider,
    registry,
    processManager,
    queueCoordinator,
    resourceMonitor,
    outputStream,
    sessionManager,
    historyStore,
  };
}

function handleTerminalError(err: unknown, headers: Record<string, string>): NextResponse {
  if (err instanceof IsolationUnavailableError) {
    return NextResponse.json(
      {
        ok: false,
        code: err.code,
        error: err.message,
        capabilities: {
          providerId: err.capabilities.providerId,
          isolationLevel: err.capabilities.isolationLevel,
          available: err.capabilities.available,
          filesystemIsolation: err.capabilities.filesystemIsolation,
          networkIsolation: err.capabilities.networkIsolation,
          cpuLimitEnforced: err.capabilities.cpuLimitEnforced,
          memoryLimitEnforced: err.capabilities.memoryLimitEnforced,
          processCountLimitEnforced: err.capabilities.processCountLimitEnforced,
          reason: err.capabilities.reason,
        },
      },
      { status: 503, headers: noStoreHeaders(headers) }
    );
  }

  if (err instanceof TerminalExecutionError || err instanceof TerminalStreamSessionError) {
    return NextResponse.json(
      {
        ok: false,
        code: err.code,
        error: err.message,
      },
      { status: err.status, headers: noStoreHeaders(headers) }
    );
  }

  return NextResponse.json(
    {
      ok: false,
      code: 'TERMINAL_INTERNAL_ERROR',
      error: 'An unexpected terminal engine error occurred.',
    },
    { status: 500, headers: noStoreHeaders(headers) }
  );
}

// 1. POST /api/terminal/executions
export function createTerminalExecutionsRouteHandlers(deps: TerminalRouteDependencies = {}) {
  async function POST(req: NextRequest) {
    const auth = await authenticateTerminalHttpRequest(req, {
      requireCsrf: true,
      rateLimitScope: 'default',
      guardDeps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const parsedBody = createTerminalExecutionSchema.safeParse(bodyRes.body);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          ok: false,
          code: 'TERMINAL_INVALID_COMMAND',
          error: parsedBody.error.issues[0]?.message ?? 'Invalid terminal execution request.',
        },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const resolved = resolveTerminalDeps(deps);
    const manager = createTerminalExecutionManager({
      ...resolved,
      baseTempDir: deps.baseTempDir,
      killGraceMs: deps.killGraceMs,
      nowMs: deps.nowMs,
    });
    if (!manager) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultTerminalActor(auth.user);

    try {
      const result = await manager.startExecution(actor, parsedBody.data);
      return NextResponse.json(
        {
          ok: true,
          execution: result.execution,
          created: result.created,
        },
        {
          status: result.created ? 201 : 200,
          headers: noStoreHeaders(auth.headers),
        }
      );
    } catch (err) {
      return handleTerminalError(err, auth.headers);
    }
  }

  return { POST };
}

// 2. GET /api/terminal/executions/[executionId]
export function createTerminalExecutionDetailRouteHandlers(deps: TerminalRouteDependencies = {}) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ executionId: string }> }
  ) {
    const auth = await authenticateTerminalHttpRequest(req, {
      requireCsrf: false,
      rateLimitScope: 'default',
      guardDeps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { executionId: rawExecutionId } = await context.params;
    const idCheck = terminalExecutionIdSchema.safeParse(rawExecutionId);
    if (!idCheck.success) {
      return NextResponse.json(
        {
          ok: false,
          code: 'TERMINAL_INVALID_COMMAND',
          error: idCheck.error.issues[0]?.message ?? 'Invalid execution identifier.',
        },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const resolved = resolveTerminalDeps(deps);
    const manager = createTerminalExecutionManager({
      ...resolved,
      baseTempDir: deps.baseTempDir,
      killGraceMs: deps.killGraceMs,
      nowMs: deps.nowMs,
    });
    if (!manager) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultTerminalActor(auth.user);

    try {
      const execution = await manager.getExecution(actor, idCheck.data);
      return NextResponse.json(
        { ok: true, execution },
        { status: 200, headers: noStoreHeaders(auth.headers) }
      );
    } catch (err) {
      return handleTerminalError(err, auth.headers);
    }
  }

  return { GET };
}

// 3. POST /api/terminal/executions/[executionId]/cancel
export function createTerminalExecutionCancelRouteHandlers(deps: TerminalRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ executionId: string }> }
  ) {
    const auth = await authenticateTerminalHttpRequest(req, {
      requireCsrf: true,
      rateLimitScope: 'default',
      guardDeps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { executionId: rawExecutionId } = await context.params;
    const idCheck = terminalExecutionIdSchema.safeParse(rawExecutionId);
    if (!idCheck.success) {
      return NextResponse.json(
        {
          ok: false,
          code: 'TERMINAL_INVALID_COMMAND',
          error: idCheck.error.issues[0]?.message ?? 'Invalid execution identifier.',
        },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const parsedBody = cancelTerminalExecutionSchema.safeParse(bodyRes.body);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          ok: false,
          code: 'TERMINAL_INVALID_COMMAND',
          error: parsedBody.error.issues[0]?.message ?? 'Invalid cancel request payload.',
        },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const resolved = resolveTerminalDeps(deps);
    const manager = createTerminalExecutionManager({
      ...resolved,
      baseTempDir: deps.baseTempDir,
      killGraceMs: deps.killGraceMs,
      nowMs: deps.nowMs,
    });
    if (!manager) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultTerminalActor(auth.user);

    try {
      const result = await manager.cancelExecution(
        actor,
        idCheck.data,
        parsedBody.data.reason
      );
      return NextResponse.json(
        {
          ok: true,
          execution: result.execution,
          alreadyTerminal: result.alreadyTerminal,
        },
        { status: 200, headers: noStoreHeaders(auth.headers) }
      );
    } catch (err) {
      return handleTerminalError(err, auth.headers);
    }
  }

  return { POST };
}

// 4. GET /api/terminal/executions/[executionId]/stream
export function createTerminalExecutionStreamRouteHandlers(deps: TerminalRouteDependencies = {}) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ executionId: string }> }
  ) {
    const auth = await authenticateTerminalHttpRequest(req, {
      requireCsrf: false,
      rateLimitScope: 'default',
      guardDeps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { executionId: rawExecutionId } = await context.params;
    const idCheck = terminalExecutionIdSchema.safeParse(rawExecutionId);
    if (!idCheck.success) {
      return NextResponse.json(
        {
          ok: false,
          code: 'TERMINAL_INVALID_COMMAND',
          error: idCheck.error.issues[0]?.message ?? 'Invalid execution identifier.',
        },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const sp = req.nextUrl.searchParams;
    const rawQuery: Record<string, string> = {};
    if (sp.has('afterSeq')) {
      rawQuery.afterSeq = sp.get('afterSeq') ?? '';
    }
    const queryCheck = streamAfterSeqQuerySchema.safeParse(rawQuery);
    if (!queryCheck.success) {
      return NextResponse.json(
        {
          ok: false,
          code: 'TERMINAL_INVALID_COMMAND',
          error: queryCheck.error.issues[0]?.message ?? 'Invalid afterSeq query parameter.',
        },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const resolved = resolveTerminalDeps(deps);
    if (!resolved.projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const manager = createTerminalExecutionManager({
      ...resolved,
      baseTempDir: deps.baseTempDir,
      killGraceMs: deps.killGraceMs,
      nowMs: deps.nowMs,
    });
    if (!manager) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultTerminalActor(auth.user);

    try {
      const execution = await manager.getExecution(actor, idCheck.data);
      const afterSeq = resolveStreamReplayCursor({
        afterSeqQuery: queryCheck.data.afterSeq ?? null,
        lastEventIdHeader: req.headers.get('last-event-id'),
      });

      const { stream } = await resolved.sessionManager.openExecutionStream({
        actor,
        projectsStore: resolved.projectsStore,
        execution,
        afterSeq,
        signal: req.signal,
        heartbeatIntervalMs: deps.heartbeatIntervalMs,
      });

      return new Response(stream, {
        status: 200,
        headers: {
          ...noStoreHeaders(auth.headers),
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    } catch (err) {
      return handleTerminalError(err, auth.headers);
    }
  }

  return { GET };
}

// 5. GET /api/terminal/history
export function createTerminalHistoryRouteHandlers(deps: TerminalRouteDependencies = {}) {
  async function GET(req: NextRequest) {
    const auth = await authenticateTerminalHttpRequest(req, {
      requireCsrf: false,
      rateLimitScope: 'default',
      guardDeps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const sp = req.nextUrl.searchParams;
    const rawQuery: Record<string, string> = {};
    for (const [k, v] of sp.entries()) {
      rawQuery[k] = v;
    }

    const queryCheck = listTerminalHistoryQuerySchema.safeParse(rawQuery);
    if (!queryCheck.success) {
      return NextResponse.json(
        {
          ok: false,
          code: 'TERMINAL_INVALID_COMMAND',
          error: queryCheck.error.issues[0]?.message ?? 'Invalid terminal history query parameters.',
        },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const resolved = resolveTerminalDeps(deps);
    if (!resolved.projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultTerminalActor(auth.user);

    try {
      const historyResult = await listAuthorizedTerminalHistory({
        actor,
        projectsStore: resolved.projectsStore,
        query: queryCheck.data,
        registry: resolved.registry,
        historyStore: resolved.historyStore,
        isolationProvider: resolved.isolationProvider,
      });

      return NextResponse.json(
        {
          ok: true,
          capabilities: historyResult.capabilities,
          items: historyResult.items,
          count: historyResult.items.length,
          limit: historyResult.limit,
        },
        { status: 200, headers: noStoreHeaders(auth.headers) }
      );
    } catch (err) {
      return handleTerminalError(err, auth.headers);
    }
  }

  return { GET };
}
