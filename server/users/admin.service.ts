import type {
  AccountDeletionJob,
  AccountStatus,
  AdminUserSummary,
  PaginatedResponse,
  SystemRole,
  UserActivitySummary,
  UserProfileDocument,
  UsersAuthProvider,
  UsersDataStore,
} from './types';
import { getUserActivitySummary, recordUserActivity } from './activity.service';
import {
  type RoleAuthorizationActor,
  assignUserRole,
  isAdminSystemRole,
  resolveAuthoritativeSystemRole,
} from './role.service';

export interface AdminOperationError {
  ok: false;
  status: 400 | 403 | 404 | 409;
  code: string;
  error: string;
}

export interface AdminUserDetail {
  user: UserProfileDocument;
  activitySummary: UserActivitySummary;
  latestDeletionJob: AccountDeletionJob | null;
}

function assertAdminActor(actor: RoleAuthorizationActor): AdminOperationError | null {
  if (!isAdminSystemRole(actor.systemRole)) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_ACCESS_REQUIRED',
      error: 'Forbidden: administrator privileges are required.',
    };
  }
  return null;
}

export async function listUsersForAdmin(
  store: UsersDataStore,
  actor: RoleAuthorizationActor,
  query: {
    limit: number;
    cursor?: string;
    status?: AccountStatus;
    role?: SystemRole;
    search?: string;
  }
): Promise<{ ok: true; page: PaginatedResponse<AdminUserSummary> } | AdminOperationError> {
  const denied = assertAdminActor(actor);
  if (denied) return denied;

  const page = await store.listUsers({
    limit: Math.max(1, Math.min(50, Math.floor(query.limit))),
    cursor: query.cursor,
    status: query.status,
    role: query.role,
    search: query.search?.trim() || undefined,
  });

  return { ok: true, page };
}

export async function getUserDetailForAdmin(
  store: UsersDataStore,
  actor: RoleAuthorizationActor,
  targetUid: string
): Promise<{ ok: true; detail: AdminUserDetail } | AdminOperationError> {
  const denied = assertAdminActor(actor);
  if (denied) return denied;

  const profile = await store.getUserProfile(targetUid);
  if (!profile) {
    return {
      ok: false,
      status: 404,
      code: 'USER_NOT_FOUND',
      error: 'Target user not found.',
    };
  }

  const authoritativeRole = await resolveAuthoritativeSystemRole(store, targetUid, profile);
  const [activitySummary, latestDeletionJob] = await Promise.all([
    getUserActivitySummary(store, targetUid),
    store.getLatestDeletionJobForUser(targetUid),
  ]);

  return {
    ok: true,
    detail: {
      user: {
        ...profile,
        systemRole: authoritativeRole,
      },
      activitySummary,
      latestDeletionJob,
    },
  };
}

export async function suspendUserAccount(
  store: UsersDataStore,
  authProvider: UsersAuthProvider,
  input: {
    actor: RoleAuthorizationActor;
    targetUid: string;
    reason: string;
  }
): Promise<{ ok: true; user: UserProfileDocument; auditId: string } | AdminOperationError> {
  const denied = assertAdminActor(input.actor);
  if (denied) return denied;

  if (input.actor.uid === input.targetUid) {
    return {
      ok: false,
      status: 403,
      code: 'SELF_SUSPENSION_FORBIDDEN',
      error: 'Forbidden: administrators cannot suspend their own account.',
    };
  }

  const target = await store.getUserProfile(input.targetUid);
  if (!target) {
    return {
      ok: false,
      status: 404,
      code: 'USER_NOT_FOUND',
      error: 'Target user not found.',
    };
  }

  const targetRole = await resolveAuthoritativeSystemRole(store, input.targetUid, target);
  if (targetRole === 'SUPER_ADMIN' && input.actor.systemRole !== 'SUPER_ADMIN') {
    return {
      ok: false,
      status: 403,
      code: 'SUPER_ADMIN_PROTECTED',
      error: 'Forbidden: only a SUPER_ADMIN can suspend a SUPER_ADMIN account.',
    };
  }
  if (targetRole === 'ADMIN' && input.actor.systemRole !== 'SUPER_ADMIN') {
    return {
      ok: false,
      status: 403,
      code: 'INSUFFICIENT_ROLE_PRIVILEGE',
      error: 'Forbidden: only a SUPER_ADMIN can suspend an ADMIN account.',
    };
  }

  const txResult = await store.updateAccountStatusTransactional({
    targetUid: input.targetUid,
    newStatus: 'SUSPENDED',
    actorUid: input.actor.uid,
    reason: input.reason,
  });

  if (!txResult.ok) {
    return {
      ok: false,
      status:
        txResult.code === 'TARGET_NOT_FOUND'
          ? 404
          : txResult.code === 'LAST_SUPER_ADMIN'
            ? 409
            : 400,
      code:
        txResult.code === 'LAST_SUPER_ADMIN'
          ? 'LAST_SUPER_ADMIN_PROTECTED'
          : txResult.code,
      error: txResult.message,
    };
  }

  // Enforce immediate session invalidation & auth lockout on Firebase Auth
  await authProvider.setUserDisabled(input.targetUid, true);
  await authProvider.revokeRefreshTokens(input.targetUid);

  const audit = await recordUserActivity(store, {
    eventType: 'ACCOUNT_SUSPENDED',
    actorUid: input.actor.uid,
    targetUid: input.targetUid,
    actorRole: input.actor.systemRole,
    metadata: {
      previousStatus: txResult.previousStatus,
      newStatus: 'SUSPENDED',
      reason: input.reason,
    },
  });

  return {
    ok: true,
    user: txResult.profile,
    auditId: audit.activityId,
  };
}

export async function reactivateUserAccount(
  store: UsersDataStore,
  authProvider: UsersAuthProvider,
  input: {
    actor: RoleAuthorizationActor;
    targetUid: string;
    reason: string;
  }
): Promise<{ ok: true; user: UserProfileDocument; auditId: string } | AdminOperationError> {
  const denied = assertAdminActor(input.actor);
  if (denied) return denied;

  const target = await store.getUserProfile(input.targetUid);
  if (!target) {
    return {
      ok: false,
      status: 404,
      code: 'USER_NOT_FOUND',
      error: 'Target user not found.',
    };
  }

  const targetRole = await resolveAuthoritativeSystemRole(store, input.targetUid, target);
  if (
    (targetRole === 'ADMIN' || targetRole === 'SUPER_ADMIN') &&
    input.actor.systemRole !== 'SUPER_ADMIN'
  ) {
    return {
      ok: false,
      status: 403,
      code: 'INSUFFICIENT_ROLE_PRIVILEGE',
      error: 'Forbidden: only a SUPER_ADMIN can reactivate an ADMIN or SUPER_ADMIN account.',
    };
  }

  const txResult = await store.updateAccountStatusTransactional({
    targetUid: input.targetUid,
    newStatus: 'ACTIVE',
    actorUid: input.actor.uid,
    reason: input.reason,
  });

  if (!txResult.ok) {
    return {
      ok: false,
      status: txResult.code === 'TARGET_NOT_FOUND' ? 404 : 400,
      code: txResult.code,
      error: txResult.message,
    };
  }

  await authProvider.setUserDisabled(input.targetUid, false);

  const audit = await recordUserActivity(store, {
    eventType: 'ACCOUNT_REACTIVATED',
    actorUid: input.actor.uid,
    targetUid: input.targetUid,
    actorRole: input.actor.systemRole,
    metadata: {
      previousStatus: txResult.previousStatus,
      newStatus: 'ACTIVE',
      reason: input.reason,
    },
  });

  return {
    ok: true,
    user: txResult.profile,
    auditId: audit.activityId,
  };
}

export async function executeAdminUserMutation(
  store: UsersDataStore,
  authProvider: UsersAuthProvider,
  input: {
    actor: RoleAuthorizationActor;
    targetUid: string;
    mutation:
      | { action: 'ASSIGN_ROLE'; role: SystemRole; reason: string }
      | { action: 'SUSPEND'; reason: string }
      | { action: 'REACTIVATE'; reason: string };
  }
) {
  if (input.mutation.action === 'ASSIGN_ROLE') {
    return assignUserRole(store, {
      actor: input.actor,
      targetUid: input.targetUid,
      newRole: input.mutation.role,
      reason: input.mutation.reason,
    });
  }

  if (input.mutation.action === 'SUSPEND') {
    return suspendUserAccount(store, authProvider, {
      actor: input.actor,
      targetUid: input.targetUid,
      reason: input.mutation.reason,
    });
  }

  return reactivateUserAccount(store, authProvider, {
    actor: input.actor,
    targetUid: input.targetUid,
    reason: input.mutation.reason,
  });
}
