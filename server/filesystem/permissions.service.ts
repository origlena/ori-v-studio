import type {
  ProjectAccessLevel,
  ProjectDocument,
  ProjectsDataStore,
} from '@/server/projects/types';
import {
  authorizeProjectAction,
  ensureActiveProjectActor,
} from '@/server/projects/permissions.service';
import type { VfsActor } from './types';

export type VfsAccessMode = 'READ' | 'WRITE';

export type VfsProjectAccessOutcome =
  | {
      ok: true;
      project: ProjectDocument;
      accessLevel: ProjectAccessLevel;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      code: string;
      error: string;
    };

/**
 * Enforces strict project isolation and Phase 01–04 authorization rules for all
 * Virtual File System operations:
 * - Active account check (suspended/disabled/deleted accounts rejected).
 * - Project existence check (deleted projects return 404).
 * - READ: Project OWNER or ADMIN/SUPER_ADMIN read-only inspection.
 * - WRITE: Strictly Project OWNER only; project must be ACTIVE (not ARCHIVED
 *   or PENDING_DELETION).
 * - Unrelated users receive 403 PROJECT_ACCESS_DENIED.
 */
export async function authorizeProjectVfsAccess(
  projectsStore: ProjectsDataStore,
  actor: VfsActor,
  projectId: string,
  mode: VfsAccessMode
): Promise<VfsProjectAccessOutcome> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return activeCheck;
  }

  const project = await projectsStore.getProjectById(projectId);
  if (!project || project.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Project not found.',
    };
  }

  const action = mode === 'READ' ? 'READ' : 'UPDATE';
  const authz = authorizeProjectAction(actor, project, action);
  if (!authz.allowed || !authz.accessLevel) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden: you do not have permission to access this project filesystem.',
    };
  }

  if (mode === 'WRITE') {
    if (project.status === 'ARCHIVED') {
      return {
        ok: false,
        status: 409,
        code: 'PROJECT_ARCHIVED',
        error: 'Cannot modify files in an archived project. Restore the project first.',
      };
    }
    if (project.status === 'PENDING_DELETION') {
      return {
        ok: false,
        status: 409,
        code: 'PROJECT_PENDING_DELETION',
        error: 'Cannot modify files in a project pending deletion.',
      };
    }
  }

  return {
    ok: true,
    project,
    accessLevel: authz.accessLevel,
  };
}
