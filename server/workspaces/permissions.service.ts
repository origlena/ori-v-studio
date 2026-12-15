import { isAdminSystemRole } from '@/server/users/role.service';
import type {
  WorkspaceActor,
  WorkspaceDocument,
  WorkspacePermission,
} from './types';

export type WorkspaceAction =
  | 'READ'
  | 'EDIT_METADATA'
  | 'EDIT_SETTINGS'
  | 'EDIT_LAYOUT'
  | 'ARCHIVE'
  | 'RESTORE'
  | 'DELETE';

export interface WorkspacePermissionCheck {
  allowed: boolean;
  effectivePermission: WorkspacePermission | null;
  status?: 403;
  code?: 'ACCOUNT_INACTIVE' | 'WORKSPACE_ACCESS_DENIED' | 'INSUFFICIENT_WORKSPACE_PERMISSION';
  error?: string;
}

const ACTION_ALLOWED_PERMISSIONS: Record<WorkspaceAction, readonly WorkspacePermission[]> = {
  READ: ['OWNER', 'EDIT', 'READ'],
  EDIT_METADATA: ['OWNER', 'EDIT'],
  EDIT_SETTINGS: ['OWNER', 'EDIT'],
  EDIT_LAYOUT: ['OWNER', 'EDIT'],
  // Lifecycle governance & permanent deletion are strictly OWNER-only
  ARCHIVE: ['OWNER'],
  RESTORE: ['OWNER'],
  DELETE: ['OWNER'],
};

/**
 * Resolves the authoritative workspace permission for a verified actor.
 *
 * Hierarchy:
 * 1. Inactive / suspended accounts have NO workspace permissions.
 * 2. `workspace.ownerUid === actor.uid` -> `OWNER`.
 * 3. Server-resolved explicit grant (`actor.explicitGrants[workspaceId]`) —
 *    strictly capped below `OWNER` so ownership can never be escalated via grants.
 * 4. Phase 02 global `ADMIN` / `SUPER_ADMIN` -> read-only `READ` support inspection.
 * 5. Everyone else -> `null` (complete cross-user isolation).
 *
 * NOTE: Multi-user workspace sharing is NOT implemented in Phase 03.
 */
export function resolveWorkspacePermission(
  actor: WorkspaceActor,
  workspace: Pick<WorkspaceDocument, 'workspaceId' | 'ownerUid'>
): WorkspacePermission | null {
  if (actor.accountStatus !== 'ACTIVE') {
    return null;
  }

  if (workspace.ownerUid === actor.uid) {
    return 'OWNER';
  }

  const explicit = actor.explicitGrants?.[workspace.workspaceId];
  if (explicit === 'EDIT' || explicit === 'READ') {
    return explicit;
  }

  if (isAdminSystemRole(actor.systemRole)) {
    return 'READ';
  }

  return null;
}

export function authorizeWorkspaceAction(
  actor: WorkspaceActor,
  workspace: Pick<WorkspaceDocument, 'workspaceId' | 'ownerUid'>,
  action: WorkspaceAction
): WorkspacePermissionCheck {
  if (actor.accountStatus !== 'ACTIVE') {
    return {
      allowed: false,
      effectivePermission: null,
      status: 403,
      code: 'ACCOUNT_INACTIVE',
      error: 'Forbidden: suspended or inactive accounts cannot access workspaces.',
    };
  }

  const effective = resolveWorkspacePermission(actor, workspace);
  if (!effective) {
    return {
      allowed: false,
      effectivePermission: null,
      status: 403,
      code: 'WORKSPACE_ACCESS_DENIED',
      error: 'Forbidden: you do not have access to this workspace.',
    };
  }

  if (!ACTION_ALLOWED_PERMISSIONS[action].includes(effective)) {
    return {
      allowed: false,
      effectivePermission: effective,
      status: 403,
      code: 'INSUFFICIENT_WORKSPACE_PERMISSION',
      error: `Forbidden: ${effective} permission does not allow ${action} on this workspace.`,
    };
  }

  return {
    allowed: true,
    effectivePermission: effective,
  };
}
