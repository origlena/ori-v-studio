import { NextRequest, NextResponse } from 'next/server';
import {
  type AuthGuardDependencies,
  type AuthenticatedUser,
  requireAuth,
} from '@/server/auth/auth-guard';
import { createProductionUsersAdapters } from '@/server/users/firestore-adapter';
import { resolveAuthoritativeSystemRole } from '@/server/users/role.service';
import type { WorkspaceActor, WorkspacesDataStore } from './types';
import { createProductionWorkspacesStore } from './firestore-adapter';
import {
  deleteWorkspaceRequestSchema,
  workspaceIdSchema,
} from './validation';
import {
  createWorkspace,
  getWorkspace,
  listWorkspacesForActor,
  restoreWorkspace,
  updateWorkspace,
} from './workspace.service';
import {
  getWorkspaceLayout,
  saveWorkspaceLayout,
} from './layout.service';
import { orchestrateWorkspaceDeletion } from './deletion.service';

export interface WorkspacesRouteDependencies {
  getStore?: () => WorkspacesDataStore | null;
  resolveActor?: (authUser: AuthenticatedUser) => Promise<WorkspaceActor>;
  guardDeps?: AuthGuardDependencies;
  nowMs?: () => number;
}

function resolveStore(deps: WorkspacesRouteDependencies): WorkspacesDataStore | null {
  return deps.getStore ? deps.getStore() : createProductionWorkspacesStore();
}

async function resolveDefaultActor(authUser: AuthenticatedUser): Promise<WorkspaceActor> {
  const { store: usersStore } = createProductionUsersAdapters();
  if (!usersStore) {
    return {
      uid: authUser.uid,
      email: authUser.email,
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

function validateWorkspaceIdParam(
  rawId: string,
  headers: Record<string, string>
): { ok: true; workspaceId: string } | { ok: false; response: NextResponse } {
  const parsed = workspaceIdSchema.safeParse(rawId);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: parsed.error.issues[0]?.message ?? 'Invalid workspace ID.',
          code: 'INVALID_WORKSPACE_ID',
        },
        { status: 400, headers }
      ),
    };
  }
  return { ok: true, workspaceId: parsed.data };
}

export function createWorkspacesCollectionRouteHandlers(
  deps: WorkspacesRouteDependencies = {}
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
    const result = await listWorkspacesForActor(store, actor, {
      limit: sp.get('limit') ?? undefined,
      cursor: sp.get('cursor') ?? undefined,
      status: sp.get('status') ?? undefined,
      includeArchived: sp.get('includeArchived') ?? undefined,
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
        workspaces: result.page.items,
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

    const result = await createWorkspace(store, actor, body);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        workspace: result.workspace,
        permission: result.permission,
      },
      { status: 201, headers: auth.headers }
    );
  }

  return { GET, POST };
}

export function createWorkspaceDetailRouteHandlers(
  deps: WorkspacesRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ workspaceId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { workspaceId: rawId } = await context.params;
    const idCheck = validateWorkspaceIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getWorkspace(store, actor, idCheck.workspaceId);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        workspace: result.workspace,
        permission: result.permission,
      },
      { headers: auth.headers }
    );
  }

  async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ workspaceId: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { workspaceId: rawId } = await context.params;
    const idCheck = validateWorkspaceIdParam(rawId, auth.headers);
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

    const result = await updateWorkspace(store, actor, idCheck.workspaceId, body);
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
        workspace: result.workspace,
        changedFields: result.changedFields,
        permission: result.permission,
      },
      { headers: auth.headers }
    );
  }

  async function DELETE(
    req: NextRequest,
    context: { params: Promise<{ workspaceId: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { workspaceId: rawId } = await context.params;
    const idCheck = validateWorkspaceIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    // Optional JSON body for reason / retryJobId
    let rawBody: unknown = {};
    const contentLength = req.headers.get('content-length');
    const contentType = req.headers.get('content-type') ?? '';
    if (contentType.includes('application/json') && contentLength !== '0') {
      try {
        const text = await req.text();
        if (text.trim()) {
          rawBody = JSON.parse(text);
        }
      } catch {
        return NextResponse.json(
          { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
          { status: 400, headers: auth.headers }
        );
      }
    }

    const parsedBody = deleteWorkspaceRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          error: parsedBody.error.issues[0]?.message ?? 'Invalid workspace deletion payload.',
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

    const result = await orchestrateWorkspaceDeletion(store, actor, {
      workspaceId: idCheck.workspaceId,
      reason: parsedBody.data.reason,
      retryJobId: parsedBody.data.retryJobId,
      nowMs: deps.nowMs?.(),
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
        job: result.job,
        idempotentReplay: result.idempotentReplay,
      },
      { status, headers: auth.headers }
    );
  }

  return { GET, PATCH, DELETE };
}

export function createWorkspaceLayoutRouteHandlers(
  deps: WorkspacesRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ workspaceId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { workspaceId: rawId } = await context.params;
    const idCheck = validateWorkspaceIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getWorkspaceLayout(store, actor, idCheck.workspaceId);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        workspaceId: result.workspaceId,
        layout: result.layout,
        permission: result.permission,
      },
      { headers: auth.headers }
    );
  }

  async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ workspaceId: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { workspaceId: rawId } = await context.params;
    const idCheck = validateWorkspaceIdParam(rawId, auth.headers);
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

    const result = await saveWorkspaceLayout(store, actor, idCheck.workspaceId, body);
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(typeof result.currentLayoutVersion === 'number'
            ? { currentLayoutVersion: result.currentLayoutVersion }
            : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        saved: true,
        workspaceId: result.workspaceId,
        layout: result.layout,
        workspaceVersion: result.workspaceVersion,
        permission: result.permission,
      },
      { headers: auth.headers }
    );
  }

  return { GET, PATCH };
}

export function createWorkspaceRestoreRouteHandlers(
  deps: WorkspacesRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ workspaceId: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { workspaceId: rawId } = await context.params;
    const idCheck = validateWorkspaceIdParam(rawId, auth.headers);
    if (!idCheck.ok) return idCheck.response;

    const store = resolveStore(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await restoreWorkspace(store, actor, idCheck.workspaceId);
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
        workspace: result.workspace,
      },
      { headers: auth.headers }
    );
  }

  return { POST };
}
