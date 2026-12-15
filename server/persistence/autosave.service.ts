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
import { assertSafeVfsStorageKey, computeSha256Hex } from '@/server/filesystem/path-utils';
import {
  DEFAULT_AUTOSAVE_POLICY,
  type PersistenceActor,
  type PersistenceDataStore,
  type ProjectConflictDocument,
  type ProjectSyncStateDocument,
  type SaveOperationRecord,
  type SaveStatus,
} from './types';
import {
  autosaveRequestSchema,
  findImmutablePersistenceFields,
  generateConflictId,
  generateSaveOperationId,
} from './validation';
import {
  acquirePersistenceJobLease,
  completePersistenceJob,
  enqueuePersistenceJob,
  failOrRetryPersistenceJob,
  recordJobCheckpoint,
} from './job-queue.service';
import { createProjectSnapshot } from './snapshot.service';

export type AutosaveOutcome =
  | {
      ok: true;
      saveStatus: SaveStatus;
      project: ProjectDocument;
      operation: SaveOperationRecord;
      syncState: ProjectSyncStateDocument;
      idempotentReplay: boolean;
      autoSnapshotId: string | null;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 500;
      code: string;
      error: string;
      saveStatus?: SaveStatus;
      currentVersion?: number;
      conflict?: ProjectConflictDocument;
      operation?: SaveOperationRecord;
    };

export type SaveStatusOutcome =
  | {
      ok: true;
      projectId: string;
      projectVersion: number;
      saveStatus: SaveStatus;
      lastSavedAt: string | null;
      lastSaveAttemptAt: string | null;
      pendingSaveOperationIds: string[];
      recentSaveOperations: SaveOperationRecord[];
      autosavePolicy: ProjectSyncStateDocument['autosavePolicy'];
      activeSnapshotId: string | null;
      lastError: string | null;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      code: string;
      error: string;
    };

export function createInitialSyncState(
  project: ProjectDocument,
  nowIso: string
): ProjectSyncStateDocument {
  return {
    projectId: project.projectId,
    ownerUid: project.ownerUid,
    saveStatus: 'SAVED',
    syncStatus: 'SYNCED',
    localVersion: project.version,
    serverVersion: project.version,
    activeSnapshotId: null,
    lastSavedAt: project.updatedAt,
    lastSyncedAt: project.updatedAt,
    lastSaveAttemptAt: null,
    lastSyncAttemptAt: null,
    saveCountSinceSnapshot: 0,
    autosavePolicy: { ...DEFAULT_AUTOSAVE_POLICY },
    pendingSaveOperationIds: [],
    pendingSyncOperationIds: [],
    appliedOperationIds: [],
    recentSaveOperations: [],
    failedOperations: [],
    syncHistory: [],
    retryCount: 0,
    lastError: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Module A — Durable Project Autosave Engine.
 *
 * Guarantees:
 * - Durable Firestore state (`projectSyncStates` + `projectPersistenceJobs`);
 *   never relies on an in-memory queue for authoritative save state.
 * - Idempotency via `idempotencyKey` prevents duplicate commits or revisions.
 * - Strict `expectedVersion` optimistic concurrency check; stale versions
 *   record an explicit `ProjectConflictDocument` and transition save status to
 *   `CONFLICT` (never silent overwrite).
 * - Validates every supplied file content revision reference against Phase 05
 *   `projectFiles` and Firebase Storage (blocks forged or cross-project Storage keys).
 * - Validates directory tree references against authoritative `projectDirectories`.
 * - A successful response guarantees every required mutation is committed.
 */
export async function executeProjectAutosave(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  rawBody: unknown,
  options?: { nowMs?: number; workerId?: string }
): Promise<AutosaveOutcome> {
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

  const parsed = autosaveRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AUTOSAVE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid autosave payload.',
    };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const project = access.project;

  let syncState =
    (await persistenceStore.getSyncState(projectId)) ??
    createInitialSyncState(project, nowIso);

  // Merge updated autosave policy if supplied
  if (parsed.data.autosavePolicy) {
    syncState = {
      ...syncState,
      autosavePolicy: {
        ...syncState.autosavePolicy,
        ...parsed.data.autosavePolicy,
      },
    };
  }

  // Respect disabled autosave policy for background AUTOSAVE mode (MANUAL save always permitted)
  if (parsed.data.mode === 'AUTOSAVE' && !syncState.autosavePolicy.enabled) {
    return {
      ok: false,
      status: 409,
      code: 'AUTOSAVE_DISABLED',
      error: 'Automatic saving is disabled by the project autosave policy. Use mode: "MANUAL".',
      saveStatus: syncState.saveStatus,
      currentVersion: project.version,
    };
  }

  // 1. Idempotency check (never create duplicate commits or revisions)
  if (parsed.data.idempotencyKey) {
    const existingOp = syncState.recentSaveOperations.find(
      (op) => op.idempotencyKey === parsed.data.idempotencyKey && op.status === 'SAVED'
    );
    if (existingOp) {
      const latestProject = (await projectsStore.getProjectById(projectId)) ?? project;
      return {
        ok: true,
        saveStatus: 'SAVED',
        project: latestProject,
        operation: existingOp,
        syncState,
        idempotentReplay: true,
        autoSnapshotId: null,
      };
    }
  }

  const operationId = parsed.data.retryOperationId ?? generateSaveOperationId();
  const priorAttempt = parsed.data.retryOperationId
    ? syncState.recentSaveOperations.find((op) => op.operationId === parsed.data.retryOperationId)
    : undefined;

  // 2. Durable job enqueue & lease acquisition
  const { job } = await enqueuePersistenceJob(persistenceStore, {
    projectId,
    ownerUid: project.ownerUid,
    requestedByUid: actor.uid,
    jobType: 'AUTOSAVE',
    idempotencyKey: parsed.data.idempotencyKey
      ? `autosave:${parsed.data.idempotencyKey}`
      : `autosave:${operationId}:a${(priorAttempt?.attempts ?? 0) + 1}`,
    payload: {
      operationId,
      mode: parsed.data.mode,
      expectedVersion: parsed.data.expectedVersion,
    },
    nowMs,
  });

  const workerId = options?.workerId ?? `autosave-worker-${randomBytes(4).toString('hex')}`;
  const leaseRes = await acquirePersistenceJobLease(persistenceStore, {
    jobId: job.jobId,
    workerId,
    nowMs,
  });
  if (!leaseRes.ok) {
    return {
      ok: false,
      status: 409,
      code: 'AUTOSAVE_IN_PROGRESS',
      error: leaseRes.message,
      saveStatus: 'SAVING',
      currentVersion: project.version,
    };
  }
  const leaseToken = leaseRes.leaseToken;

  const operation: SaveOperationRecord = {
    operationId,
    idempotencyKey: parsed.data.idempotencyKey ?? null,
    mode: parsed.data.mode,
    status: 'SAVING',
    expectedVersion: parsed.data.expectedVersion,
    committedVersion: null,
    changedFields: [],
    verifiedFileCount: 0,
    verifiedDirectoryCount: 0,
    attempts: (priorAttempt?.attempts ?? 0) + 1,
    jobId: job.jobId,
    conflictId: null,
    errorCode: null,
    errorMessage: null,
    createdAt: priorAttempt?.createdAt ?? nowIso,
    updatedAt: nowIso,
    completedAt: null,
  };

  // Mark durable state as SAVING + track pending operation
  syncState = await persistenceStore.saveSyncState({
    ...syncState,
    saveStatus: 'SAVING',
    lastSaveAttemptAt: nowIso,
    pendingSaveOperationIds: Array.from(
      new Set([...syncState.pendingSaveOperationIds, operationId])
    ).slice(-syncState.autosavePolicy.maxPendingOperations),
    recentSaveOperations: [
      operation,
      ...syncState.recentSaveOperations.filter((op) => op.operationId !== operationId),
    ].slice(0, 30),
    updatedAt: nowIso,
  });

  try {
    // 3. Validate expected project version BEFORE committing any change
    if (parsed.data.expectedVersion !== project.version) {
      const conflictId = generateConflictId();
      const conflict: ProjectConflictDocument = {
        conflictId,
        projectId,
        ownerUid: project.ownerUid,
        type: 'STALE_PROJECT_VERSION',
        status: 'OPEN',
        expectedVersion: parsed.data.expectedVersion,
        actualServerVersion: project.version,
        fileId: null,
        filePath: null,
        operationId,
        snapshotId: null,
        clientPayload: {
          mode: parsed.data.mode,
          metadataPatch: parsed.data.metadataPatch ?? {},
        },
        serverPayload: {
          version: project.version,
          name: project.name,
          description: project.description,
          updatedAt: project.updatedAt,
        },
        diffSummary: null,
        resolutionStrategy: null,
        resolvedByUid: null,
        resolvedAt: null,
        resolvedVersion: null,
        resolvedContentRevisionId: null,
        auditHistory: [
          {
            action: 'DETECTED',
            actorUid: actor.uid,
            note: `Autosave rejected: expected v${parsed.data.expectedVersion}, server is v${project.version}.`,
            timestamp: nowIso,
          },
        ],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await persistenceStore.createConflict(conflict);

      operation.status = 'CONFLICT';
      operation.conflictId = conflictId;
      operation.errorCode = 'PROJECT_VERSION_CONFLICT';
      operation.errorMessage = `Expected project v${parsed.data.expectedVersion}, current server version is v${project.version}.`;
      operation.updatedAt = nowIso;

      await persistenceStore.saveSyncState({
        ...syncState,
        saveStatus: 'CONFLICT',
        serverVersion: project.version,
        pendingSaveOperationIds: syncState.pendingSaveOperationIds.filter(
          (id) => id !== operationId
        ),
        recentSaveOperations: [
          operation,
          ...syncState.recentSaveOperations.filter((op) => op.operationId !== operationId),
        ].slice(0, 30),
        lastError: operation.errorMessage,
        updatedAt: nowIso,
      });

      await failOrRetryPersistenceJob(persistenceStore, {
        jobId: job.jobId,
        workerId,
        leaseToken,
        code: 'PROJECT_VERSION_CONFLICT',
        message: operation.errorMessage,
        step: 'verify_expected_version',
        retryable: false,
        nowMs,
      });

      await projectsStore.recordProjectActivity({
        activityId: `pact_${randomBytes(8).toString('hex')}`,
        projectId,
        ownerUid: project.ownerUid,
        actorUid: actor.uid,
        actorRole: actor.systemRole,
        eventType: 'PROJECT_CONFLICT_DETECTED',
        metadata: {
          conflictId,
          conflictType: 'STALE_PROJECT_VERSION',
          expectedVersion: parsed.data.expectedVersion,
          serverVersion: project.version,
        },
        createdAt: nowIso,
      });

      return {
        ok: false,
        status: 409,
        code: 'PROJECT_VERSION_CONFLICT',
        error: operation.errorMessage,
        saveStatus: 'CONFLICT',
        currentVersion: project.version,
        conflict,
        operation,
      };
    }

    // 4. Verify referenced VFS file content revisions & Storage integrity (blocks forged/foreign refs)
    const fileRefs = parsed.data.fileRevisionRefs ?? [];
    for (const ref of fileRefs) {
      try {
        assertSafeVfsStorageKey(ref.storageKey, projectId);
      } catch (err) {
        throw new AutosaveValidationError(
          400,
          'INVALID_STORAGE_KEY',
          err instanceof Error ? err.message : 'Invalid or foreign storage key.'
        );
      }
      const fileDoc = await vfsStore.getFileById(ref.fileId);
      if (!fileDoc || fileDoc.projectId !== projectId) {
        throw new AutosaveValidationError(
          404,
          'FILE_REFERENCE_NOT_FOUND',
          `Referenced file "${ref.fileId}" does not exist in project "${projectId}".`
        );
      }
      if (
        fileDoc.contentRevisionId !== ref.contentRevisionId ||
        fileDoc.storageKey !== ref.storageKey ||
        fileDoc.contentHash !== ref.contentHash
      ) {
        throw new AutosaveValidationError(
          409,
          'FILE_REVISION_MISMATCH',
          `File "${ref.fileId}" revision mismatch: expected ${ref.contentRevisionId}, authoritative VFS is ${fileDoc.contentRevisionId}.`
        );
      }
      const storedObj = await storage.getObject({
        projectId,
        storageKey: ref.storageKey,
      });
      if (!storedObj) {
        throw new AutosaveValidationError(
          409,
          'FILE_CONTENT_MISSING',
          `Storage object for file "${ref.fileId}" (${ref.storageKey}) is missing.`
        );
      }
      if (computeSha256Hex(storedObj.content) !== ref.contentHash) {
        throw new AutosaveValidationError(
          409,
          'FILE_HASH_MISMATCH',
          `Storage content for file "${ref.fileId}" failed SHA-256 verification.`
        );
      }
    }
    operation.verifiedFileCount = fileRefs.length;

    // 5. Verify referenced VFS directory hierarchy state
    const dirRefs = parsed.data.directoryTreeRefs ?? [];
    for (const dref of dirRefs) {
      const dirDoc = await vfsStore.getDirectoryById(dref.directoryId);
      if (!dirDoc || dirDoc.projectId !== projectId) {
        throw new AutosaveValidationError(
          404,
          'DIRECTORY_REFERENCE_NOT_FOUND',
          `Referenced directory "${dref.directoryId}" does not exist in project "${projectId}".`
        );
      }
      if (dirDoc.parentDirectoryId !== dref.parentDirectoryId || dirDoc.version !== dref.version) {
        throw new AutosaveValidationError(
          409,
          'DIRECTORY_STATE_MISMATCH',
          `Directory "${dref.directoryId}" tree state drifted from server v${dirDoc.version}.`
        );
      }
    }
    operation.verifiedDirectoryCount = dirRefs.length;

    await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step: 'verified_references',
      detail: {
        verifiedFiles: fileRefs.length,
        verifiedDirectories: dirRefs.length,
      },
      nowMs,
    });

    // 6. Commit metadata changes transactionally via Phase 04 store (preserving ownership & optimistic lock)
    let committedProject = project;
    let changedFields: string[] = [];

    if (parsed.data.metadataPatch && Object.keys(parsed.data.metadataPatch).length > 0) {
      const patch = parsed.data.metadataPatch as ProjectUpdatePatch;
      const updateRes = await projectsStore.updateProjectTransactional({
        projectId,
        patch,
        expectedVersion: parsed.data.expectedVersion,
      });

      if (!updateRes.ok) {
        if (updateRes.code === 'VERSION_CONFLICT') {
          throw new AutosaveValidationError(
            409,
            'PROJECT_VERSION_CONFLICT',
            updateRes.message,
            updateRes.currentVersion
          );
        }
        throw new AutosaveValidationError(
          updateRes.code === 'NOT_FOUND' ? 404 : 409,
          updateRes.code,
          updateRes.message
        );
      }

      committedProject = updateRes.project;
      changedFields = updateRes.changedFields;
    }

    const completedAt = new Date(options?.nowMs ?? Date.now()).toISOString();
    operation.status = 'SAVED';
    operation.committedVersion = committedProject.version;
    operation.changedFields = changedFields;
    operation.updatedAt = completedAt;
    operation.completedAt = completedAt;

    const nextSaveCount = syncState.saveCountSinceSnapshot + 1;
    let autoSnapshotId: string | null = null;
    if (
      syncState.autosavePolicy.createSnapshotEveryNSaves > 0 &&
      nextSaveCount >= syncState.autosavePolicy.createSnapshotEveryNSaves
    ) {
      const snapRes = await createProjectSnapshot(
        persistenceStore,
        projectsStore,
        vfsStore,
        storage,
        actor,
        projectId,
        { label: `Autosave Checkpoint v${committedProject.version}` },
        {
          triggerOverride: 'AUTOSAVE',
          idempotencyKeyOverride: `autosnap:${operationId}`,
          nowMs: options?.nowMs,
        }
      );
      if (snapRes.ok) {
        autoSnapshotId = snapRes.snapshot.snapshotId;
      }
    }

    syncState = await persistenceStore.saveSyncState({
      ...syncState,
      saveStatus: 'SAVED',
      localVersion: committedProject.version,
      serverVersion: committedProject.version,
      lastSavedAt: completedAt,
      saveCountSinceSnapshot: autoSnapshotId ? 0 : nextSaveCount,
      activeSnapshotId: autoSnapshotId ?? syncState.activeSnapshotId,
      pendingSaveOperationIds: syncState.pendingSaveOperationIds.filter(
        (id) => id !== operationId
      ),
      recentSaveOperations: [
        operation,
        ...syncState.recentSaveOperations.filter((op) => op.operationId !== operationId),
      ].slice(0, 30),
      lastError: null,
      updatedAt: completedAt,
    });

    await completePersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      result: {
        operationId,
        committedVersion: committedProject.version,
        changedFields,
        verifiedFiles: fileRefs.length,
        verifiedDirectories: dirRefs.length,
        autoSnapshotId,
      },
      nowMs: options?.nowMs,
    });

    await projectsStore.recordProjectActivity({
      activityId: `pact_${randomBytes(8).toString('hex')}`,
      projectId,
      ownerUid: committedProject.ownerUid,
      actorUid: actor.uid,
      actorRole: actor.systemRole,
      eventType: 'PROJECT_AUTOSAVED',
      metadata: {
        operationId,
        mode: parsed.data.mode,
        committedVersion: committedProject.version,
        changedFieldsCount: changedFields.length,
        verifiedFiles: fileRefs.length,
        verifiedDirectories: dirRefs.length,
      },
      createdAt: completedAt,
    });

    return {
      ok: true,
      saveStatus: 'SAVED',
      project: committedProject,
      operation,
      syncState,
      idempotentReplay: false,
      autoSnapshotId,
    };
  } catch (err) {
    const status = err instanceof AutosaveValidationError ? err.status : 500;
    const code = err instanceof AutosaveValidationError ? err.code : 'AUTOSAVE_FAILED';
    const message = err instanceof Error ? err.message : 'Autosave operation failed.';
    const currentVersion =
      err instanceof AutosaveValidationError ? err.currentVersion : project.version;
    const failedAt = new Date(options?.nowMs ?? Date.now()).toISOString();

    const failedStatus: SaveStatus =
      code === 'PROJECT_VERSION_CONFLICT' ? 'CONFLICT' : 'FAILED';

    operation.status = failedStatus;
    operation.errorCode = code;
    operation.errorMessage = message.slice(0, 300);
    operation.updatedAt = failedAt;

    await persistenceStore.saveSyncState({
      ...syncState,
      saveStatus: failedStatus,
      pendingSaveOperationIds: syncState.pendingSaveOperationIds.filter(
        (id) => id !== operationId
      ),
      recentSaveOperations: [
        operation,
        ...syncState.recentSaveOperations.filter((op) => op.operationId !== operationId),
      ].slice(0, 30),
      retryCount: syncState.retryCount + 1,
      lastError: operation.errorMessage,
      updatedAt: failedAt,
    });

    await failOrRetryPersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      code,
      message,
      step: 'commit_autosave',
      retryable: status >= 500,
      nowMs: options?.nowMs,
    });

    return {
      ok: false,
      status,
      code,
      error: message,
      saveStatus: failedStatus,
      currentVersion,
      operation,
    };
  }
}

class AutosaveValidationError extends Error {
  status: 400 | 403 | 404 | 409 | 500;
  code: string;
  currentVersion?: number;

  constructor(
    status: 400 | 403 | 404 | 409 | 500,
    code: string,
    message: string,
    currentVersion?: number
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.currentVersion = currentVersion;
  }
}

export async function getProjectSaveStatus(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string
): Promise<SaveStatusOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const project = access.project;
  const nowIso = new Date().toISOString();
  const syncState =
    (await persistenceStore.getSyncState(projectId)) ??
    createInitialSyncState(project, nowIso);

  return {
    ok: true,
    projectId: project.projectId,
    projectVersion: project.version,
    saveStatus: syncState.saveStatus,
    lastSavedAt: syncState.lastSavedAt,
    lastSaveAttemptAt: syncState.lastSaveAttemptAt,
    pendingSaveOperationIds: syncState.pendingSaveOperationIds,
    recentSaveOperations: syncState.recentSaveOperations,
    autosavePolicy: syncState.autosavePolicy,
    activeSnapshotId: syncState.activeSnapshotId,
    lastError: syncState.lastError,
  };
}
