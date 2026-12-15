import { NextRequest, NextResponse } from 'next/server';
import {
  type AuthGuardDependencies,
  requireAuth,
} from '@/server/auth/auth-guard';
import type { UsersAuthProvider, UsersDataStore } from './types';
import { createProductionUsersAdapters } from './firestore-adapter';
import {
  accountDeletionRequestSchema,
  adminUserMutationSchema,
  adminUsersListQuerySchema,
  uidParamSchema,
  userActivityQuerySchema,
} from './validation';
import {
  getAuthenticatedUserProfile,
  updateAuthenticatedUserProfile,
} from './profile.service';
import {
  bootstrapInitialSuperAdmin,
  isAdminSystemRole,
  resolveAuthoritativeSystemRole,
} from './role.service';
import {
  executeAdminUserMutation,
  getUserDetailForAdmin,
  listUsersForAdmin,
} from './admin.service';
import { orchestrateAccountDeletion } from './deletion.service';
import { listUserActivity } from './activity.service';
import type { VfsContext } from '@/server/filesystem/types';
import { createProductionVfsAdapters } from '@/server/filesystem/firestore-adapter';

export interface UsersRouteDependencies {
  getStore?: () => UsersDataStore | null;
  getAuthProvider?: () => UsersAuthProvider | null;
  getVfsContext?: () => VfsContext | null;
  guardDeps?: AuthGuardDependencies;
  nowMs?: () => number;
  reauthMaxAgeSec?: number;
  env?: NodeJS.ProcessEnv;
}

function resolveVfsContext(deps: UsersRouteDependencies): VfsContext | null {
  if (deps.getVfsContext) return deps.getVfsContext();
  if (deps.getStore) return null; // preserve injected store isolation in legacy unit tests
  return createProductionVfsAdapters();
}

function resolveAdapters(deps: UsersRouteDependencies): {
  store: UsersDataStore | null;
  authProvider: UsersAuthProvider | null;
} {
  if (deps.getStore || deps.getAuthProvider) {
    const prod = createProductionUsersAdapters();
    return {
      store: deps.getStore ? deps.getStore() : prod.store,
      authProvider: deps.getAuthProvider ? deps.getAuthProvider() : prod.authProvider,
    };
  }
  return createProductionUsersAdapters();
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

async function resolveAdminActorOrForbid(
  store: UsersDataStore,
  uid: string,
  headers: Record<string, string>
): Promise<
  | { ok: true; actor: { uid: string; systemRole: 'ADMIN' | 'SUPER_ADMIN' } }
  | { ok: false; response: NextResponse }
> {
  const [role, profile] = await Promise.all([
    resolveAuthoritativeSystemRole(store, uid),
    store.getUserProfile(uid),
  ]);

  if (profile && profile.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'Forbidden: suspended or inactive accounts cannot perform administrative actions.',
          code: 'ACCOUNT_SUSPENDED',
        },
        { status: 403, headers }
      ),
    };
  }

  if (!isAdminSystemRole(role)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'Forbidden: administrator privileges are required.',
          code: 'ADMIN_ACCESS_REQUIRED',
        },
        { status: 403, headers }
      ),
    };
  }

  return {
    ok: true,
    actor: {
      uid,
      systemRole: role as 'ADMIN' | 'SUPER_ADMIN',
    },
  };
}

export function createProfileRouteHandlers(deps: UsersRouteDependencies = {}) {
  async function GET(req: NextRequest) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { store } = resolveAdapters(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const result = await getAuthenticatedUserProfile(store, auth.user);
    return NextResponse.json(
      {
        profile: result.profile,
        created: Boolean(result.created),
      },
      { headers: auth.headers }
    );
  }

  async function PATCH(req: NextRequest) {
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

    const { store } = resolveAdapters(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const result = await updateAuthenticatedUserProfile(store, auth.user, body);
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
        uid: result.profile.uid,
        profileVersion: result.profile.profileVersion,
        changedFields: result.changedFields ?? [],
        profile: result.profile,
      },
      { headers: auth.headers }
    );
  }

  return { GET, PATCH };
}

export function createAdminUsersRouteHandlers(deps: UsersRouteDependencies = {}) {
  async function GET(req: NextRequest) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { store } = resolveAdapters(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const adminCheck = await resolveAdminActorOrForbid(store, auth.user.uid, auth.headers);
    if (!adminCheck.ok) return adminCheck.response;

    const sp = req.nextUrl.searchParams;
    const parsedQuery = adminUsersListQuerySchema.safeParse({
      limit: sp.get('limit') ?? undefined,
      cursor: sp.get('cursor') ?? undefined,
      status: sp.get('status') ?? undefined,
      role: sp.get('role') ?? undefined,
      search: sp.get('search') ?? undefined,
    });

    if (!parsedQuery.success) {
      return NextResponse.json(
        {
          error: parsedQuery.error.issues[0]?.message ?? 'Invalid query parameters.',
          code: 'INVALID_QUERY',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const result = await listUsersForAdmin(store, adminCheck.actor, parsedQuery.data);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        users: result.page.items,
        pagination: {
          nextCursor: result.page.nextCursor,
          hasMore: result.page.hasMore,
          count: result.page.count,
          limit: parsedQuery.data.limit,
        },
      },
      { headers: auth.headers }
    );
  }

  return { GET };
}

export function createAdminUserDetailRouteHandlers(deps: UsersRouteDependencies = {}) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ uid: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { uid } = await context.params;
    const parsedUid = uidParamSchema.safeParse(uid);
    if (!parsedUid.success) {
      return NextResponse.json(
        { error: parsedUid.error.issues[0]?.message ?? 'Invalid target UID.', code: 'INVALID_UID' },
        { status: 400, headers: auth.headers }
      );
    }

    const { store } = resolveAdapters(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const adminCheck = await resolveAdminActorOrForbid(store, auth.user.uid, auth.headers);
    if (!adminCheck.ok) return adminCheck.response;

    const result = await getUserDetailForAdmin(store, adminCheck.actor, parsedUid.data);
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(result.detail, { headers: auth.headers });
  }

  async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ uid: string }> }
  ) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    const { uid } = await context.params;
    const parsedUid = uidParamSchema.safeParse(uid);
    if (!parsedUid.success) {
      return NextResponse.json(
        { error: parsedUid.error.issues[0]?.message ?? 'Invalid target UID.', code: 'INVALID_UID' },
        { status: 400, headers: auth.headers }
      );
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
        { status: 400, headers: auth.headers }
      );
    }

    const parsedMutation = adminUserMutationSchema.safeParse(body);
    if (!parsedMutation.success) {
      return NextResponse.json(
        {
          error: parsedMutation.error.issues[0]?.message ?? 'Invalid admin user mutation payload.',
          code: 'INVALID_MUTATION',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const { store, authProvider } = resolveAdapters(deps);
    if (!store || !authProvider) return adminStoreUnavailableResponse(auth.headers);

    const adminCheck = await resolveAdminActorOrForbid(store, auth.user.uid, auth.headers);
    if (!adminCheck.ok) return adminCheck.response;

    const result = await executeAdminUserMutation(store, authProvider, {
      actor: adminCheck.actor,
      targetUid: parsedUid.data,
      mutation: parsedMutation.data,
    });

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        updated: true,
        action: parsedMutation.data.action,
        ...result,
      },
      { headers: auth.headers }
    );
  }

  return { GET, PATCH };
}

export function createAccountDeletionRouteHandlers(deps: UsersRouteDependencies = {}) {
  async function GET(req: NextRequest) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { store } = resolveAdapters(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    const jobIdParam = req.nextUrl.searchParams.get('jobId')?.trim() || undefined;
    const requestedTargetUid = req.nextUrl.searchParams.get('targetUid')?.trim() || undefined;

    let targetUid = auth.user.uid;
    if (requestedTargetUid && requestedTargetUid !== auth.user.uid) {
      const parsedUid = uidParamSchema.safeParse(requestedTargetUid);
      if (!parsedUid.success) {
        return NextResponse.json(
          { error: 'Invalid targetUid parameter.', code: 'INVALID_UID' },
          { status: 400, headers: auth.headers }
        );
      }
      const adminCheck = await resolveAdminActorOrForbid(store, auth.user.uid, auth.headers);
      if (!adminCheck.ok) return adminCheck.response;
      targetUid = parsedUid.data;
    }

    if (jobIdParam) {
      const job = await store.getDeletionJob(jobIdParam);
      if (!job) {
        return NextResponse.json(
          { error: 'Deletion job not found.', code: 'DELETION_JOB_NOT_FOUND' },
          { status: 404, headers: auth.headers }
        );
      }
      if (job.targetUid !== auth.user.uid) {
        const adminCheck = await resolveAdminActorOrForbid(store, auth.user.uid, auth.headers);
        if (!adminCheck.ok) return adminCheck.response;
      }
      return NextResponse.json({ job }, { headers: auth.headers });
    }

    const latestJob = await store.getLatestDeletionJobForUser(targetUid);
    return NextResponse.json({ job: latestJob }, { headers: auth.headers });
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

    const parsed = accountDeletionRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: parsed.error.issues[0]?.message ?? 'Invalid account deletion payload.',
          code: 'INVALID_DELETION_PAYLOAD',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const { store, authProvider } = resolveAdapters(deps);
    if (!store || !authProvider) return adminStoreUnavailableResponse(auth.headers);

    const actorRole = await resolveAuthoritativeSystemRole(store, auth.user.uid);
    const result = await orchestrateAccountDeletion(store, authProvider, {
      actor: {
        uid: auth.user.uid,
        email: auth.user.email,
        systemRole: actorRole,
        authTime: auth.user.authTime,
      },
      targetUid: parsed.data.targetUid,
      confirmation: parsed.data.confirmation,
      reason: parsed.data.reason,
      retryJobId: parsed.data.retryJobId,
      nowMs: deps.nowMs?.(),
      reauthMaxAgeSec: deps.reauthMaxAgeSec,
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
        job: result.job,
        idempotentReplay: result.idempotentReplay,
      },
      { status, headers: auth.headers }
    );
  }

  return { GET, POST };
}

export function createAccountActivityRouteHandlers(deps: UsersRouteDependencies = {}) {
  async function GET(req: NextRequest) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const sp = req.nextUrl.searchParams;
    const parsedQuery = userActivityQuerySchema.safeParse({
      limit: sp.get('limit') ?? undefined,
      cursor: sp.get('cursor') ?? undefined,
      eventType: sp.get('eventType') ?? undefined,
      targetUid: sp.get('targetUid') ?? undefined,
    });

    if (!parsedQuery.success) {
      return NextResponse.json(
        {
          error: parsedQuery.error.issues[0]?.message ?? 'Invalid activity query parameters.',
          code: 'INVALID_QUERY',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const { store } = resolveAdapters(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    let targetUid = auth.user.uid;
    if (parsedQuery.data.targetUid && parsedQuery.data.targetUid !== auth.user.uid) {
      const adminCheck = await resolveAdminActorOrForbid(store, auth.user.uid, auth.headers);
      if (!adminCheck.ok) return adminCheck.response;
      targetUid = parsedQuery.data.targetUid;
    }

    const page = await listUserActivity(store, {
      targetUid,
      limit: parsedQuery.data.limit,
      cursor: parsedQuery.data.cursor,
      eventType: parsedQuery.data.eventType,
    });

    return NextResponse.json(
      {
        targetUid,
        activities: page.items,
        pagination: {
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          count: page.count,
          limit: parsedQuery.data.limit,
        },
      },
      { headers: auth.headers }
    );
  }

  return { GET };
}

/**
 * Explicit single-use server-side SUPER_ADMIN bootstrap endpoint (`POST /api/admin/bootstrap`).
 * Replaces hardcoded email bypasses in Firestore rules:
 * - Requires authenticated, verified email + CSRF/same-origin guard.
 * - Fails closed unless the caller matches `SUPER_ADMIN_BOOTSTRAP_UIDS` or verified
 *   `SUPER_ADMIN_BOOTSTRAP_EMAIL` AND zero active SUPER_ADMINs exist in `roleAssignments`.
 */
export function createAdminBootstrapRouteHandlers(deps: UsersRouteDependencies = {}) {
  async function POST(req: NextRequest) {
    const auth = await requireAuth(req, {
      requireCsrf: true,
      requireEmailVerified: true,
      deps: deps.guardDeps,
    });
    if (!auth.ok) return auth.response;

    let reason = 'Initial SUPER_ADMIN bootstrap';
    const contentType = req.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      try {
        const text = await req.text();
        if (text.trim()) {
          const parsed = JSON.parse(text) as { reason?: unknown };
          if (typeof parsed.reason === 'string' && parsed.reason.trim().length > 0) {
            reason = parsed.reason.trim().slice(0, 240);
          }
        }
      } catch {
        return NextResponse.json(
          { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
          { status: 400, headers: auth.headers }
        );
      }
    }

    const { store } = resolveAdapters(deps);
    if (!store) return adminStoreUnavailableResponse(auth.headers);

    // Ensure profile exists for first-time operator bootstrap before atomic role assignment
    await store.ensureUserProfile({
      uid: auth.user.uid,
      email: auth.user.email ?? '',
      displayName: auth.user.name || 'ORI V Administrator',
      photoURL: typeof auth.user.claims?.picture === 'string' ? auth.user.claims.picture : null,
      emailVerified: auth.user.emailVerified,
    });

    const result = await bootstrapInitialSuperAdmin(
      store,
      {
        targetUid: auth.user.uid,
        email: auth.user.email ?? '',
        emailVerified: auth.user.emailVerified,
        reason,
      },
      deps.env ?? process.env
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        bootstrapped: true,
        assignment: result.assignment,
        auditId: result.auditId,
      },
      { status: 201, headers: auth.headers }
    );
  }

  return { POST };
}

