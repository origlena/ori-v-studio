import { randomBytes } from 'node:crypto';
import type {
  ProjectDocument,
  ProjectsDataStore,
  ProjectUpdatePatch,
} from '@/server/projects/types';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
} from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import { updateFileContent } from '@/server/filesystem/content.service';
import type {
  PersistenceActor,
  PersistenceDataStore,
  PersistencePaginatedResponse,
  ProjectConflictDocument,
} from './types';
import {
  findImmutablePersistenceFields,
  listConflictsQuerySchema,
  resolveConflictRequestSchema,
} from './validation';
import { createInitialSyncState } from './autosave.service';

export type ListConflictsOutcome =
  | {
      ok: true;
      page: PersistencePaginatedResponse<ProjectConflictDocument>;
      limit: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
    };

export type ResolveConflictOutcome =
  | {
      ok: true;
      conflict: ProjectConflictDocument;
      project: ProjectDocument;
      newContentRevisionId: string | null;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 500;
      code: string;
      error: string;
      currentVersion?: number;
    };

/**
 * Module F — Explicit Concurrency & Conflict Resolution Engine.
 *
 * Guarantees:
 * - Explicit resolution only (`ACCEPT_SERVER`, `ACCEPT_CLIENT`, `MANUAL_MERGE`).
 * - Strict `expectedVersion` verification prevents silent overwrites.
 * - `MANUAL_MERGE` requires explicit merged content (for file conflicts) and/or
 *   explicit merged metadata, and creates a NEW immutable Phase 05 content
 *   revision (`crev_<hex16>`) without ever overwriting source revisions.
 * - Full immutable audit trail in both `conflict.auditHistory` and `projectActivity`.
 */
export async function listProjectConflicts(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string,
  rawQuery: Record<string, unknown>
): Promise<ListConflictsOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = listConflictsQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CONFLICTS_QUERY',
      error: parsed.error.issues[0]?.message ?? 'Invalid conflicts list query.',
    };
  }

  const page = await persistenceStore.listConflictsByProject({
    projectId,
    status: parsed.data.status,
    limit: parsed.data.limit,
    cursor: parsed.data.cursor,
  });

  return {
    ok: true,
    page,
    limit: parsed.data.limit,
  };
}

export async function resolveProjectConflict(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  conflictId: string,
  rawBody: unknown,
  options?: { nowMs?: number }
): Promise<ResolveConflictOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const immutable = findImmutablePersistenceFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = resolveConflictRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CONFLICT_RESOLUTION',
      error: parsed.error.issues[0]?.message ?? 'Invalid conflict resolution payload.',
    };
  }

  const conflict = await persistenceStore.getConflictById(conflictId);
  if (!conflict || conflict.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'CONFLICT_NOT_FOUND',
      error: 'Conflict not found in this project.',
    };
  }

  if (conflict.status !== 'OPEN') {
    return {
      ok: false,
      status: 409,
      code: 'CONFLICT_ALREADY_RESOLVED',
      error: `Conflict "${conflictId}" is already ${conflict.status}.`,
    };
  }

  let project = access.project;
  const { strategy, expectedVersion, mergedContent, mergedContentEncoding, mergedMetadata, note } =
    parsed.data;

  // Verify caller observed the latest server version before resolving
  if (expectedVersion !== project.version) {
    return {
      ok: false,
      status: 409,
      code: 'CONFLICT_RESOLUTION_VERSION_STALE',
      error: `Cannot resolve conflict with stale expectedVersion v${expectedVersion}; current project version is v${project.version}.`,
      currentVersion: project.version,
    };
  }

  const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();
  let newContentRevisionId: string | null = null;

  if (strategy === 'ACCEPT_SERVER') {
    // Preserve authoritative server state untouched; clear conflict
  } else if (strategy === 'ACCEPT_CLIENT') {
    if (conflict.type === 'CONCURRENT_FILE_UPDATE' && conflict.fileId) {
      const clientContent = conflict.clientPayload.content;
      if (typeof clientContent !== 'string') {
        return {
          ok: false,
          status: 400,
          code: 'MISSING_CLIENT_FILE_CONTENT',
          error: 'Conflict record does not contain valid client file content to apply.',
        };
      }
      const existingFile = await vfsStore.getFileById(conflict.fileId);
      if (!existingFile || existingFile.projectId !== projectId) {
        return {
          ok: false,
          status: 404,
          code: 'FILE_NOT_FOUND',
          error: 'Conflicted file no longer exists in this project.',
        };
      }
      // Creates a NEW immutable Phase 05 content revision (never overwrites or deletes source revision!)
      const writeRes = await updateFileContent(
        projectsStore,
        vfsStore,
        storage,
        actor,
        projectId,
        conflict.fileId,
        {
          content: clientContent,
          contentEncoding:
            conflict.clientPayload.contentEncoding === 'base64' ? 'base64' : 'utf-8',
          expectedVersion: existingFile.version,
        },
        undefined,
        async () => true
      );
      if (!writeRes.ok) {
        return {
          ok: false,
          status: writeRes.status === 413 ? 409 : writeRes.status,
          code: writeRes.code,
          error: writeRes.error,
          currentVersion: writeRes.currentVersion,
        };
      }
      newContentRevisionId = writeRes.file.contentRevisionId;
    } else {
      const patchCandidate =
        (conflict.clientPayload.metadataPatch as ProjectUpdatePatch | undefined) ??
        (conflict.clientPayload as ProjectUpdatePatch);
      const safePatch = extractSafeMetadataPatch(patchCandidate);
      if (Object.keys(safePatch).length > 0) {
        const updateRes = await projectsStore.updateProjectTransactional({
          projectId,
          patch: safePatch,
          expectedVersion: project.version,
        });
        if (!updateRes.ok) {
          return {
            ok: false,
            status: updateRes.code === 'NOT_FOUND' ? 404 : 409,
            code: updateRes.code,
            error: updateRes.message,
            currentVersion: updateRes.currentVersion,
          };
        }
        project = updateRes.project;
      }
    }
  } else if (strategy === 'MANUAL_MERGE') {
    if (conflict.fileId) {
      if (typeof mergedContent !== 'string') {
        return {
          ok: false,
          status: 400,
          code: 'MERGED_CONTENT_REQUIRED',
          error: 'MANUAL_MERGE for a file conflict requires an explicit mergedContent string.',
        };
      }
      const existingFile = await vfsStore.getFileById(conflict.fileId);
      if (!existingFile || existingFile.projectId !== projectId) {
        return {
          ok: false,
          status: 404,
          code: 'FILE_NOT_FOUND',
          error: 'Conflicted file no longer exists in this project.',
        };
      }

      // Creates a NEW immutable content revision (`crev_<hex16>`) — source revisions preserved!
      const writeRes = await updateFileContent(
        projectsStore,
        vfsStore,
        storage,
        actor,
        projectId,
        conflict.fileId,
        {
          content: mergedContent,
          contentEncoding: mergedContentEncoding ?? existingFile.contentEncoding,
          expectedVersion: existingFile.version,
        },
        undefined,
        async () => true
      );
      if (!writeRes.ok) {
        return {
          ok: false,
          status: writeRes.status === 413 ? 409 : writeRes.status,
          code: writeRes.code,
          error: writeRes.error,
          currentVersion: writeRes.currentVersion,
        };
      }
      newContentRevisionId = writeRes.file.contentRevisionId;
    }

    if (mergedMetadata && Object.keys(mergedMetadata).length > 0) {
      const updateRes = await projectsStore.updateProjectTransactional({
        projectId,
        patch: mergedMetadata as ProjectUpdatePatch,
        expectedVersion: project.version,
      });
      if (!updateRes.ok) {
        return {
          ok: false,
          status: updateRes.code === 'NOT_FOUND' ? 404 : 409,
          code: updateRes.code,
          error: updateRes.message,
          currentVersion: updateRes.currentVersion,
        };
      }
      project = updateRes.project;
    }

    if (!conflict.fileId && (!mergedMetadata || Object.keys(mergedMetadata).length === 0)) {
      return {
        ok: false,
        status: 400,
        code: 'MANUAL_MERGE_RESULT_REQUIRED',
        error: 'MANUAL_MERGE requires an explicit mergedMetadata and/or mergedContent payload.',
      };
    }
  }

  const resolvedConflict: ProjectConflictDocument = {
    ...conflict,
    status: 'RESOLVED',
    resolutionStrategy: strategy,
    resolvedByUid: actor.uid,
    resolvedAt: nowIso,
    resolvedVersion: project.version,
    resolvedContentRevisionId: newContentRevisionId,
    auditHistory: [
      ...conflict.auditHistory,
      {
        action: 'RESOLVED',
        actorUid: actor.uid,
        strategy,
        note: note ?? `Resolved using ${strategy}.`,
        timestamp: nowIso,
      },
    ],
    updatedAt: nowIso,
  };

  await persistenceStore.updateConflict(resolvedConflict);

  // If no open conflicts remain, clear CONFLICT state on syncState
  const remainingOpen = await persistenceStore.listConflictsByProject({
    projectId,
    status: 'OPEN',
    limit: 5,
  });

  const existingSync =
    (await persistenceStore.getSyncState(projectId)) ??
    createInitialSyncState(project, nowIso);

  await persistenceStore.saveSyncState({
    ...existingSync,
    saveStatus:
      remainingOpen.count === 0 && existingSync.saveStatus === 'CONFLICT'
        ? 'SAVED'
        : existingSync.saveStatus,
    syncStatus:
      remainingOpen.count === 0 && existingSync.syncStatus === 'CONFLICT'
        ? 'SYNCED'
        : existingSync.syncStatus,
    serverVersion: project.version,
    localVersion:
      remainingOpen.count === 0 ? project.version : existingSync.localVersion,
    lastError: remainingOpen.count === 0 ? null : existingSync.lastError,
    updatedAt: nowIso,
  });

  await projectsStore.recordProjectActivity({
    activityId: `pact_${randomBytes(8).toString('hex')}`,
    projectId,
    ownerUid: project.ownerUid,
    actorUid: actor.uid,
    actorRole: actor.systemRole,
    eventType: 'PROJECT_CONFLICT_RESOLVED',
    metadata: {
      conflictId,
      strategy,
      resolvedVersion: project.version,
      newContentRevisionId,
    },
    createdAt: nowIso,
  });

  return {
    ok: true,
    conflict: resolvedConflict,
    project,
    newContentRevisionId,
  };
}

function extractSafeMetadataPatch(
  raw: Record<string, unknown> | ProjectUpdatePatch | undefined
): ProjectUpdatePatch {
  if (!raw || typeof raw !== 'object') return {};
  const allowedKeys = new Set<string>([
    'name',
    'description',
    'workspaceId',
    'projectType',
    'language',
    'framework',
    'board',
    'visibility',
    'tags',
    'libraries',
    'mainFile',
    'circuitNodes',
    'wires',
  ]);
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (allowedKeys.has(key) && value !== undefined) {
      patch[key] = value;
    }
  }
  return patch as ProjectUpdatePatch;
}
