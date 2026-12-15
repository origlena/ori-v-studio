import { isAdminSystemRole } from '@/server/users/role.service';
import { authorizeWorkspaceAction } from '@/server/workspaces/permissions.service';
import type { WorkspaceActor, WorkspaceDocument } from '@/server/workspaces/types';
import type {
  ProjectAccessLevel,
  ProjectAction,
  ProjectActor,
  ProjectDocument,
  ProjectsDataStore,
} from './types';

export interface ProjectAuthorizationDecision {
  allowed: boolean;
  accessLevel: ProjectAccessLevel | null;
  status?: 403;
  code?: string;
  error?: string;
}

const ADMIN_READ_ACTIONS = new Set<ProjectAction>(['READ', 'LIST_REVISIONS']);

export function ensureActiveProjectActor(
  actor: ProjectActor
): { ok: true } | { ok: false; status: 403; code: string; error: string } {
  if (actor.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      status: 403,
      code: 'ACCOUNT_INACTIVE',
      error: `Account status ${actor.accountStatus} does not permit project access.`,
    };
  }
  return { ok: true };
}

export function resolveProjectAccessLevel(
  actor: ProjectActor,
  project: Pick<ProjectDocument, 'ownerUid' | 'ownerId'>
): ProjectAccessLevel | null {
  if (actor.accountStatus !== 'ACTIVE') {
    return null;
  }
  if (project.ownerUid === actor.uid && project.ownerId === actor.uid) {
    return 'OWNER';
  }
  if (isAdminSystemRole(actor.systemRole)) {
    return 'ADMIN_READ';
  }
  return null;
}

/**
 * Server-authoritative Phase 04 project access enforcement.
 * Reuses Phase 02 authoritative systemRole and active-account checks:
 * - Inactive/suspended accounts are blocked unconditionally.
 * - Project owners have full lifecycle permissions.
 * - ADMIN / SUPER_ADMIN have read-only inspection (`READ`, `LIST_REVISIONS`) only.
 * - Unrelated users are strictly isolated (`403 PROJECT_ACCESS_DENIED`).
 *   Public sharing and multi-user project collaboration are intentionally out of scope.
 */
export function authorizeProjectAction(
  actor: ProjectActor,
  project: Pick<ProjectDocument, 'ownerUid' | 'ownerId'>,
  action: ProjectAction
): ProjectAuthorizationDecision {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return {
      allowed: false,
      accessLevel: null,
      status: 403,
      code: activeCheck.code,
      error: activeCheck.error,
    };
  }

  const accessLevel = resolveProjectAccessLevel(actor, project);
  if (!accessLevel) {
    return {
      allowed: false,
      accessLevel: null,
      status: 403,
      code: 'PROJECT_ACCESS_DENIED',
      error: 'Forbidden: you do not have permission to access this project.',
    };
  }

  if (accessLevel === 'OWNER') {
    return { allowed: true, accessLevel };
  }

  // ADMIN_READ is strictly read-only
  if (ADMIN_READ_ACTIONS.has(action)) {
    return { allowed: true, accessLevel };
  }

  return {
    allowed: false,
    accessLevel,
    status: 403,
    code: 'INSUFFICIENT_PROJECT_PERMISSION',
    error: `Forbidden: administrators have read-only inspection access and cannot perform ${action} on another user's project.`,
  };
}

function toWorkspaceActor(actor: ProjectActor): WorkspaceActor {
  return {
    uid: actor.uid,
    email: actor.email,
    systemRole: actor.systemRole,
    accountStatus: actor.accountStatus,
  };
}

export type WorkspaceAssociationVerification =
  | { ok: true; workspace: WorkspaceDocument }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string };

/**
 * Integrates with Phase 03 Workspace Management authorization:
 * - For `ATTACH` (creating, moving, duplicating, forking, or rolling back into a workspace):
 *   requires the workspace to exist, be owned by `actor.uid`, and be `ACTIVE`.
 * - For `LIST` (filtering projects by workspaceId):
 *   requires workspace read permission (`OWNER` or admin inspection), allowing projects
 *   inside `ARCHIVED` workspaces to remain preserved and readable.
 */
export async function verifyWorkspaceAssociation(
  store: ProjectsDataStore,
  actor: ProjectActor,
  workspaceId: string,
  mode: 'ATTACH' | 'LIST'
): Promise<WorkspaceAssociationVerification> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return activeCheck;
  }

  const workspace = await store.getWorkspaceById(workspaceId);
  if (!workspace || workspace.workspaceStatus === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'WORKSPACE_NOT_FOUND',
      error: 'Referenced workspace was not found.',
    };
  }

  const wsActor = toWorkspaceActor(actor);
  const wsDecision = authorizeWorkspaceAction(
    wsActor,
    workspace,
    mode === 'ATTACH' ? 'EDIT_METADATA' : 'READ'
  );

  if (!wsDecision.allowed) {
    return {
      ok: false,
      status: 403,
      code: wsDecision.code ?? 'WORKSPACE_ACCESS_DENIED',
      error:
        wsDecision.error ??
        'Forbidden: you do not own or have access to the referenced workspace.',
    };
  }

  if (mode === 'ATTACH') {
    if (workspace.ownerUid !== actor.uid) {
      return {
        ok: false,
        status: 403,
        code: 'WORKSPACE_OWNERSHIP_REQUIRED',
        error: 'Forbidden: projects can only be attached to workspaces owned by the authenticated user.',
      };
    }

    if (workspace.workspaceStatus !== 'ACTIVE') {
      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_NOT_ACTIVE',
        error: `Cannot associate project with workspace in status ${workspace.workspaceStatus}. Restore the workspace first.`,
      };
    }
  }

  return { ok: true, workspace };
}
