import { NextRequest } from 'next/server';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import { authenticateRequest } from '@/server/auth/auth-guard';

export interface BuildCallerIdentity {
  uid: string;
  isDemo: boolean;
  role?: string;
}

export type BuildAuthResolution =
  | { ok: true; caller: BuildCallerIdentity }
  | { ok: false; status: number; code: string; error: string };

/**
 * Resolves and verifies the caller for build API routes.
 * - Authenticated Firebase users are verified via unified Phase 01 auth guard with rate limiting enabled.
 * - Verifies ACTIVE user account status when Firestore Admin DB is available.
 * - Local Demo Mode preview requests (`x-ori-demo-session: 1` or query `demo=1` on downloads/streams)
 *   are strictly confined to `demo-user` and `demo-*` project IDs and can never access real user data.
 */
export async function resolveBuildCallerStrict(
  req: NextRequest,
  options?: { allowQueryDemoToken?: boolean }
): Promise<BuildAuthResolution> {
  const authResult = await authenticateRequest(req, {
    rateLimit: { enabled: true },
  });

  if (authResult.ok) {
    const db = getFirebaseAdminDb();
    if (db) {
      try {
        const userSnap = await db
          .collection(FIRESTORE_COLLECTIONS.USERS)
          .doc(authResult.user.uid)
          .get();
        if (userSnap.exists) {
          const userData = userSnap.data() as Record<string, unknown> | undefined;
          const accountStatus = String(userData?.accountStatus ?? 'ACTIVE').toUpperCase();
          if (accountStatus === 'SUSPENDED' || accountStatus === 'DISABLED' || accountStatus === 'DELETED') {
            return {
              ok: false,
              status: 403,
              code: 'ACCOUNT_INACTIVE',
              error: 'Account is not active and cannot access firmware compilation APIs.',
            };
          }
          return {
            ok: true,
            caller: {
              uid: authResult.user.uid,
              isDemo: false,
              role: typeof userData?.systemRole === 'string' ? userData.systemRole : undefined,
            },
          };
        }
      } catch {
        return {
          ok: false,
          status: 500,
          code: 'ACCOUNT_VERIFICATION_FAILED',
          error: 'Failed to verify user account status.',
        };
      }
    }

    return {
      ok: true,
      caller: { uid: authResult.user.uid, isDemo: false },
    };
  }

  if (authResult.status === 429) {
    return {
      ok: false,
      status: 429,
      code: 'RATE_LIMITED',
      error: authResult.error || 'Too many requests. Please slow down.',
    };
  }

  const demoHeader = req.headers.get('x-ori-demo-session');
  const demoQuery = options?.allowQueryDemoToken ? req.nextUrl.searchParams.get('demo') : null;
  if (demoHeader === '1' || demoQuery === '1') {
    return {
      ok: true,
      caller: { uid: 'demo-user', isDemo: true, role: 'DEMO' },
    };
  }

  return {
    ok: false,
    status: 401,
    code: 'UNAUTHORIZED',
    error: 'Unauthorized. Sign in with Firebase Authentication to access firmware compilation APIs.',
  };
}

/**
 * Backward-compatible wrapper returning BuildCallerIdentity | null.
 */
export async function resolveBuildCaller(
  req: NextRequest,
  options?: { allowQueryDemoToken?: boolean }
): Promise<BuildCallerIdentity | null> {
  const res = await resolveBuildCallerStrict(req, options);
  return res.ok ? res.caller : null;
}

/**
 * Verifies project & workspace ownership and ACTIVE lifecycle status before creating or reading builds.
 * Fails closed when Firestore Admin DB is unavailable in production for non-demo users.
 */
export async function verifyProjectOwnershipForBuild(
  caller: BuildCallerIdentity,
  projectId: string
): Promise<{ allowed: true } | { allowed: false; status: number; error: string }> {
  if (caller.isDemo) {
    if (!projectId.startsWith('demo-')) {
      return {
        allowed: false,
        status: 403,
        error:
          'Demo Mode builds are restricted to demo projects. Sign in with Firebase to compile personal projects.',
      };
    }
    return { allowed: true };
  }

  const db = getFirebaseAdminDb();
  if (!db) {
    // Fail closed in production when Firestore Admin cannot verify project ownership
    if (process.env.NODE_ENV === 'production') {
      return {
        allowed: false,
        status: 503,
        error: 'Project ownership verification service is unavailable.',
      };
    }
    return { allowed: true };
  }

  try {
    const snap = await db.collection(FIRESTORE_COLLECTIONS.PROJECTS).doc(projectId).get();
    if (!snap.exists) {
      return { allowed: false, status: 404, error: 'Project not found.' };
    }
    const data = snap.data() as Record<string, unknown> | undefined;
    const owner = data?.ownerUid ?? data?.ownerId;
    if (owner !== caller.uid) {
      return {
        allowed: false,
        status: 403,
        error: 'Forbidden: you do not own this project.',
      };
    }

    const projectStatus = String(data?.status ?? 'ACTIVE').toUpperCase();
    if (projectStatus === 'DELETED' || projectStatus === 'ARCHIVED') {
      return {
        allowed: false,
        status: 403,
        error: `Cannot compile firmware for a ${projectStatus.toLowerCase()} project.`,
      };
    }

    // Verify owning workspace is also active and owned by caller when linked
    const workspaceId = typeof data?.workspaceId === 'string' ? data.workspaceId : null;
    if (workspaceId) {
      const wsSnap = await db.collection(FIRESTORE_COLLECTIONS.WORKSPACES).doc(workspaceId).get();
      if (wsSnap.exists) {
        const wsData = wsSnap.data() as Record<string, unknown> | undefined;
        const wsOwner = wsData?.ownerUid ?? wsData?.ownerId;
        if (wsOwner && wsOwner !== caller.uid) {
          return {
            allowed: false,
            status: 403,
            error: 'Forbidden: you do not own the workspace containing this project.',
          };
        }
        const wsStatus = String(wsData?.status ?? 'ACTIVE').toUpperCase();
        if (wsStatus === 'DELETED' || wsStatus === 'ARCHIVED') {
          return {
            allowed: false,
            status: 403,
            error: `Cannot compile firmware inside a ${wsStatus.toLowerCase()} workspace.`,
          };
        }
      }
    }

    return { allowed: true };
  } catch {
    return { allowed: false, status: 500, error: 'Failed to verify project ownership.' };
  }
}
