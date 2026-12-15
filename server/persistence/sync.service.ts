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
import { createDirectory } from '@/server/filesystem/directory.service';
import { createFile } from '@/server/filesystem/file.service';
import { readFileContent, updateFileContent } from '@/server/filesystem/content.service';
import { orchestrateVfsDeletion } from '@/server/filesystem/deletion.service';
import { computeTextLineDiff } from '@/server/filesystem/diff.service';
import type {
  PersistenceActor,
  PersistenceDataStore,
  ProjectConflictDocument,
  ProjectSyncStateDocument,
  SyncOperationOutcomeRecord,
  SyncStatus,
} from './types';
import {
  findImmutablePersistenceFields,
  generateConflictId,
  generateSyncBatchId,
  syncRequestSchema,
} from './validation';
import {
  acquirePersistenceJobLease,
  completePersistenceJob,
  enqueuePersistenceJob,
  failOrRetryPersistenceJob,
  recordJobCheckpoint,
} from './job-queue.service';
import { createInitialSyncState } from './autosave.service';
import { createProjectSnapshot } from './snapshot.service';
import { isStorageKeyProtectedBySnapshots } from './retention.service';

export type GetSyncStateOutcome =
  | {
      ok: true;
      syncState: ProjectSyncStateDocument;
      openConflictCount: number;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      code: string;
      error: string;
    };

export type ExecuteSyncOutcome =
  | {
      ok: true;
      syncStatus: SyncStatus;
      project: ProjectDocument;
      syncState: ProjectSyncStateDocument;
      operations: SyncOperationOutcomeRecord[];
      conflicts: ProjectConflictDocument[];
      jobId: string;
      allOperationsVerified: boolean;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 500;
      code: string;
      error: string;
      syncStatus?: SyncStatus;
      currentServerVersion?: number;
      conflicts?: ProjectConflictDocument[];
      operations?: SyncOperationOutcomeRecord[];
    };

/**
 * Module E — Server-Side Synchronization Engine.
 *
 * Guarantees:
 * - Tracks `localVersion`, `serverVersion`, `lastSyncedAt`, pending operations,
 *   operation IDs, failed operations, retry metadata, and sync history durably
 *   in `projectSyncStates` + `projectPersistenceJobs`.
 * - Enforces ordered execution & per-operation `operationId` idempotency.
 * - Detects stale server versions & concurrent file updates, recording explicit
 *   `ProjectConflictDocument`s (including Phase 05 line diff for file conflicts).
 * - NEVER reports `SYNCED` unless ALL requested operations have completed and
 *   been verified on the server.
 */
export async function getProjectSyncStatus(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string
): Promise<GetSyncStateOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const nowIso = new Date().toISOString();
  const [existing, openConflicts] = await Promise.all([
    persistenceStore.getSyncState(projectId),
    persistenceStore.listConflictsByProject({
      projectId,
      status: 'OPEN',
      limit: 50,
    }),
  ]);

  const syncState = existing ?? createInitialSyncState(access.project, nowIso);
  return {
    ok: true,
    syncState: {
      ...syncState,
      serverVersion: access.project.version,
    },
    openConflictCount: openConflicts.count,
  };
}

export async function executeProjectSync(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  rawBody: unknown,
  options?: { nowMs?: number; workerId?: string }
): Promise<ExecuteSyncOutcome> {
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

  const parsed = syncRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SYNC_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid sync payload.',
    };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let project = access.project;
  const serverVersionBefore = project.version;

  let syncState =
    (await persistenceStore.getSyncState(projectId)) ??
    createInitialSyncState(project, nowIso);

  // Version verification before applying batch
  if (parsed.data.expectedServerVersion !== project.version) {
    const conflictId = generateConflictId();
    const conflict: ProjectConflictDocument = {
      conflictId,
      projectId,
      ownerUid: project.ownerUid,
      type: 'SYNC_CONFLICT',
      status: 'OPEN',
      expectedVersion: parsed.data.expectedServerVersion,
      actualServerVersion: project.version,
      fileId: null,
      filePath: null,
      operationId: parsed.data.operations[0]?.operationId ?? null,
      snapshotId: null,
      clientPayload: {
        localVersion: parsed.data.localVersion,
        operationCount: parsed.data.operations.length,
        operations: parsed.data.operations.map((o) => ({
          operationId: o.operationId,
          type: o.type,
        })),
      },
      serverPayload: {
        serverVersion: project.version,
        name: project.name,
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
          note: `Sync rejected: expected server v${parsed.data.expectedServerVersion}, actual server v${project.version}.`,
          timestamp: nowIso,
        },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await persistenceStore.createConflict(conflict);

    await persistenceStore.saveSyncState({
      ...syncState,
      syncStatus: 'CONFLICT',
      localVersion: parsed.data.localVersion,
      serverVersion: project.version,
      lastSyncAttemptAt: nowIso,
      lastError: `Server version drifted (expected v${parsed.data.expectedServerVersion}, actual v${project.version}).`,
      updatedAt: nowIso,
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
        conflictType: 'SYNC_CONFLICT',
        expectedServerVersion: parsed.data.expectedServerVersion,
        actualServerVersion: project.version,
      },
      createdAt: nowIso,
    });

    return {
      ok: false,
      status: 409,
      code: 'SYNC_VERSION_CONFLICT',
      error: `Synchronization conflict: expected server v${parsed.data.expectedServerVersion}, actual server is v${project.version}.`,
      syncStatus: 'CONFLICT',
      currentServerVersion: project.version,
      conflicts: [conflict],
    };
  }

  // Enqueue durable SYNC job and acquire worker lease
  const syncBatchId = generateSyncBatchId();
  const { job } = await enqueuePersistenceJob(persistenceStore, {
    projectId,
    ownerUid: project.ownerUid,
    requestedByUid: actor.uid,
    jobType: 'SYNC',
    idempotencyKey: parsed.data.idempotencyKey
      ? `sync:${parsed.data.idempotencyKey}`
      : `sync:${syncBatchId}`,
    payload: {
      syncBatchId,
      localVersion: parsed.data.localVersion,
      expectedServerVersion: parsed.data.expectedServerVersion,
      operationIds: parsed.data.operations.map((o) => o.operationId),
    },
    nowMs,
  });

  const workerId = options?.workerId ?? `sync-worker-${randomBytes(4).toString('hex')}`;
  const leaseRes = await acquirePersistenceJobLease(persistenceStore, {
    jobId: job.jobId,
    workerId,
    nowMs,
  });
  if (!leaseRes.ok) {
    return {
      ok: false,
      status: 409,
      code: 'SYNC_IN_PROGRESS',
      error: leaseRes.message,
      syncStatus: 'SYNCING',
      currentServerVersion: project.version,
    };
  }
  const leaseToken = leaseRes.leaseToken;

  // Transition durable sync state to SYNCING
  const pendingOpIds = parsed.data.operations.map((o) => o.operationId);
  syncState = await persistenceStore.saveSyncState({
    ...syncState,
    syncStatus: 'SYNCING',
    localVersion: parsed.data.localVersion,
    serverVersion: project.version,
    lastSyncAttemptAt: nowIso,
    pendingSyncOperationIds: Array.from(
      new Set([...syncState.pendingSyncOperationIds, ...pendingOpIds])
    ).slice(-100),
    updatedAt: nowIso,
  });

  const appliedOpSet = new Set(syncState.appliedOperationIds);
  const outcomes: SyncOperationOutcomeRecord[] = [];
  const createdConflicts: ProjectConflictDocument[] = [];
  let appliedCount = 0;
  let failedCount = 0;
  let conflictCount = 0;

  // Ordered execution of operations with per-operation idempotency
  for (const op of parsed.data.operations) {
    if (appliedOpSet.has(op.operationId)) {
      outcomes.push({
        operationId: op.operationId,
        type: op.type,
        status: 'REPLAYED',
        appliedAt: nowIso,
      });
      continue;
    }

    try {
      if (op.type === 'UPDATE_METADATA') {
        const updateRes = await projectsStore.updateProjectTransactional({
          projectId,
          patch: op.payload as ProjectUpdatePatch,
          expectedVersion: project.version,
        });
        if (!updateRes.ok) {
          if (updateRes.code === 'VERSION_CONFLICT') {
            conflictCount += 1;
            const conflictId = generateConflictId();
            const conflict: ProjectConflictDocument = {
              conflictId,
              projectId,
              ownerUid: project.ownerUid,
              type: 'CONCURRENT_METADATA_UPDATE',
              status: 'OPEN',
              expectedVersion: project.version,
              actualServerVersion: updateRes.currentVersion ?? project.version,
              fileId: null,
              filePath: null,
              operationId: op.operationId,
              snapshotId: null,
              clientPayload: op.payload,
              serverPayload: { version: updateRes.currentVersion ?? project.version },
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
                  note: updateRes.message,
                  timestamp: nowIso,
                },
              ],
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            await persistenceStore.createConflict(conflict);
            createdConflicts.push(conflict);
            outcomes.push({
              operationId: op.operationId,
              type: op.type,
              status: 'CONFLICT',
              appliedAt: null,
              conflictId,
              errorCode: 'PROJECT_VERSION_CONFLICT',
              errorMessage: updateRes.message,
            });
          } else {
            failedCount += 1;
            outcomes.push({
              operationId: op.operationId,
              type: op.type,
              status: 'FAILED',
              appliedAt: null,
              errorCode: updateRes.code,
              errorMessage: updateRes.message,
            });
          }
          continue;
        }

        project = updateRes.project;
        appliedOpSet.add(op.operationId);
        appliedCount += 1;
        outcomes.push({
          operationId: op.operationId,
          type: op.type,
          status: 'APPLIED',
          appliedAt: nowIso,
          resultVersion: project.version,
        });
      } else if (op.type === 'CREATE_DIRECTORY') {
        const dirRes = await createDirectory(
          projectsStore,
          vfsStore,
          actor,
          projectId,
          op.payload
        );
        if (!dirRes.ok) {
          failedCount += 1;
          outcomes.push({
            operationId: op.operationId,
            type: op.type,
            status: 'FAILED',
            appliedAt: null,
            errorCode: dirRes.code,
            errorMessage: dirRes.error,
          });
          continue;
        }
        appliedOpSet.add(op.operationId);
        appliedCount += 1;
        outcomes.push({
          operationId: op.operationId,
          type: op.type,
          status: 'APPLIED',
          appliedAt: nowIso,
          resultVersion: dirRes.directory.version,
        });
      } else if (op.type === 'UPSERT_FILE_CONTENT') {
        const fileId = typeof op.payload.fileId === 'string' ? op.payload.fileId : null;
        if (fileId) {
          const writeRes = await updateFileContent(
            projectsStore,
            vfsStore,
            storage,
            actor,
            projectId,
            fileId,
            {
              content: op.payload.content,
              contentEncoding: op.payload.contentEncoding,
              expectedVersion: op.expectedFileVersion,
            },
            undefined,
            (pid, storageKey) =>
              isStorageKeyProtectedBySnapshots(persistenceStore, pid, storageKey)
          );
          if (!writeRes.ok) {
            if (writeRes.code === 'FILE_VERSION_CONFLICT') {
              conflictCount += 1;
              const serverRead = await readFileContent(
                projectsStore,
                vfsStore,
                storage,
                actor,
                projectId,
                fileId
              );
              let diffSummary: ProjectConflictDocument['diffSummary'] = null;
              let filePath: string | null = null;
              let serverContentPreview = '';
              if (serverRead.ok && !serverRead.file.isBinary) {
                filePath = serverRead.file.path;
                serverContentPreview = serverRead.content;
                const clientText =
                  typeof op.payload.content === 'string' ? op.payload.content : '';
                diffSummary = computeTextLineDiff(serverRead.content, clientText).summary;
              }
              const conflictId = generateConflictId();
              const conflict: ProjectConflictDocument = {
                conflictId,
                projectId,
                ownerUid: project.ownerUid,
                type: 'CONCURRENT_FILE_UPDATE',
                status: 'OPEN',
                expectedVersion: op.expectedFileVersion ?? 0,
                actualServerVersion: writeRes.currentVersion ?? 0,
                fileId,
                filePath,
                operationId: op.operationId,
                snapshotId: null,
                clientPayload: {
                  fileId,
                  content: op.payload.content ?? '',
                  contentEncoding: op.payload.contentEncoding ?? 'utf-8',
                },
                serverPayload: {
                  fileId,
                  version: writeRes.currentVersion ?? 0,
                  content: serverContentPreview,
                },
                diffSummary,
                resolutionStrategy: null,
                resolvedByUid: null,
                resolvedAt: null,
                resolvedVersion: null,
                resolvedContentRevisionId: null,
                auditHistory: [
                  {
                    action: 'DETECTED',
                    actorUid: actor.uid,
                    note: writeRes.error,
                    timestamp: nowIso,
                  },
                ],
                createdAt: nowIso,
                updatedAt: nowIso,
              };
              await persistenceStore.createConflict(conflict);
              createdConflicts.push(conflict);
              outcomes.push({
                operationId: op.operationId,
                type: op.type,
                status: 'CONFLICT',
                appliedAt: null,
                conflictId,
                errorCode: writeRes.code,
                errorMessage: writeRes.error,
              });
            } else {
              failedCount += 1;
              outcomes.push({
                operationId: op.operationId,
                type: op.type,
                status: 'FAILED',
                appliedAt: null,
                errorCode: writeRes.code,
                errorMessage: writeRes.error,
              });
            }
            continue;
          }
          appliedOpSet.add(op.operationId);
          appliedCount += 1;
          outcomes.push({
            operationId: op.operationId,
            type: op.type,
            status: 'APPLIED',
            appliedAt: nowIso,
            resultVersion: writeRes.file.version,
            contentRevisionId: writeRes.file.contentRevisionId,
          });
        } else {
          const createRes = await createFile(
            projectsStore,
            vfsStore,
            storage,
            actor,
            projectId,
            op.payload
          );
          if (!createRes.ok) {
            failedCount += 1;
            outcomes.push({
              operationId: op.operationId,
              type: op.type,
              status: 'FAILED',
              appliedAt: null,
              errorCode: createRes.code,
              errorMessage: createRes.error,
            });
            continue;
          }
          appliedOpSet.add(op.operationId);
          appliedCount += 1;
          outcomes.push({
            operationId: op.operationId,
            type: op.type,
            status: 'APPLIED',
            appliedAt: nowIso,
            resultVersion: createRes.file.version,
            contentRevisionId: createRes.file.contentRevisionId,
          });
        }
      } else if (op.type === 'DELETE_FILE') {
        const targetFileId =
          typeof op.payload.fileId === 'string' ? op.payload.fileId : '';
        const delRes = await orchestrateVfsDeletion(
          projectsStore,
          vfsStore,
          storage,
          actor,
          {
            projectId,
            targetType: 'FILE',
            targetId: targetFileId,
            isStorageKeyProtected: (pid, storageKey) =>
              isStorageKeyProtectedBySnapshots(persistenceStore, pid, storageKey),
          }
        );
        if (!delRes.ok || delRes.job.status !== 'COMPLETED') {
          failedCount += 1;
          outcomes.push({
            operationId: op.operationId,
            type: op.type,
            status: 'FAILED',
            appliedAt: null,
            errorCode: delRes.ok ? 'PARTIAL_DELETE_FAILURE' : delRes.code,
            errorMessage: delRes.ok
              ? 'File deletion did not complete cleanly.'
              : delRes.error,
          });
          continue;
        }
        appliedOpSet.add(op.operationId);
        appliedCount += 1;
        outcomes.push({
          operationId: op.operationId,
          type: op.type,
          status: 'APPLIED',
          appliedAt: nowIso,
        });
      } else if (op.type === 'REQUEST_SNAPSHOT') {
        const snapRes = await createProjectSnapshot(
          persistenceStore,
          projectsStore,
          vfsStore,
          storage,
          actor,
          projectId,
          op.payload,
          {
            idempotencyKeyOverride: `syncsnap:${op.operationId}`,
            nowMs,
          }
        );
        if (!snapRes.ok) {
          failedCount += 1;
          outcomes.push({
            operationId: op.operationId,
            type: op.type,
            status: 'FAILED',
            appliedAt: null,
            errorCode: snapRes.code,
            errorMessage: snapRes.error,
          });
          continue;
        }
        appliedOpSet.add(op.operationId);
        appliedCount += 1;
        outcomes.push({
          operationId: op.operationId,
          type: op.type,
          status: 'APPLIED',
          appliedAt: nowIso,
          snapshotId: snapRes.snapshot.snapshotId,
        });
      }

      await recordJobCheckpoint(persistenceStore, {
        jobId: job.jobId,
        workerId,
        leaseToken,
        step: `op:${op.operationId}`,
        detail: { type: op.type, appliedCount, failedCount, conflictCount },
        nowMs,
      });
    } catch (err) {
      failedCount += 1;
      outcomes.push({
        operationId: op.operationId,
        type: op.type,
        status: 'FAILED',
        appliedAt: null,
        errorCode: 'SYNC_OPERATION_ERROR',
        errorMessage: err instanceof Error ? err.message : 'Sync operation failed.',
      });
    }
  }

  // Re-fetch authoritative project state so we never fabricate sync success
  const verifiedProject = (await projectsStore.getProjectById(projectId)) ?? project;
  const completedAt = new Date(options?.nowMs ?? Date.now()).toISOString();

  // NEVER report SYNCED if ANY operation conflicted or failed!
  const allOperationsVerified = failedCount === 0 && conflictCount === 0;
  const finalSyncStatus: SyncStatus =
    conflictCount > 0 ? 'CONFLICT' : failedCount > 0 ? 'FAILED' : 'SYNCED';

  const failedOutcomes = outcomes.filter(
    (o) => o.status === 'FAILED' || o.status === 'CONFLICT'
  );
  const completedOpIds = new Set(
    outcomes
      .filter((o) => o.status === 'APPLIED' || o.status === 'REPLAYED')
      .map((o) => o.operationId)
  );

  const historyEntry = {
    syncId: syncBatchId,
    status: finalSyncStatus,
    clientVersion: parsed.data.localVersion,
    serverVersionBefore,
    serverVersionAfter: verifiedProject.version,
    appliedCount,
    failedCount,
    conflictCount,
    jobId: job.jobId,
    startedAt: nowIso,
    completedAt,
  };

  syncState = await persistenceStore.saveSyncState({
    ...syncState,
    syncStatus: finalSyncStatus,
    localVersion: allOperationsVerified
      ? verifiedProject.version
      : parsed.data.localVersion,
    serverVersion: verifiedProject.version,
    lastSyncedAt: allOperationsVerified ? completedAt : syncState.lastSyncedAt,
    pendingSyncOperationIds: syncState.pendingSyncOperationIds.filter(
      (id) => !completedOpIds.has(id)
    ),
    appliedOperationIds: Array.from(appliedOpSet).slice(-500),
    failedOperations: failedOutcomes.slice(0, 50),
    syncHistory: [historyEntry, ...syncState.syncHistory].slice(0, 30),
    retryCount: allOperationsVerified ? 0 : syncState.retryCount + 1,
    lastError:
      failedOutcomes[0]?.errorMessage ?? null,
    updatedAt: completedAt,
  });

  if (allOperationsVerified) {
    await completePersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      result: {
        syncBatchId,
        appliedCount,
        serverVersionAfter: verifiedProject.version,
      },
      nowMs: options?.nowMs,
    });

    await projectsStore.recordProjectActivity({
      activityId: `pact_${randomBytes(8).toString('hex')}`,
      projectId,
      ownerUid: verifiedProject.ownerUid,
      actorUid: actor.uid,
      actorRole: actor.systemRole,
      eventType: 'PROJECT_SYNCED',
      metadata: {
        syncBatchId,
        appliedCount,
        serverVersionBefore,
        serverVersionAfter: verifiedProject.version,
      },
      createdAt: completedAt,
    });
  } else {
    await failOrRetryPersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      code: conflictCount > 0 ? 'SYNC_PARTIAL_CONFLICT' : 'SYNC_PARTIAL_FAILURE',
      message: `Sync finished with ${conflictCount} conflicts and ${failedCount} failures.`,
      step: 'execute_sync_operations',
      retryable: failedCount > 0 && conflictCount === 0,
      nowMs: options?.nowMs,
    });
  }

  return {
    ok: true,
    syncStatus: finalSyncStatus,
    project: verifiedProject,
    syncState,
    operations: outcomes,
    conflicts: createdConflicts,
    jobId: job.jobId,
    allOperationsVerified,
  };
}
