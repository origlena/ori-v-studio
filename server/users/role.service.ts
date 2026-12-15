import type {
  RoleAssignmentRecord,
  SystemRole,
  UserProfileDocument,
  UsersDataStore,
} from './types';
import { recordUserActivity } from './activity.service';

export interface RoleAuthorizationActor {
  uid: string;
  systemRole: SystemRole;
}

export interface RoleChangeResult {
  ok: true;
  assignment: RoleAssignmentRecord;
  previousRole: SystemRole;
  auditId: string;
}

export interface RoleChangeError {
  ok: false;
  status: 400 | 403 | 404 | 409;
  code:
    | 'SELF_ROLE_CHANGE_FORBIDDEN'
    | 'INSUFFICIENT_ROLE_PRIVILEGE'
    | 'SUPER_ADMIN_PROTECTED'
    | 'LAST_SUPER_ADMIN_PROTECTED'
    | 'TARGET_NOT_FOUND'
    | 'ROLE_UNCHANGED';
  error: string;
}

const ROLE_WEIGHT: Record<SystemRole, number> = {
  USER: 1,
  ADMIN: 2,
  SUPER_ADMIN: 3,
};

export function isAdminSystemRole(role: SystemRole): boolean {
  return role === 'ADMIN' || role === 'SUPER_ADMIN';
}

export function isSuperAdminRole(role: SystemRole): boolean {
  return role === 'SUPER_ADMIN';
}

export function compareRoleRank(a: SystemRole, b: SystemRole): number {
  return ROLE_WEIGHT[a] - ROLE_WEIGHT[b];
}

/**
 * Checks whether an authenticated user matches the explicit server-side SUPER_ADMIN
 * bootstrap environment configuration. Never trusts client payloads or unverified emails.
 */
export function isConfiguredBootstrapSuperAdmin(
  identity: { uid: string; email?: string | null; emailVerified?: boolean },
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const uidList = (env.SUPER_ADMIN_BOOTSTRAP_UIDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (uidList.includes(identity.uid)) {
    return true;
  }

  const bootstrapEmail = (env.SUPER_ADMIN_BOOTSTRAP_EMAIL ?? '').trim().toLowerCase();
  if (
    bootstrapEmail &&
    identity.emailVerified === true &&
    typeof identity.email === 'string' &&
    identity.email.trim().toLowerCase() === bootstrapEmail
  ) {
    return true;
  }

  return false;
}

/**
 * Resolves authoritative system role from server storage (`roleAssignments` -> `users.systemRole`).
 * Legacy `accountRole === 'admin'` maps to `ADMIN` for backwards compatibility during migration.
 */
export async function resolveAuthoritativeSystemRole(
  store: UsersDataStore,
  uid: string,
  profile?: UserProfileDocument | null
): Promise<SystemRole> {
  const assignment = await store.getRoleAssignment(uid);
  if (assignment) {
    return assignment.role;
  }

  const resolvedProfile = profile ?? (await store.getUserProfile(uid));
  if (resolvedProfile) {
    if (
      resolvedProfile.systemRole === 'SUPER_ADMIN' ||
      resolvedProfile.systemRole === 'ADMIN' ||
      resolvedProfile.systemRole === 'USER'
    ) {
      return resolvedProfile.systemRole;
    }
    if (resolvedProfile.accountRole === 'admin') {
      return 'ADMIN';
    }
  }

  return 'USER';
}

/**
 * Validates role transition rules before any write occurs:
 * - Only SUPER_ADMIN may assign or revoke ADMIN / SUPER_ADMIN roles.
 * - No user may alter their own role (prevents self-escalation and self-lockout).
 * - ADMIN accounts cannot modify other ADMIN or SUPER_ADMIN accounts.
 */
export function validateRoleTransition(input: {
  actor: RoleAuthorizationActor;
  targetUid: string;
  currentTargetRole: SystemRole;
  requestedRole: SystemRole;
}): { allowed: true } | RoleChangeError {
  const { actor, targetUid, currentTargetRole, requestedRole } = input;

  if (actor.uid === targetUid) {
    return {
      ok: false,
      status: 403,
      code: 'SELF_ROLE_CHANGE_FORBIDDEN',
      error: 'Forbidden: administrators cannot modify their own system role.',
    };
  }

  if (!isAdminSystemRole(actor.systemRole)) {
    return {
      ok: false,
      status: 403,
      code: 'INSUFFICIENT_ROLE_PRIVILEGE',
      error: 'Forbidden: administrative privileges are required to assign roles.',
    };
  }

  // Only SUPER_ADMIN can manage ADMIN/SUPER_ADMIN roles or modify privileged accounts.
  if (actor.systemRole !== 'SUPER_ADMIN') {
    if (currentTargetRole === 'SUPER_ADMIN') {
      return {
        ok: false,
        status: 403,
        code: 'SUPER_ADMIN_PROTECTED',
        error: 'Forbidden: only a SUPER_ADMIN can modify a SUPER_ADMIN account.',
      };
    }

    if (
      currentTargetRole === 'ADMIN' ||
      requestedRole === 'ADMIN' ||
      requestedRole === 'SUPER_ADMIN'
    ) {
      return {
        ok: false,
        status: 403,
        code: 'INSUFFICIENT_ROLE_PRIVILEGE',
        error: 'Forbidden: only a SUPER_ADMIN may assign or revoke ADMIN or SUPER_ADMIN roles.',
      };
    }
  }

  if (currentTargetRole === requestedRole) {
    return {
      ok: false,
      status: 400,
      code: 'ROLE_UNCHANGED',
      error: `User already holds the ${requestedRole} role.`,
    };
  }

  return { allowed: true };
}

/**
 * Performs an atomic, audited role change with strict SUPER_ADMIN & last-SUPER_ADMIN protection.
 */
export async function assignUserRole(
  store: UsersDataStore,
  input: {
    actor: RoleAuthorizationActor;
    targetUid: string;
    newRole: SystemRole;
    reason: string;
  }
): Promise<RoleChangeResult | RoleChangeError> {
  const targetProfile = await store.getUserProfile(input.targetUid);
  if (!targetProfile) {
    return {
      ok: false,
      status: 404,
      code: 'TARGET_NOT_FOUND',
      error: 'Target user profile not found.',
    };
  }

  const currentTargetRole = await resolveAuthoritativeSystemRole(
    store,
    input.targetUid,
    targetProfile
  );

  const transition = validateRoleTransition({
    actor: input.actor,
    targetUid: input.targetUid,
    currentTargetRole,
    requestedRole: input.newRole,
  });

  if (!('allowed' in transition)) {
    return transition;
  }

  const writeResult = await store.assignRoleTransactional({
    targetUid: input.targetUid,
    newRole: input.newRole,
    actorUid: input.actor.uid,
    reason: input.reason,
  });

  if (!writeResult.ok) {
    if (writeResult.code === 'LAST_SUPER_ADMIN') {
      return {
        ok: false,
        status: 409,
        code: 'LAST_SUPER_ADMIN_PROTECTED',
        error: writeResult.message,
      };
    }
    if (writeResult.code === 'ALREADY_HAS_ROLE') {
      return {
        ok: false,
        status: 400,
        code: 'ROLE_UNCHANGED',
        error: writeResult.message,
      };
    }
    return {
      ok: false,
      status: 404,
      code: 'TARGET_NOT_FOUND',
      error: writeResult.message,
    };
  }

  const audit = await recordUserActivity(store, {
    eventType: 'ROLE_CHANGED',
    actorUid: input.actor.uid,
    targetUid: input.targetUid,
    actorRole: input.actor.systemRole,
    metadata: {
      previousRole: writeResult.previousRole,
      newRole: input.newRole,
      reason: input.reason,
    },
  });

  return {
    ok: true,
    assignment: writeResult.assignment,
    previousRole: writeResult.previousRole,
    auditId: audit.activityId,
  };
}

/**
 * Explicit administrator-controlled bootstrap procedure to provision the initial SUPER_ADMIN.
 * Fails closed unless:
 * 1) No active SUPER_ADMIN currently exists in `roleAssignments`, AND
 * 2) The target identity explicitly matches `SUPER_ADMIN_BOOTSTRAP_UIDS` or verified `SUPER_ADMIN_BOOTSTRAP_EMAIL`.
 */
export async function bootstrapInitialSuperAdmin(
  store: UsersDataStore,
  input: {
    targetUid: string;
    email: string;
    emailVerified: boolean;
    reason: string;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<
  | { ok: true; assignment: RoleAssignmentRecord; auditId: string }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string }
> {
  if (
    !isConfiguredBootstrapSuperAdmin(
      {
        uid: input.targetUid,
        email: input.email,
        emailVerified: input.emailVerified,
      },
      env
    )
  ) {
    return {
      ok: false,
      status: 403,
      code: 'BOOTSTRAP_NOT_AUTHORIZED',
      error: 'Forbidden: target user does not match server SUPER_ADMIN bootstrap configuration.',
    };
  }

  const existingSuperAdmins = await store.countSuperAdmins();
  if (existingSuperAdmins > 0) {
    return {
      ok: false,
      status: 409,
      code: 'SUPER_ADMIN_ALREADY_PROVISIONED',
      error: 'Conflict: at least one SUPER_ADMIN is already provisioned; use standard SUPER_ADMIN role assignment.',
    };
  }

  const writeResult = await store.assignRoleTransactional({
    targetUid: input.targetUid,
    newRole: 'SUPER_ADMIN',
    actorUid: 'system:bootstrap',
    reason: input.reason,
    bootstrap: true,
  });

  if (!writeResult.ok) {
    return {
      ok: false,
      status: writeResult.code === 'TARGET_NOT_FOUND' ? 404 : 409,
      code: writeResult.code,
      error: writeResult.message,
    };
  }

  const audit = await recordUserActivity(store, {
    eventType: 'SUPER_ADMIN_BOOTSTRAPPED',
    actorUid: 'system:bootstrap',
    targetUid: input.targetUid,
    actorRole: 'SUPER_ADMIN',
    metadata: {
      previousRole: writeResult.previousRole,
      newRole: 'SUPER_ADMIN',
      reason: input.reason,
    },
  });

  return {
    ok: true,
    assignment: writeResult.assignment,
    auditId: audit.activityId,
  };
}
