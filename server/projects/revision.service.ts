import { randomUUID } from 'node:crypto';
import {
  MAX_REVISIONS_PER_PROJECT,
  type ProjectActor,
  type ProjectDocument,
  type ProjectPaginatedResponse,
  type ProjectRevisionRecord,
  type ProjectsDataStore,
} from './types';
import {
  authorizeProjectAction,
  ensureActiveProjectActor,
  verifyWorkspaceAssociation,
} from './permissions.service';
import {
  computeRevisionChecksum,
  containsUnsafeProjectContent,
  createRevisionRequestSchema,
  listRevisionsQuerySchema,
  rollbackProjectRequestSchema,
  verifyRevisionIntegrity,
} from './validation';
import { recordActivitySafe } from './project.service';

export type CreateRevisionResult =
  | {
      ok: true;
      revision: ProjectRevisionRecord;
      project: ProjectDocument;
      prunedRevisionIds: string[];
    }
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string };

/**
 * Module E — Project Revision History (Metadata-Level Snapshots).
 * Creates an immutable revision record with SHA-256 snapshot integrity hash,
 * monotonic revisionNumber, authorUid, and retention enforcement while preserving
 * the project's existing state intact.
 */
export async function createProjectRevision(
  store: ProjectsDataStore,
  actor: ProjectActor,
  projectId: string,
  rawBody: unknown,
  options: { retentionLimit?: number } = {}
): Promise<CreateRevisionResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) return activeCheck;

  const parsed = createRevisionRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REVISION_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid revision payload.',
    };
  }

  if (
    containsUnsafeProjectContent({
      label: parsed.data.label,
      notes: parsed.data.notes,
    })
  ) {
    return {
      ok: false,
      status: 400,
      code: 'UNSAFE_REVISION_METADATA',
      error: 'Revision label or notes contain disallowed executable content.',
    };
  }

  const existing = await store.getProjectById(projectId);
  if (!existing || existing.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Project not found.',
    };
  }

  const authz = authorizeProjectAction(actor, existing, 'CREATE_REVISION');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden: only the project owner can create revisions.',
    };
  }

  if (existing.status === 'PENDING_DELETION') {
    return {
      ok: false,
      status: 409,
      code: 'PROJECT_NOT_REVISABLE',
      error: 'Cannot create a revision while project is pending deletion.',
    };
  }

  const revisionId = `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const retentionLimit = Math.max(
    1,
    Math.min(MAX_REVISIONS_PER_PROJECT, options.retentionLimit ?? MAX_REVISIONS_PER_PROJECT)
  );
  const label = parsed.data.label ?? `Revision ${existing.latestRevisionNumber + 1}`;

  const txResult = await store.createRevisionTransactional({
    projectId,
    revisionId,
    authorUid: actor.uid,
    label,
    notes: parsed.data.notes,
    retentionLimit,
    computeHash: computeRevisionChecksum,
  });

  if (!txResult.ok) {
    return {
      ok: false,
      status: txResult.code === 'NOT_FOUND' ? 404 : 409,
      code: txResult.code,
      error: txResult.message,
    };
  }

  await recordActivitySafe(store, {
    projectId,
    ownerUid: txResult.project.ownerUid,
    actor,
    eventType: 'PROJECT_REVISION_CREATED',
    metadata: {
      revisionId: txResult.revision.revisionId,
      revisionNumber: txResult.revision.revisionNumber,
      projectVersionAtCapture: txResult.revision.projectVersionAtCapture,
      prunedCount: txResult.prunedRevisionIds.length,
    },
  });

  return {
    ok: true,
    revision: txResult.revision,
    project: txResult.project,
    prunedRevisionIds: txResult.prunedRevisionIds,
  };
}

export type ListRevisionsResult =
  | {
      ok: true;
      page: ProjectPaginatedResponse<ProjectRevisionRecord>;
      limit: number;
    }
  | { ok: false; status: 400 | 403 | 404; code: string; error: string };

export async function listProjectRevisions(
  store: ProjectsDataStore,
  actor: ProjectActor,
  projectId: string,
  rawQuery: Record<string, string | undefined>
): Promise<ListRevisionsResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) return activeCheck;

  const parsed = listRevisionsQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_QUERY_PARAMS',
      error: parsed.error.issues[0]?.message ?? 'Invalid revision list query.',
    };
  }

  const project = await store.getProjectById(projectId);
  if (!project || project.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Project not found.',
    };
  }

  const authz = authorizeProjectAction(actor, project, 'LIST_REVISIONS');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden.',
    };
  }

  const page = await store.listRevisions({
    projectId,
    limit: parsed.data.limit,
    cursor: parsed.data.cursor,
  });

  return {
    ok: true,
    page,
    limit: parsed.data.limit,
  };
}

export type GetRevisionResult =
  | {
      ok: true;
      revision: ProjectRevisionRecord;
      integrityValid: true;
    }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string };

export async function getProjectRevision(
  store: ProjectsDataStore,
  actor: ProjectActor,
  projectId: string,
  revisionId: string
): Promise<GetRevisionResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) return activeCheck;

  const project = await store.getProjectById(projectId);
  if (!project || project.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Project not found.',
    };
  }

  const authz = authorizeProjectAction(actor, project, 'LIST_REVISIONS');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden.',
    };
  }

  const revision = await store.getRevisionById(revisionId);
  if (!revision || revision.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'REVISION_NOT_FOUND',
      error: 'Project revision not found for this project.',
    };
  }

  if (!verifyRevisionIntegrity(revision)) {
    return {
      ok: false,
      status: 409,
      code: 'REVISION_INTEGRITY_FAILED',
      error: 'Revision snapshot failed integrity verification and cannot be trusted.',
    };
  }

  return {
    ok: true,
    revision,
    integrityValid: true,
  };
}

export type RollbackProjectResult =
  | {
      ok: true;
      project: ProjectDocument;
      rolledBackToRevisionId: string;
      rolledBackToRevisionNumber: number;
      previousVersion: number;
      restoredFields: string[];
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      currentVersion?: number;
    };

/**
 * Module F — Safe Project Metadata Rollback.
 * - Strictly owner-only.
 * - Requires `expectedVersion` to detect stale concurrent modifications (`409 PROJECT_VERSION_CONFLICT`).
 * - Verifies revision belongs to `projectId` and `actor.uid` AND passes SHA-256 integrity verification.
 * - Validates target workspace ownership if rollback restores a different `workspaceId`.
 * - Restores ONLY permitted metadata fields; preserves immutable `projectId`, `ownerUid`, `ownerId`,
 *   `createdAt`, `provenance`, and `status`.
 * - Increments `project.version` and creates an immutable `PROJECT_ROLLED_BACK` audit record.
 */
export async function rollbackProjectToRevision(
  store: ProjectsDataStore,
  actor: ProjectActor,
  projectId: string,
  rawBody: unknown
): Promise<RollbackProjectResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) return activeCheck;

  const parsed = rollbackProjectRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ROLLBACK_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid project rollback payload.',
    };
  }

  if (containsUnsafeProjectContent({ reason: parsed.data.reason })) {
    return {
      ok: false,
      status: 400,
      code: 'UNSAFE_ROLLBACK_METADATA',
      error: 'Rollback reason contains disallowed executable content.',
    };
  }

  const project = await store.getProjectById(projectId);
  if (!project || project.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Project not found.',
    };
  }

  const authz = authorizeProjectAction(actor, project, 'ROLLBACK');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden: only the project owner can roll back this project.',
    };
  }

  if (project.status !== 'ACTIVE') {
    return {
      ok: false,
      status: 409,
      code: 'PROJECT_NOT_ACTIVE',
      error: `Cannot roll back project while status is ${project.status}. Restore it first.`,
    };
  }

  const revision = await store.getRevisionById(parsed.data.revisionId);
  if (!revision || revision.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'REVISION_NOT_FOUND',
      error: 'Specified revision was not found for this project.',
    };
  }

  if (revision.ownerUid !== actor.uid) {
    return {
      ok: false,
      status: 403,
      code: 'REVISION_OWNERSHIP_MISMATCH',
      error: 'Forbidden: revision ownership does not match the authenticated project owner.',
    };
  }

  if (!verifyRevisionIntegrity(revision)) {
    return {
      ok: false,
      status: 409,
      code: 'REVISION_INTEGRITY_FAILED',
      error: 'Rollback aborted: target revision failed integrity checksum validation.',
    };
  }

  // If rollback re-associates the project with a different workspace, confirm it is still owned & ACTIVE
  if (
    revision.snapshot.workspaceId &&
    revision.snapshot.workspaceId !== project.workspaceId
  ) {
    const wsCheck = await verifyWorkspaceAssociation(
      store,
      actor,
      revision.snapshot.workspaceId,
      'ATTACH'
    );
    if (!wsCheck.ok) {
      return {
        ok: false,
        status: 409,
        code: 'ROLLBACK_WORKSPACE_UNAVAILABLE',
        error: `Rollback blocked: revision workspace (${revision.snapshot.workspaceId}) is unavailable or not active.`,
      };
    }
  }

  const txResult = await store.rollbackProjectTransactional({
    projectId,
    snapshot: revision.snapshot,
    expectedVersion: parsed.data.expectedVersion,
  });

  if (!txResult.ok) {
    if (txResult.code === 'VERSION_CONFLICT') {
      return {
        ok: false,
        status: 409,
        code: 'PROJECT_VERSION_CONFLICT',
        error: txResult.message,
        currentVersion: txResult.currentVersion,
      };
    }
    return {
      ok: false,
      status: txResult.code === 'NOT_FOUND' ? 404 : 409,
      code: txResult.code,
      error: txResult.message,
    };
  }

  await recordActivitySafe(store, {
    projectId,
    ownerUid: txResult.project.ownerUid,
    actor,
    eventType: 'PROJECT_ROLLED_BACK',
    metadata: {
      targetRevisionId: revision.revisionId,
      targetRevisionNumber: revision.revisionNumber,
      fromVersion: txResult.previousVersion,
      toVersion: txResult.project.version,
      restoredFields: txResult.restoredFields.join(','),
      reason: parsed.data.reason ?? null,
    },
  });

  return {
    ok: true,
    project: txResult.project,
    rolledBackToRevisionId: revision.revisionId,
    rolledBackToRevisionNumber: revision.revisionNumber,
    previousVersion: txResult.previousVersion,
    restoredFields: txResult.restoredFields,
  };
}
