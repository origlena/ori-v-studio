import { NextRequest, NextResponse } from 'next/server';
import {
  type AuthGuardDependencies,
  type AuthenticatedUser,
  requireAuth,
} from '@/server/auth/auth-guard';
import { createProductionUsersAdapters } from '@/server/users/firestore-adapter';
import { resolveAuthoritativeSystemRole } from '@/server/users/role.service';
import type { ProjectsDataStore } from '@/server/projects/types';
import { createProductionProjectsStore } from '@/server/projects/firestore-adapter';
import { restoreProject } from '@/server/projects/project.service';
import { projectIdSchema } from '@/server/projects/validation';
import type { VfsContext } from '@/server/filesystem/types';
import { createProductionVfsAdapters } from '@/server/filesystem/firestore-adapter';
import type { PersistenceActor, PersistenceDataStore } from './types';
import { createProductionPersistenceStore } from './firestore-adapter';
import {
  conflictIdSchema,
  persistenceJobIdSchema,
  snapshotIdSchema,
} from './validation';
import {
  executeProjectAutosave,
  getProjectSaveStatus,
} from './autosave.service';
import {
  createProjectSnapshot,
  getProjectSnapshot,
  listProjectSnapshots,
  updateSnapshotProtection,
} from './snapshot.service';
import {
  compareProjectHistoryStates,
  listProjectVersionHistory,
} from './history.service';
import { restoreProjectFromSnapshot } from './restore.service';
import {
  executeProjectSync,
  getProjectSyncStatus,
} from './sync.service';
import {
  listProjectConflicts,
  resolveProjectConflict,
} from './conflict.service';
import { getProjectPersistenceJob } from './job-queue.service';
import {
  getProjectRetentionPolicy,
  updateProjectRetentionPolicy,
} from './retention.service';

export interface PersistenceRouteDependencies {
  getPersistenceStore?: () => PersistenceDataStore | null;
  getProjectsStore?: () => ProjectsDataStore | null;
  getVfsContext?: () => VfsContext | null;
  resolveActor?: (authUser: AuthenticatedUser) => Promise<PersistenceActor>;
  guardDeps?: AuthGuardDependencies;
  nowMs?: () => number;
}

function resolveAdapters(deps: PersistenceRouteDependencies): {
  persistenceStore: PersistenceDataStore | null;
  projectsStore: ProjectsDataStore | null;
  vfsContext: VfsContext | null;
} {
  return {
    persistenceStore: deps.getPersistenceStore
      ? deps.getPersistenceStore()
      : createProductionPersistenceStore(),
    projectsStore: deps.getProjectsStore
      ? deps.getProjectsStore()
      : createProductionProjectsStore(),
    vfsContext: deps.getVfsContext
      ? deps.getVfsContext()
      : createProductionVfsAdapters(),
  };
}

async function resolveDefaultActor(
  authUser: AuthenticatedUser
): Promise<PersistenceActor> {
  const { store: usersStore } = createProductionUsersAdapters();
  if (!usersStore) {
    return {
      uid: authUser.uid,
      email: authUser.email,
      name: authUser.name,
      systemRole: 'USER',
      accountStatus: 'ACTIVE',
    };
  }

  const [role, profile] = await Promise.all([
    resolveAuthoritativeSystemRole(usersStore, authUser.uid),
    usersStore.getUserProfile(authUser.uid),
  ]);

  return {
    uid: authUser.uid,
    email: authUser.email,
    name: profile?.displayName ?? authUser.name,
    systemRole: role,
    accountStatus: profile?.accountStatus ?? 'ACTIVE',
  };
}

function noStoreHeaders(base: Record<string, string>): Record<string, string> {
  return {
    ...base,
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
  };
}

function adminUnavailableResponse(headers: Record<string, string>): NextResponse {
  return NextResponse.json(
    {
      error:
        'Firebase Admin service account credentials (FIREBASE_ADMIN_*) and Storage bucket are not configured on the server.',
      code: 'ADMIN_SERVICE_ACCOUNT_REQUIRED',
    },
    { status: 503, headers: noStoreHeaders(headers) }
  );
}

function validateProjectId(
  rawId: string,
  headers: Record<string, string>
): { ok: true; projectId: string } | { ok: false; response: NextResponse } {
  const parsed = projectIdSchema.safeParse(rawId);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: parsed.error.issues[0]?.message ?? 'Invalid project ID.',
          code: 'INVALID_PROJECT_ID',
        },
        { status: 400, headers: noStoreHeaders(headers) }
      ),
    };
  }
  return { ok: true, projectId: parsed.data };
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
          { error: 'Request body must be valid JSON.', code: 'INVALID_JSON' },
          { status: 400, headers: noStoreHeaders(headers) }
        ),
      };
    }
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
        { status: 400, headers: noStoreHeaders(headers) }
      ),
    };
  }
}

// ============================================================
// AUTOSAVE: POST /api/projects/[id]/save
// ============================================================

export function createProjectSaveRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { persistenceStore, projectsStore, vfsContext } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore || !vfsContext) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await executeProjectAutosave(
      persistenceStore,
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { nowMs: deps.nowMs?.() }
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.saveStatus ? { saveStatus: result.saveStatus } : {}),
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
          ...(result.conflict ? { conflict: result.conflict } : {}),
          ...(result.operation ? { operation: result.operation } : {}),
        },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        saved: true,
        saveStatus: result.saveStatus,
        project: result.project,
        operation: result.operation,
        idempotentReplay: result.idempotentReplay,
        autoSnapshotId: result.autoSnapshotId,
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { POST };
}

// ============================================================
// AUTOSAVE STATUS: GET /api/projects/[id]/save-status
// ============================================================

export function createProjectSaveStatusRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getProjectSaveStatus(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        projectId: result.projectId,
        projectVersion: result.projectVersion,
        saveStatus: result.saveStatus,
        lastSavedAt: result.lastSavedAt,
        lastSaveAttemptAt: result.lastSaveAttemptAt,
        pendingSaveOperationIds: result.pendingSaveOperationIds,
        recentSaveOperations: result.recentSaveOperations,
        autosavePolicy: result.autosavePolicy,
        activeSnapshotId: result.activeSnapshotId,
        lastError: result.lastError,
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET };
}

// ============================================================
// SNAPSHOTS: GET, POST /api/projects/[id]/snapshots
// ============================================================

export function createProjectSnapshotsRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const sp = req.nextUrl.searchParams;
    const result = await listProjectSnapshots(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId,
      {
        limit: sp.get('limit') ?? undefined,
        cursor: sp.get('cursor') ?? undefined,
        status: sp.get('status') ?? undefined,
        includeFailed: sp.get('includeFailed') ?? undefined,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        snapshots: result.page.items,
        pagination: {
          nextCursor: result.page.nextCursor,
          hasMore: result.page.hasMore,
          count: result.page.count,
          limit: result.limit,
        },
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const { persistenceStore, projectsStore, vfsContext } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore || !vfsContext) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await createProjectSnapshot(
      persistenceStore,
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { nowMs: deps.nowMs?.() }
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.snapshot ? { snapshot: result.snapshot } : {}),
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
        },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        snapshot: result.snapshot,
        idempotentReplay: result.idempotentReplay,
        jobId: result.jobId,
      },
      {
        status: result.idempotentReplay ? 200 : 201,
        headers: noStoreHeaders(auth.headers),
      }
    );
  }

  return { GET, POST };
}

// ============================================================
// SNAPSHOT DETAIL: GET, PATCH /api/projects/[id]/snapshots/[snapshotId]
// ============================================================

export function createProjectSnapshotDetailRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string; snapshotId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, snapshotId: rawSnapId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const sid = snapshotIdSchema.safeParse(rawSnapId);
    if (!sid.success) {
      return NextResponse.json(
        { error: 'Invalid snapshotId.', code: 'INVALID_SNAPSHOT_ID' },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getProjectSnapshot(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId,
      sid.data
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        snapshot: result.snapshot,
        integrityValid: result.integrityValid,
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ id: string; snapshotId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, snapshotId: rawSnapId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const sid = snapshotIdSchema.safeParse(rawSnapId);
    if (!sid.success) {
      return NextResponse.json(
        { error: 'Invalid snapshotId.', code: 'INVALID_SNAPSHOT_ID' },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await updateSnapshotProtection(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId,
      sid.data,
      bodyRes.body
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      { snapshot: result.snapshot },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET, PATCH };
}

// ============================================================
// RESTORE: POST /api/projects/[id]/restore
// Backward-compatible with Phase 04 unarchive (empty body) AND
// Phase 06 historical snapshot restoration (body containing snapshotId).
// ============================================================

export function createUnifiedProjectRestoreRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const bodyObj =
      bodyRes.body && typeof bodyRes.body === 'object' && !Array.isArray(bodyRes.body)
        ? (bodyRes.body as Record<string, unknown>)
        : {};

    const hasSnapshotRestoreIntent =
      'snapshotId' in bodyObj || 'retryJobId' in bodyObj || 'expectedVersion' in bodyObj;

    const { persistenceStore, projectsStore, vfsContext } = resolveAdapters(deps);

    if (!hasSnapshotRestoreIntent) {
      // Phase 04 backward-compatible archived-project unarchive path
      if (!projectsStore) return adminUnavailableResponse(auth.headers);
      const actor = deps.resolveActor
        ? await deps.resolveActor(auth.user)
        : await resolveDefaultActor(auth.user);
      const unarchiveRes = await restoreProject(projectsStore, actor, pid.projectId);
      if (!unarchiveRes.ok) {
        return NextResponse.json(
          { error: unarchiveRes.error, code: unarchiveRes.code },
          { status: unarchiveRes.status, headers: noStoreHeaders(auth.headers) }
        );
      }
      return NextResponse.json(
        {
          restored: true,
          restoreKind: 'UNARCHIVE',
          alreadyActive: unarchiveRes.alreadyActive,
          project: unarchiveRes.project,
        },
        { headers: noStoreHeaders(auth.headers) }
      );
    }

    // Phase 06 historical snapshot restoration path
    if (!persistenceStore || !projectsStore || !vfsContext) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await restoreProjectFromSnapshot(
      persistenceStore,
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { nowMs: deps.nowMs?.() }
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
          ...(result.job ? { job: result.job } : {}),
          ...(result.conflict ? { conflict: result.conflict } : {}),
        },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        restored: true,
        restoreKind: 'SNAPSHOT',
        project: result.project,
        restoredSnapshotId: result.restoredSnapshotId,
        preRestoreSnapshotId: result.preRestoreSnapshotId,
        job: result.job,
        idempotentReplay: result.idempotentReplay,
        restoredDirectoriesCount: result.restoredDirectoriesCount,
        restoredFilesCount: result.restoredFilesCount,
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { POST };
}

// ============================================================
// VERSION HISTORY: GET /api/projects/[id]/history
// ============================================================

export function createProjectHistoryRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const sp = req.nextUrl.searchParams;
    const result = await listProjectVersionHistory(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId,
      {
        limit: sp.get('limit') ?? undefined,
        cursor: sp.get('cursor') ?? undefined,
        includeRevisions: sp.get('includeRevisions') ?? undefined,
        includeFailed: sp.get('includeFailed') ?? undefined,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        entries: result.page.items,
        pagination: {
          nextCursor: result.page.nextCursor,
          hasMore: result.page.hasMore,
          count: result.page.count,
          limit: result.limit,
        },
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET };
}

// ============================================================
// VERSION COMPARE: GET /api/projects/[id]/history/compare
// ============================================================

export function createProjectHistoryCompareRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { persistenceStore, projectsStore, vfsContext } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore || !vfsContext) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const sp = req.nextUrl.searchParams;
    const result = await compareProjectHistoryStates(
      persistenceStore,
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      {
        fromSnapshotId: sp.get('fromSnapshotId') ?? undefined,
        toSnapshotId: sp.get('toSnapshotId') ?? undefined,
        includeFileDiffs: sp.get('includeFileDiffs') ?? undefined,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      { comparison: result.comparison },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET };
}

// ============================================================
// SYNC: GET, POST /api/projects/[id]/sync
// ============================================================

export function createProjectSyncRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getProjectSyncStatus(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        syncState: result.syncState,
        openConflictCount: result.openConflictCount,
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { persistenceStore, projectsStore, vfsContext } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore || !vfsContext) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await executeProjectSync(
      persistenceStore,
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { nowMs: deps.nowMs?.() }
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.syncStatus ? { syncStatus: result.syncStatus } : {}),
          ...(typeof result.currentServerVersion === 'number'
            ? { currentServerVersion: result.currentServerVersion }
            : {}),
          ...(result.conflicts ? { conflicts: result.conflicts } : {}),
          ...(result.operations ? { operations: result.operations } : {}),
        },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    const httpStatus =
      result.syncStatus === 'CONFLICT'
        ? 409
        : result.syncStatus === 'FAILED'
          ? 207
          : 200;

    return NextResponse.json(
      {
        syncStatus: result.syncStatus,
        allOperationsVerified: result.allOperationsVerified,
        project: result.project,
        syncState: result.syncState,
        operations: result.operations,
        conflicts: result.conflicts,
        jobId: result.jobId,
      },
      { status: httpStatus, headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET, POST };
}

// ============================================================
// CONFLICTS: GET /api/projects/[id]/conflicts
// ============================================================

export function createProjectConflictsRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const sp = req.nextUrl.searchParams;
    const result = await listProjectConflicts(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId,
      {
        status: sp.get('status') ?? undefined,
        limit: sp.get('limit') ?? undefined,
        cursor: sp.get('cursor') ?? undefined,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        conflicts: result.page.items,
        pagination: {
          nextCursor: result.page.nextCursor,
          hasMore: result.page.hasMore,
          count: result.page.count,
          limit: result.limit,
        },
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET };
}

// ============================================================
// CONFLICT RESOLVE: POST /api/projects/[id]/conflicts/[conflictId]/resolve
// ============================================================

export function createProjectConflictResolveRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string; conflictId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, conflictId: rawConflictId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const cid = conflictIdSchema.safeParse(rawConflictId);
    if (!cid.success) {
      return NextResponse.json(
        { error: 'Invalid conflictId.', code: 'INVALID_CONFLICT_ID' },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { persistenceStore, projectsStore, vfsContext } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore || !vfsContext) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await resolveProjectConflict(
      persistenceStore,
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      cid.data,
      bodyRes.body,
      { nowMs: deps.nowMs?.() }
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
        },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        resolved: true,
        conflict: result.conflict,
        project: result.project,
        newContentRevisionId: result.newContentRevisionId,
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { POST };
}

// ============================================================
// PERSISTENCE JOBS: GET /api/projects/[id]/persistence/jobs/[jobId]
// ============================================================

export function createProjectPersistenceJobRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string; jobId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, jobId: rawJobId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const jid = persistenceJobIdSchema.safeParse(rawJobId);
    if (!jid.success) {
      return NextResponse.json(
        { error: 'Invalid jobId.', code: 'INVALID_JOB_ID' },
        { status: 400, headers: noStoreHeaders(auth.headers) }
      );
    }

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getProjectPersistenceJob(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId,
      jid.data
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      { job: result.job },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET };
}

// ============================================================
// RETENTION: GET, PATCH /api/projects/[id]/retention
// ============================================================

export function createProjectRetentionRouteHandlers(
  deps: PersistenceRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { persistenceStore, projectsStore } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getProjectRetentionPolicy(
      persistenceStore,
      projectsStore,
      actor,
      pid.projectId
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        policy: result.policy,
        schedule: result.schedule,
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { persistenceStore, projectsStore, vfsContext } = resolveAdapters(deps);
    if (!persistenceStore || !projectsStore || !vfsContext) {
      return adminUnavailableResponse(auth.headers);
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await updateProjectRetentionPolicy(
      persistenceStore,
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { nowMs: deps.nowMs?.() }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(
      {
        updated: true,
        policy: result.policy,
        schedule: result.schedule,
        ...(result.cleanupReport ? { cleanupReport: result.cleanupReport } : {}),
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET, PATCH };
}
