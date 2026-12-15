import {
  type AuthGuardDependencies,
  type AuthenticatedUser,
  requireAuth,
} from '@/server/auth/auth-guard';
import type { RateLimitScope } from '@/server/auth/rate-limiter';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import type { ProjectDocument, ProjectsDataStore } from '@/server/projects/types';
import { createProductionUsersAdapters } from '@/server/users/firestore-adapter';
import { isAdminSystemRole, resolveAuthoritativeSystemRole } from '@/server/users/role.service';
import { authorizeWorkspaceAction } from '@/server/workspaces/permissions.service';
import type { WorkspaceActor, WorkspaceDocument } from '@/server/workspaces/types';
import type { TerminalActor, TerminalExecutionRecord } from '../types';

export interface TerminalAuthorizationFailure {
  ok: false;
  status: 403 | 404 | 409;
  code: string;
  error: string;
}

export interface TerminalProjectWorkspaceAuthorizationSuccess {
  ok: true;
  project: ProjectDocument;
  workspace: WorkspaceDocument | null;
}

export type TerminalProjectWorkspaceAuthorizationResult =
  | TerminalProjectWorkspaceAuthorizationSuccess
  | TerminalAuthorizationFailure;

export async function authenticateTerminalHttpRequest(
  request: Request,
  options: {
    requireCsrf?: boolean;
    rateLimitScope?: RateLimitScope;
    guardDeps?: AuthGuardDependencies;
  } = {}
) {
  return requireAuth(request, {
    requireCsrf: options.requireCsrf ?? false,
    checkRevoked: true,
    rateLimit: {
      enabled: true,
      scope: options.rateLimitScope ?? 'default',
    },
    deps: options.guardDeps,
  });
}

export async function resolveDefaultTerminalActor(
  authUser: AuthenticatedUser
): Promise<TerminalActor> {
  const { store: usersStore } = createProductionUsersAdapters();
  if (!usersStore) {
    return {
      uid: authUser.uid,
      email: authUser.email,
      name: authUser.name ?? authUser.email ?? 'User',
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
    name: profile?.displayName ?? authUser.name ?? authUser.email ?? 'User',
    systemRole: role,
    accountStatus: profile?.accountStatus ?? 'ACTIVE',
  };
}

function toWorkspaceActor(actor: TerminalActor): WorkspaceActor {
  return {
    uid: actor.uid,
    email: actor.email,
    systemRole: actor.systemRole,
    accountStatus: actor.accountStatus,
  };
}

/**
 * Authorizes terminal command execution inside a project + optional workspace:
 * - Active account required
 * - Project must exist and be `ACTIVE`
 * - Caller must be project OWNER (`authorizeProjectVfsAccess(..., 'WRITE')`)
 * - If project is linked to a workspace (`workspaceId != null`), verifies caller
 *   owns/can edit that workspace and the workspace is `ACTIVE`.
 */
export async function authorizeTerminalExecutionStart(
  projectsStore: ProjectsDataStore,
  actor: TerminalActor,
  projectId: string
): Promise<TerminalProjectWorkspaceAuthorizationResult> {
  const vfsAuth = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!vfsAuth.ok) {
    return vfsAuth;
  }

  let workspace: WorkspaceDocument | null = null;
  if (vfsAuth.project.workspaceId) {
    workspace = await projectsStore.getWorkspaceById(vfsAuth.project.workspaceId);
    if (!workspace || workspace.workspaceStatus === 'DELETED') {
      return {
        ok: false,
        status: 404,
        code: 'WORKSPACE_NOT_FOUND',
        error: 'Associated workspace was not found.',
      };
    }

    const wsDecision = authorizeWorkspaceAction(
      toWorkspaceActor(actor),
      workspace,
      'EDIT_METADATA'
    );
    if (!wsDecision.allowed) {
      return {
        ok: false,
        status: 403,
        code: wsDecision.code ?? 'WORKSPACE_ACCESS_DENIED',
        error:
          wsDecision.error ??
          'Forbidden: you do not have permission to execute commands in this workspace.',
      };
    }

    if (workspace.ownerUid !== actor.uid) {
      return {
        ok: false,
        status: 403,
        code: 'WORKSPACE_OWNERSHIP_REQUIRED',
        error: 'Forbidden: terminal execution requires workspace ownership.',
      };
    }

    if (workspace.workspaceStatus !== 'ACTIVE') {
      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_NOT_ACTIVE',
        error: `Cannot execute commands inside a workspace with status ${workspace.workspaceStatus}.`,
      };
    }
  }

  return {
    ok: true,
    project: vfsAuth.project,
    workspace,
  };
}

/**
 * Authorizes inspecting execution status, SSE stream, or execution history:
 * - Verifies caller has project READ access (`authorizeProjectVfsAccess(..., 'READ')`)
 * - Verifies execution ownership (`execution.userId === actor.uid`) or global admin inspection.
 */
export async function authorizeTerminalExecutionAccess(
  projectsStore: ProjectsDataStore,
  actor: TerminalActor,
  execution: Pick<TerminalExecutionRecord, 'executionId' | 'projectId' | 'userId'>,
  mode: 'READ' | 'CANCEL'
): Promise<TerminalProjectWorkspaceAuthorizationResult> {
  if (mode === 'CANCEL') {
    if (execution.userId !== actor.uid) {
      return {
        ok: false,
        status: 403,
        code: 'EXECUTION_ACCESS_DENIED',
        error: 'Forbidden: only the execution owner can cancel this process.',
      };
    }
    return authorizeTerminalExecutionStart(projectsStore, actor, execution.projectId);
  }

  const vfsRead = await authorizeProjectVfsAccess(
    projectsStore,
    actor,
    execution.projectId,
    'READ'
  );
  if (!vfsRead.ok) {
    return vfsRead;
  }

  if (execution.userId !== actor.uid && !isAdminSystemRole(actor.systemRole)) {
    return {
      ok: false,
      status: 403,
      code: 'EXECUTION_ACCESS_DENIED',
      error: 'Forbidden: you do not own this terminal execution.',
    };
  }

  const workspace = vfsRead.project.workspaceId
    ? await projectsStore.getWorkspaceById(vfsRead.project.workspaceId)
    : null;

  return {
    ok: true,
    project: vfsRead.project,
    workspace,
  };
}
