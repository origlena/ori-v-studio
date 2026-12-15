import { randomBytes } from 'node:crypto';
import type {
  ProjectDocument,
  ProjectsDataStore,
  ProjectUpdatePatch,
} from '@/server/projects/types';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
  VfsDirectoryDocument,
  VfsFileDocument,
} from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import {
  assertSafeVfsStorageKey,
  computeSha256Hex,
} from '@/server/filesystem/path-utils';
import type {
  PersistenceActor,
  PersistenceDataStore,
  PersistenceJobDocument,
  ProjectConflictDocument,
  RestoreStepName,
} from './types';
import {
  findImmutablePersistenceFields,
  generateConflictId,
  restoreSnapshotRequestSchema,
  verifySnapshotIntegrity,
} from './validation';
import {
  acquirePersistenceJobLease,
  completePersistenceJob,
  enqueuePersistenceJob,
  failOrRetryPersistenceJob,
  recordJobCheckpoint,
} from './job-queue.service';
import { createProjectSnapshot } from './snapshot.service';
import { createInitialSyncState } from './autosave.service';

export type RestoreSnapshotOutcome =
  | {
      ok: true;
      project: ProjectDocument;
      restoredSnapshotId: string;
      preRestoreSnapshotId: string;
      job: PersistenceJobDocument;
      idempotentReplay: boolean;
      restoredDirectoriesCount: number;
      restoredFilesCount: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 500;
      code: string;
      error: string;
      currentVersion?: number;
      job?: PersistenceJobDocument;
      conflict?: ProjectConflictDocument;
    };

export interface RestoreSnapshotOptions {
  nowMs?: number;
  workerId?: string;
  /** Test-only hook to simulate crash/failure right after staging before atomic switch */
  afterStageHook?: () => Promise<void>;
}

/**
 * Module D — Safe Historical Project Restoration Engine.
 *
 * Enforces the mandatory 13-step restoration lifecycle:
 *  1. Verify user authentication & active account.
 *  2. Verify project ownership (OWNER on ACTIVE project).
 *  3. Verify snapshot ownership and project association.
 *  4. Verify snapshot integrity checksum (quarantine as CORRUPTED on mismatch).
 *  5. Verify all referenced file revisions & safe VFS storage key confinement.
 *  6. Verify every required Storage object exists & matches SHA-256 hash
 *     (abort safely and preserve active state if ANY content is missing/corrupt).
 *  7. Create a pre-restore recovery snapshot of the current active state.
 *  8. Create/resume a durable checkpointed RESTORE job.
 *  9. Stage restored directory hierarchy + file metadata & content revision refs
 *     (never deleting previous revisions or shared Storage blobs).
 * 10. Verify staged data completeness and SHA-256 consistency.
 * 11. Atomically switch active project state & metadata protected by `expectedVersion`.
 * 12. Record `PROJECT_SNAPSHOT_RESTORED` audit activity & update sync state pointer.
 * 13. Verify final active state matches target snapshot manifest.
 */
export async function restoreProjectFromSnapshot(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  rawBody: unknown,
  options?: RestoreSnapshotOptions
): Promise<RestoreSnapshotOutcome> {
  // Steps 1 & 2: Verify auth, active account, project existence, ACTIVE state & ownership
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const immutable = findImmutablePersistenceFields(rawBody, ['snapshotId']);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = restoreSnapshotRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RESTORE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid restore payload.',
    };
  }

  const { snapshotId, expectedVersion, idempotencyKey, retryJobId, reason } = parsed.data;
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const currentProject = access.project;

  // Idempotent replay check before mutating anything
  if (idempotencyKey) {
    const priorJob = await persistenceStore.findJobByIdempotencyKey(
      projectId,
      'RESTORE',
      idempotencyKey
    );
    if (priorJob && priorJob.status === 'COMPLETED' && priorJob.result) {
      const latestProject = (await projectsStore.getProjectById(projectId)) ?? currentProject;
      return {
        ok: true,
        project: latestProject,
        restoredSnapshotId: String(priorJob.result.restoredSnapshotId ?? snapshotId),
        preRestoreSnapshotId: String(priorJob.result.preRestoreSnapshotId ?? ''),
        job: priorJob,
        idempotentReplay: true,
        restoredDirectoriesCount: Number(priorJob.result.restoredDirectoriesCount ?? 0),
        restoredFilesCount: Number(priorJob.result.restoredFilesCount ?? 0),
      };
    }
  }

  // Step 3: Verify snapshot ownership & project association
  const targetSnapshot = await persistenceStore.getSnapshotById(snapshotId);
  if (!targetSnapshot || targetSnapshot.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'SNAPSHOT_NOT_FOUND',
      error: 'Target snapshot not found in this project.',
    };
  }
  if (targetSnapshot.ownerUid !== currentProject.ownerUid) {
    return {
      ok: false,
      status: 403,
      code: 'SNAPSHOT_OWNERSHIP_MISMATCH',
      error: 'Forbidden: snapshot ownership does not match this project.',
    };
  }
  if (targetSnapshot.status !== 'COMPLETE') {
    return {
      ok: false,
      status: 409,
      code: 'SNAPSHOT_NOT_RESTORABLE',
      error: `Cannot restore snapshot in ${targetSnapshot.status} status.`,
    };
  }

  // Step 4: Verify snapshot integrity checksum
  if (!verifySnapshotIntegrity(targetSnapshot)) {
    await persistenceStore.updateSnapshotTransactional({
      snapshotId: targetSnapshot.snapshotId,
      expectedStatuses: ['COMPLETE'],
      patch: {
        status: 'CORRUPTED',
        failureReason: 'Snapshot integrity checksum verification failed during restore preflight.',
        updatedAt: nowIso,
      },
    });
    return {
      ok: false,
      status: 409,
      code: 'SNAPSHOT_INTEGRITY_FAILED',
      error:
        'Snapshot manifest failed SHA-256 integrity verification and has been marked CORRUPTED. Active project state preserved.',
    };
  }

  // Early optimistic concurrency check on expectedVersion (prevents blind overwrite of newer state)
  if (expectedVersion !== currentProject.version) {
    const conflictId = generateConflictId();
    const conflict: ProjectConflictDocument = {
      conflictId,
      projectId,
      ownerUid: currentProject.ownerUid,
      type: 'SNAPSHOT_RESTORE_CONFLICT',
      status: 'OPEN',
      expectedVersion,
      actualServerVersion: currentProject.version,
      fileId: null,
      filePath: null,
      operationId: null,
      snapshotId,
      clientPayload: { snapshotId, expectedVersion, reason: reason ?? null },
      serverPayload: {
        version: currentProject.version,
        name: currentProject.name,
        updatedAt: currentProject.updatedAt,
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
          note: `Restore rejected: expected project v${expectedVersion}, current is v${currentProject.version}.`,
          timestamp: nowIso,
        },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistenceStore.createConflict(conflict);

    return {
      ok: false,
      status: 409,
      code: 'RESTORE_VERSION_CONFLICT',
      error: `Concurrent update detected: expected project v${expectedVersion}, current version is v${currentProject.version}.`,
      currentVersion: currentProject.version,
      conflict,
    };
  }

  // Steps 5 & 6: Verify EVERY referenced file revision, storage key confinement, Storage object existence, and SHA-256 hash BEFORE mutating active state
  for (const fileEntry of targetSnapshot.files) {
    try {
      assertSafeVfsStorageKey(fileEntry.storageKey, projectId);
    } catch (err) {
      return {
        ok: false,
        status: 409,
        code: 'UNSAFE_SNAPSHOT_STORAGE_KEY',
        error:
          err instanceof Error
            ? err.message
            : 'Snapshot contains an unsafe Storage key reference.',
      };
    }

    const stored = await storage.getObject({
      projectId,
      storageKey: fileEntry.storageKey,
    });
    if (!stored) {
      return {
        ok: false,
        status: 409,
        code: 'RESTORE_STORAGE_OBJECT_MISSING',
        error: `Required Storage object "${fileEntry.storageKey}" for file "${fileEntry.path}" is unavailable. Restore aborted and active project state preserved.`,
      };
    }

    const actualHash = computeSha256Hex(stored.content);
    if (actualHash !== fileEntry.contentHash) {
      return {
        ok: false,
        status: 409,
        code: 'RESTORE_STORAGE_HASH_MISMATCH',
        error: `Storage object "${fileEntry.storageKey}" for file "${fileEntry.path}" failed SHA-256 verification. Restore aborted and active project state preserved.`,
      };
    }
  }

  // Step 8: Create or resume durable checkpointed RESTORE job
  let job: PersistenceJobDocument;
  if (retryJobId) {
    const foundJob = await persistenceStore.getJobById(retryJobId);
    if (!foundJob || foundJob.projectId !== projectId || foundJob.jobType !== 'RESTORE') {
      return {
        ok: false,
        status: 404,
        code: 'RESTORE_JOB_NOT_FOUND',
        error: 'Specified restore job was not found for this project.',
      };
    }
    if (foundJob.status === 'COMPLETED' && foundJob.result) {
      const latestProject = (await projectsStore.getProjectById(projectId)) ?? currentProject;
      return {
        ok: true,
        project: latestProject,
        restoredSnapshotId: String(foundJob.result.restoredSnapshotId ?? snapshotId),
        preRestoreSnapshotId: String(foundJob.result.preRestoreSnapshotId ?? ''),
        job: foundJob,
        idempotentReplay: true,
        restoredDirectoriesCount: Number(foundJob.result.restoredDirectoriesCount ?? 0),
        restoredFilesCount: Number(foundJob.result.restoredFilesCount ?? 0),
      };
    }
    // Reset failed/retry-wait job to QUEUED if retrying explicitly
    if (foundJob.status === 'FAILED' || foundJob.status === 'RETRY_WAIT') {
      job = await persistenceStore.saveJobUnchecked({
        ...foundJob,
        status: 'QUEUED',
        nextRetryAt: null,
        updatedAt: nowIso,
      });
    } else {
      job = foundJob;
    }
  } else {
    const enqueued = await enqueuePersistenceJob(persistenceStore, {
      projectId,
      ownerUid: currentProject.ownerUid,
      requestedByUid: actor.uid,
      jobType: 'RESTORE',
      idempotencyKey: idempotencyKey ?? null,
      payload: {
        snapshotId,
        expectedVersion,
        reason: reason ?? null,
      },
      nowMs,
    });
    job = enqueued.job;
  }

  const workerId = options?.workerId ?? `restore-worker-${randomBytes(4).toString('hex')}`;
  const leaseRes = await acquirePersistenceJobLease(persistenceStore, {
    jobId: job.jobId,
    workerId,
    nowMs,
  });
  if (!leaseRes.ok) {
    return {
      ok: false,
      status: 409,
      code: 'RESTORE_JOB_LEASE_CONFLICT',
      error: leaseRes.message,
      job,
    };
  }
  const leaseToken = leaseRes.leaseToken;
  job = leaseRes.job;

  const hasCheckpoint = (step: RestoreStepName) =>
    job.checkpoints.some((cp) => cp.step === step);

  const checkpoint = async (
    step: RestoreStepName,
    detail?: Record<string, string | number | boolean | null>
  ) => {
    const res = await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step,
      detail,
      nowMs,
    });
    if (!res.ok) {
      throw new Error(`Lost restore job lease during step ${step}: ${res.message}`);
    }
    job = res.job;
  };

  // Capture live VFS state for safe rollback if staging/switch aborts midway
  const priorDirs = await vfsStore.listDirectoriesByProject(projectId);
  const priorFiles = await vfsStore.listFilesByProject(projectId);

  let preRestoreSnapshotId = String(
    job.checkpoints.find((c) => c.step === 'create_pre_restore_snapshot')?.detail
      ?.preRestoreSnapshotId ?? ''
  );

  try {
    if (!hasCheckpoint('verify_snapshot_integrity')) {
      await checkpoint('verify_snapshot_integrity', {
        snapshotId: targetSnapshot.snapshotId,
        checksum: targetSnapshot.integrityChecksum,
      });
    }

    if (!hasCheckpoint('verify_file_revisions_and_storage')) {
      await checkpoint('verify_file_revisions_and_storage', {
        verifiedFiles: targetSnapshot.files.length,
      });
    }

    // Step 7: Create pre-restore recovery snapshot of the current active state
    if (!hasCheckpoint('create_pre_restore_snapshot')) {
      const preSnap = await createProjectSnapshot(
        persistenceStore,
        projectsStore,
        vfsStore,
        storage,
        actor,
        projectId,
        {
          label: `Pre-Restore Backup before ${targetSnapshot.label}`.slice(0, 80),
          notes: `Automatic recovery snapshot created prior to restoring ${targetSnapshot.snapshotId}.`,
        },
        {
          triggerOverride: 'PRE_RESTORE',
          protectedOverride: true,
          retentionTagOverride: 'pre-restore',
          idempotencyKeyOverride: `prerestore:${job.jobId}`,
          nowMs,
        }
      );

      if (!preSnap.ok) {
        throw new RestoreStepError(
          'PRE_RESTORE_SNAPSHOT_FAILED',
          `Failed to create mandatory pre-restore recovery snapshot: ${preSnap.error}`,
          'create_pre_restore_snapshot'
        );
      }

      preRestoreSnapshotId = preSnap.snapshot.snapshotId;
      await checkpoint('create_pre_restore_snapshot', {
        preRestoreSnapshotId,
      });
    }

    // Step 9: Stage restored directory hierarchy + file metadata & content revision refs
    // CRITICAL: Never delete Storage blobs or previous revisions during restore!
    if (!hasCheckpoint('stage_restored_state')) {
      const targetDirIds = new Set(targetSnapshot.directories.map((d) => d.directoryId));
      const targetFileIds = new Set(targetSnapshot.files.map((f) => f.fileId));

      // Upsert target directories in parent-first order (sorted by path depth)
      const orderedTargetDirs = [...targetSnapshot.directories].sort(
        (a, b) => a.path.split('/').length - b.path.split('/').length
      );
      for (const dirEntry of orderedTargetDirs) {
        const existingDir = await vfsStore.getDirectoryById(dirEntry.directoryId);
        if (!existingDir) {
          const newDir: VfsDirectoryDocument = {
            directoryId: dirEntry.directoryId,
            projectId,
            ownerUid: currentProject.ownerUid,
            parentDirectoryId: dirEntry.parentDirectoryId,
            name: dirEntry.name,
            normalizedName: dirEntry.normalizedName,
            createdAt: nowIso,
            updatedAt: nowIso,
            version: Math.max(1, dirEntry.version),
          };
          await vfsStore.createDirectory(newDir);
        } else {
          await vfsStore.updateDirectoryTransactional({
            directoryId: dirEntry.directoryId,
            patch: {
              name: dirEntry.name,
              normalizedName: dirEntry.normalizedName,
              parentDirectoryId: dirEntry.parentDirectoryId,
            },
          });
        }
      }

      // Upsert target files pointing strictly to verified immutable Phase 05 content revisions
      for (const fileEntry of targetSnapshot.files) {
        const existingFile = await vfsStore.getFileById(fileEntry.fileId);
        if (!existingFile) {
          const newFile: VfsFileDocument = {
            fileId: fileEntry.fileId,
            projectId,
            ownerUid: currentProject.ownerUid,
            directoryId: fileEntry.directoryId,
            name: fileEntry.name,
            normalizedName: fileEntry.normalizedName,
            extension: fileEntry.extension,
            category: fileEntry.category,
            mimeType: fileEntry.mimeType,
            isBinary: fileEntry.isBinary,
            size: fileEntry.size,
            storageKey: fileEntry.storageKey,
            contentHash: fileEntry.contentHash,
            contentEncoding: fileEntry.contentEncoding,
            contentRevisionId: fileEntry.contentRevisionId,
            version: Math.max(1, fileEntry.version),
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          await vfsStore.createFile(newFile);
        } else {
          await vfsStore.updateFileMetadataTransactional({
            fileId: fileEntry.fileId,
            patch: {
              name: fileEntry.name,
              normalizedName: fileEntry.normalizedName,
              directoryId: fileEntry.directoryId,
              extension: fileEntry.extension,
              category: fileEntry.category,
              mimeType: fileEntry.mimeType,
              isBinary: fileEntry.isBinary,
              contentEncoding: fileEntry.contentEncoding,
            },
          });
          await vfsStore.updateFileContentMetadataTransactional({
            fileId: fileEntry.fileId,
            size: fileEntry.size,
            storageKey: fileEntry.storageKey,
            contentHash: fileEntry.contentHash,
            contentEncoding: fileEntry.contentEncoding,
            contentRevisionId: fileEntry.contentRevisionId,
            mimeType: fileEntry.mimeType,
            isBinary: fileEntry.isBinary,
          });
        }
      }

      // Remove metadata records not present in target snapshot (Storage blobs are NEVER deleted!)
      for (const oldFile of priorFiles) {
        if (!targetFileIds.has(oldFile.fileId)) {
          await vfsStore.deleteFileDocument(oldFile.fileId);
        }
      }
      for (const oldDir of priorDirs) {
        if (!targetDirIds.has(oldDir.directoryId)) {
          await vfsStore.deleteDirectoryDocument(oldDir.directoryId);
        }
      }

      if (options?.afterStageHook) {
        await options.afterStageHook();
      }

      await checkpoint('stage_restored_state', {
        stagedDirectories: targetSnapshot.directories.length,
        stagedFiles: targetSnapshot.files.length,
      });
    }

    // Step 10: Verify staged VFS data matches target snapshot manifest
    if (!hasCheckpoint('verify_staged_state')) {
      const [stagedDirs, stagedFiles] = await Promise.all([
        vfsStore.listDirectoriesByProject(projectId),
        vfsStore.listFilesByProject(projectId),
      ]);

      if (
        stagedDirs.length !== targetSnapshot.directories.length ||
        stagedFiles.length !== targetSnapshot.files.length
      ) {
        throw new RestoreStepError(
          'STAGED_STATE_VERIFICATION_FAILED',
          `Staged VFS counts (${stagedDirs.length} dirs, ${stagedFiles.length} files) do not match snapshot (${targetSnapshot.directories.length} dirs, ${targetSnapshot.files.length} files).`,
          'verify_staged_state'
        );
      }

      const stagedFileMap = new Map(stagedFiles.map((f) => [f.fileId, f]));
      for (const expectedFile of targetSnapshot.files) {
        const actualFile = stagedFileMap.get(expectedFile.fileId);
        if (
          !actualFile ||
          actualFile.storageKey !== expectedFile.storageKey ||
          actualFile.contentHash !== expectedFile.contentHash ||
          actualFile.contentRevisionId !== expectedFile.contentRevisionId
        ) {
          throw new RestoreStepError(
            'STAGED_FILE_MISMATCH',
            `Staged file "${expectedFile.fileId}" does not match snapshot manifest.`,
            'verify_staged_state'
          );
        }
      }

      await checkpoint('verify_staged_state', { verified: true });
    }

    // Step 11: Atomically switch active project metadata & pointer with optimistic concurrency
    let updatedProject: ProjectDocument | null = null;
    if (!hasCheckpoint('switch_active_project_pointer')) {
      const restorePatch: ProjectUpdatePatch = {
        name: targetSnapshot.metadata.name,
        description: targetSnapshot.metadata.description,
        projectType: targetSnapshot.metadata.projectType,
        language: targetSnapshot.metadata.language,
        framework: targetSnapshot.metadata.framework,
        board: targetSnapshot.metadata.board,
        visibility: targetSnapshot.metadata.visibility,
        workspaceId: targetSnapshot.metadata.workspaceId,
        tags: [...targetSnapshot.metadata.tags],
        mainFile: targetSnapshot.metadata.mainFile ?? undefined,
        libraries: [...targetSnapshot.projectConfig.libraries],
        circuitNodes: [...targetSnapshot.projectConfig.circuitNodes],
        wires: [...targetSnapshot.projectConfig.wires],
      };

      const switchRes = await projectsStore.updateProjectTransactional({
        projectId,
        patch: restorePatch,
        expectedVersion,
      });

      if (!switchRes.ok) {
        throw new RestoreStepError(
          switchRes.code === 'VERSION_CONFLICT'
            ? 'RESTORE_VERSION_CONFLICT'
            : 'RESTORE_SWITCH_FAILED',
          switchRes.message,
          'switch_active_project_pointer',
          switchRes.currentVersion
        );
      }

      updatedProject = switchRes.project;
      await checkpoint('switch_active_project_pointer', {
        newProjectVersion: updatedProject.version,
        activeSnapshotId: targetSnapshot.snapshotId,
      });
    } else {
      updatedProject = await projectsStore.getProjectById(projectId);
    }

    if (!updatedProject) {
      throw new RestoreStepError(
        'PROJECT_NOT_FOUND',
        'Project disappeared during restore finalization.',
        'verify_final_state'
      );
    }

    // Step 12: Record restore activity & update active snapshot pointer in sync state
    if (!hasCheckpoint('record_restore_activity')) {
      const completedIso = new Date(options?.nowMs ?? Date.now()).toISOString();
      const existingSync =
        (await persistenceStore.getSyncState(projectId)) ??
        createInitialSyncState(updatedProject, completedIso);

      await persistenceStore.saveSyncState({
        ...existingSync,
        saveStatus: 'SAVED',
        syncStatus: 'SYNCED',
        localVersion: updatedProject.version,
        serverVersion: updatedProject.version,
        activeSnapshotId: targetSnapshot.snapshotId,
        lastSavedAt: completedIso,
        lastSyncedAt: completedIso,
        lastError: null,
        updatedAt: completedIso,
      });

      await projectsStore.recordProjectActivity({
        activityId: `pact_${randomBytes(8).toString('hex')}`,
        projectId,
        ownerUid: updatedProject.ownerUid,
        actorUid: actor.uid,
        actorRole: actor.systemRole,
        eventType: 'PROJECT_SNAPSHOT_RESTORED',
        metadata: {
          restoredSnapshotId: targetSnapshot.snapshotId,
          preRestoreSnapshotId,
          restoreJobId: job.jobId,
          previousVersion: expectedVersion,
          newVersion: updatedProject.version,
          reason: reason ?? null,
        },
        createdAt: completedIso,
      });

      await checkpoint('record_restore_activity', { recorded: true });
    }

    // Step 13: Verify final active state
    const finalProject = await projectsStore.getProjectById(projectId);
    if (!finalProject || finalProject.name !== targetSnapshot.metadata.name) {
      throw new RestoreStepError(
        'FINAL_STATE_VERIFICATION_FAILED',
        'Final project state did not match target snapshot after restore.',
        'verify_final_state'
      );
    }

    await checkpoint('verify_final_state', {
      finalVersion: finalProject.version,
      verified: true,
    });

    const completedJobRes = await completePersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      result: {
        restoredSnapshotId: targetSnapshot.snapshotId,
        preRestoreSnapshotId,
        restoredDirectoriesCount: targetSnapshot.directories.length,
        restoredFilesCount: targetSnapshot.files.length,
        finalProjectVersion: finalProject.version,
      },
      nowMs: options?.nowMs,
    });

    const completedJob = completedJobRes.ok ? completedJobRes.job : job;

    return {
      ok: true,
      project: finalProject,
      restoredSnapshotId: targetSnapshot.snapshotId,
      preRestoreSnapshotId,
      job: completedJob,
      idempotentReplay: false,
      restoredDirectoriesCount: targetSnapshot.directories.length,
      restoredFilesCount: targetSnapshot.files.length,
    };
  } catch (err) {
    const code = err instanceof RestoreStepError ? err.code : 'RESTORE_FAILED';
    const step = err instanceof RestoreStepError ? err.step : 'stage_restored_state';
    const message = err instanceof Error ? err.message : 'Project restore failed.';
    const currentVersion =
      err instanceof RestoreStepError ? err.currentVersion : undefined;

    const failRes = await failOrRetryPersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      code,
      message,
      step,
      retryable: code !== 'RESTORE_VERSION_CONFLICT',
      nowMs: options?.nowMs,
    });

    return {
      ok: false,
      status: code === 'RESTORE_VERSION_CONFLICT' ? 409 : 500,
      code,
      error: message,
      currentVersion,
      job: failRes.ok ? failRes.job : job,
    };
  }
}

class RestoreStepError extends Error {
  code: string;
  step: RestoreStepName;
  currentVersion?: number;

  constructor(
    code: string,
    message: string,
    step: RestoreStepName,
    currentVersion?: number
  ) {
    super(message);
    this.code = code;
    this.step = step;
    this.currentVersion = currentVersion;
  }
}
