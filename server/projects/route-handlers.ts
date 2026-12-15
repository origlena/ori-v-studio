import { NextRequest, NextResponse } from 'next/server';
import {
  type AuthGuardDependencies,
  type AuthenticatedUser,
  requireAuth,
} from '@/server/auth/auth-guard';
import { createProductionUsersAdapters } from '@/server/users/firestore-adapter';
import { resolveAuthoritativeSystemRole } from '@/server/users/role.service';
import type { ProjectActor, ProjectsDataStore } from './types';
import { createProductionProjectsStore } from './firestore-adapter';
import {
  deleteProjectRequestSchema,
  projectIdSchema,
  revisionIdSchema,
} from './validation';
import {
  createProject,
  getProject,
  listProjectsForActor,
  restoreProject,
  updateProject,
} from './project.service';
import { duplicateProject, forkProject } from './duplication-fork.service';
import {
  createProjectRevision,
  getProjectRevision,
  listProjectRevisions,
  rollbackProjectToRevision,
} from './revision.service';
import { orchestrateProjectDeletion } from './deletion.service';
import type { VfsContext } from '@/server/filesystem/types';
import { createProductionVfsAdapters } from '@/server/filesystem/firestore-adapter';

export interface ProjectsRouteDependencies {
  getStore?: () => ProjectsDataStore | null;
  getVfsContext?: () => VfsContext | null;
  resolveActor?: (authUser: AuthenticatedUser) => Promise<ProjectActor>;
  guardDeps?: AuthGuardDependencies;
  nowMs?: () => number;
  revisionRetentionLimit?: number;
}

function resolveStore(deps: ProjectsRouteDependencies): ProjectsDataStore | null {
  return deps.getStore ? deps.getStore() : createProductionProjectsStore();
}

function resolveVfsContext(deps: ProjectsRouteDependencies): VfsContext | null {
  if (deps.getVfsContext) return deps.getVfsContext();
  if (deps.getStore) return null; // preserve injected store isolation in legacy unit tests
  return createProductionVfsAdapters();
}

async function resolveDefaultActor(authUser: AuthenticatedUser): Promise<ProjectActor> {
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

function adminStoreUnavailableResponse(headers: Record<string, string>): NextResponse {
  return NextResponse.json(
    {
      error:
        'Firebase Admin service account credentials (FIREBASE_ADMIN_*) are not configured on the server.',
      code: 'ADMIN_SERVICE_ACCOUNT_REQUIRED',
    },
    { status: 503, headers }
  );
}

function validateProjectIdParam(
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
        { status: 400, headers }
      ),
    };
  }
  return { ok: true, projectId: parsed.data };
}

async function parseOptionalJsonBody(
  req: NextRequest,
  headers: Record<string, string>
): Promise<{ ok: true; body: unknown } | { ok: false; response: NextResponse }> {
  const contentLength = req.headers.get('content-length');
  const contentType = req.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json') || contentLength === '0') {
    return { ok: true, body: {} };
  }
  try {
    const text = await req.text();
    if (!text.trim()) {
      return { ok: true, body: {} };
    }
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
        { status: 400, headers }
      ),
    };
  }
}

export function createProjectsCollectionRouteHandlers(
  deps: ProjectsRouteDependencies = {}
) {
  async function GET(req: NextRequest) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const sp = req.nextUrl.searchParams;
    const result = await listProjectsForActor(store, actor, {
      limit: sp.get('limit') ?? undefined,
      cursor: sp.get('cursor') ?? undefined,
      workspaceId: sp.get('workspaceId') ?? undefined,
      status: sp.get('status') ?? undefined,
      includeArchived: sp.get('includeArchived') ?? undefined,
      projectType: sp.get('projectType') ?? undefined,
      language: sp.get('language') ?? undefined,
      search: sp.get('search') ?? undefined,
    });

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        projects: result.page.items,
        pagination: {
          nextCursor: result.page.nextCursor,
          hasMore: result.page.hasMore,
          count: result.page.count,
          limit: result.limit,
        },
      },
      { headers: auth.headers }
    );
  }

  async function POST(req: NextRequest) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
        { status: 400, headers: auth.headers }
      );
    }

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await createProject(store, actor, body);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        project: result.project,
        accessLevel: result.accessLevel,
      },
      { status: 201, headers: auth.headers }
    );
  }

  return { GET, POST };
}

export function createProjectDetailRouteHandlers(
  deps: ProjectsRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getProject(store, actor, idCheck.projectId);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        project: result.project,
        accessLevel: result.accessLevel,
      },
      { headers: auth.headers }
    );
  }

  async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
        { status: 400, headers: auth.headers }
      );
    }

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await updateProject(store, actor, idCheck.projectId, body);
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        updated: true,
        projectId: result.project.projectId,
        updatedAt: result.project.updatedAt,
        project: result.project,
        changedFields: result.changedFields,
        accessLevel: result.accessLevel,
      },
      { headers: auth.headers }
    );
  }

  async function DELETE(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const parsedJson = await parseOptionalJsonBody(req, auth.headers);
    if (!parsedJson.ok) return parsedJson.response;

    const parsedBody = deleteProjectRequestSchema.safeParse(parsedJson.body);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          error: parsedBody.error.issues[0]?.message ?? 'Invalid project deletion payload.',
          code: 'INVALID_DELETION_PAYLOAD',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await orchestrateProjectDeletion(store, actor, {
      projectId: idCheck.projectId,
      reason: parsedBody.data.reason,
      retryJobId: parsedBody.data.retryJobId,
      revisionPolicy: parsedBody.data.revisionPolicy,
      nowMs: deps.nowMs?.(),
      vfsContext: resolveVfsContext(deps),
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.job ? { job: result.job } : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    const status = result.job.status === 'COMPLETED' ? 200 : 202;
    return NextResponse.json(
      {
        deleted: result.job.status === 'COMPLETED',
        projectId: idCheck.projectId,
        job: result.job,
        idempotentReplay: result.idempotentReplay,
      },
      { status, headers: auth.headers }
    );
  }

  return { GET, PATCH, DELETE };
}

export function createProjectDuplicateRouteHandlers(
  deps: ProjectsRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const parsedJson = await parseOptionalJsonBody(req, auth.headers);
    if (!parsedJson.ok) return parsedJson.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await duplicateProject(
      store,
      actor,
      idCheck.projectId,
      parsedJson.body,
      { vfsContext: resolveVfsContext(deps) }
    );
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.vfsOperationId ? { vfsOperationId: result.vfsOperationId } : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        project: result.project,
        idempotentReplay: result.idempotentReplay,
        metadataOnlyBoundary: result.metadataOnlyBoundary,
      },
      { status: result.idempotentReplay ? 200 : 201, headers: auth.headers }
    );
  }

  return { POST };
}

export function createProjectForkRouteHandlers(
  deps: ProjectsRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const parsedJson = await parseOptionalJsonBody(req, auth.headers);
    if (!parsedJson.ok) return parsedJson.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await forkProject(
      store,
      actor,
      idCheck.projectId,
      parsedJson.body,
      { vfsContext: resolveVfsContext(deps) }
    );
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.vfsOperationId ? { vfsOperationId: result.vfsOperationId } : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        project: result.project,
        idempotentReplay: result.idempotentReplay,
        metadataOnlyBoundary: result.metadataOnlyBoundary,
      },
      { status: result.idempotentReplay ? 200 : 201, headers: auth.headers }
    );
  }

  return { POST };
}

export function createProjectRevisionsRouteHandlers(
  deps: ProjectsRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const sp = req.nextUrl.searchParams;
    const singleRevisionId = sp.get('revisionId');
    if (singleRevisionId) {
      const revCheck = revisionIdSchema.safeParse(singleRevisionId);
      if (!revCheck.success) {
        return NextResponse.json(
          { error: revCheck.error.issues[0]?.message ?? 'Invalid revisionId.', code: 'INVALID_REVISION_ID' },
          { status: 400, headers: auth.headers }
        );
      }

      const revResult = await getProjectRevision(
        store,
        actor,
        idCheck.projectId,
        revCheck.data
      );
      if (!revResult.ok) {
        return NextResponse.json(
          { error: revResult.error, code: revResult.code },
          { status: revResult.status, headers: auth.headers }
        );
      }
      return NextResponse.json(
        {
          revision: revResult.revision,
          integrityValid: revResult.integrityValid,
        },
        { headers: auth.headers }
      );
    }

    const result = await listProjectRevisions(store, actor, idCheck.projectId, {
      limit: sp.get('limit') ?? undefined,
      cursor: sp.get('cursor') ?? undefined,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        revisions: result.page.items,
        pagination: {
          nextCursor: result.page.nextCursor,
          hasMore: result.page.hasMore,
          count: result.page.count,
          limit: result.limit,
        },
      },
      { headers: auth.headers }
    );
  }

  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const parsedJson = await parseOptionalJsonBody(req, auth.headers);
    if (!parsedJson.ok) return parsedJson.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await createProjectRevision(
      store,
      actor,
      idCheck.projectId,
      parsedJson.body,
      { retentionLimit: deps.revisionRetentionLimit }
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        revision: result.revision,
        projectVersion: result.project.version,
        latestRevisionNumber: result.project.latestRevisionNumber,
        prunedRevisionIds: result.prunedRevisionIds,
      },
      { status: 201, headers: auth.headers }
    );
  }

  return { GET, POST };
}

export function createProjectRollbackRouteHandlers(
  deps: ProjectsRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
        { status: 400, headers: auth.headers }
      );
    }

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await rollbackProjectToRevision(
      store,
      actor,
      idCheck.projectId,
      body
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
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        rolledBack: true,
        project: result.project,
        rolledBackToRevisionId: result.rolledBackToRevisionId,
        rolledBackToRevisionNumber: result.rolledBackToRevisionNumber,
        previousVersion: result.previousVersion,
        restoredFields: result.restoredFields,
      },
      { headers: auth.headers }
    );
  }

  return { POST };
}

export function createProjectRestoreRouteHandlers(
  deps: ProjectsRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const idCheck = validateProjectIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await restoreProject(store, actor, idCheck.projectId);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        restored: true,
        alreadyActive: result.alreadyActive,
        project: result.project,
      },
      { headers: auth.headers }
    );
  }

  return { POST };
}
