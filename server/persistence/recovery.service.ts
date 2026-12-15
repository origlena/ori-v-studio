import { randomBytes } from 'node:crypto';
import type { ProjectsDataStore } from '@/server/projects/types';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
} from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import { computeSha256Hex } from '@/server/filesystem/path-utils';
import type {
  PersistenceActor,
  PersistenceDataStore,
  RecoveryDiagnosticItem,
  RecoveryReport,
} from './types';
import { verifySnapshotIntegrity } from './validation';
import {
  acquirePersistenceJobLease,
  completePersistenceJob,
  enqueuePersistenceJob,
  failOrRetryPersistenceJob,
  reclaimExpiredPersistenceJobs,
  recordJobCheckpoint,
} from './job-queue.service';

export type ProjectRecoveryOutcome =
  | {
      ok: true;
      report: RecoveryReport;
      idempotentReplay: boolean;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 500;
      code: string;
      error: string;
    };

/**
 * Module I — Failure & Crash Recovery Engine.
 *
 * Inspects and safely recovers:
 * 1. Expired worker leases (`RUNNING` jobs past `leaseExpiresAt`).
 * 2. Duplicate active jobs of the same type/idempotencyKey.
 * 3. Interrupted `PENDING`/`CREATING` snapshots (transitions safely to `FAILED`).
 * 4. Interrupted `AUTOSAVE`/`SYNC` states left stuck in `SAVING`/`SYNCING`.
 * 5. Corrupt snapshot manifests (quarantined to `CORRUPTED` without touching active state).
 * 6. Missing or hash-mismatched Storage objects referenced by live VFS files or COMPLETE snapshots.
 * 7. Unreferenced orphaned Storage objects (strictly excluding active VFS files AND active snapshot refs!).
 *
 * NEVER marks incomplete operations as successful and ALWAYS preserves active state.
 */
export async function runProjectFailureRecovery(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  options?: {
    idempotencyKey?: string;
    staleSnapshotThresholdMs?: number;
    nowMs?: number;
    workerId?: string;
  }
): Promise<ProjectRecoveryOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const staleThresholdMs = options?.staleSnapshotThresholdMs ?? 5 * 60_000;
  const project = access.project;

  // Idempotent recovery job deduplication
  const { job, idempotentReplay } = await enqueuePersistenceJob(persistenceStore, {
    projectId,
    ownerUid: project.ownerUid,
    requestedByUid: actor.uid,
    jobType: 'RECOVERY',
    idempotencyKey: options?.idempotencyKey
      ? `recovery:${options.idempotencyKey}`
      : null,
    payload: { projectId, staleThresholdMs },
    nowMs,
  });

  if (idempotentReplay && job.status === 'COMPLETED' && job.result?.report) {
    return {
      ok: true,
      report: job.result.report as RecoveryReport,
      idempotentReplay: true,
    };
  }

  const workerId = options?.workerId ?? `recovery-worker-${randomBytes(4).toString('hex')}`;
  const leaseRes = await acquirePersistenceJobLease(persistenceStore, {
    jobId: job.jobId,
    workerId,
    nowMs,
  });
  if (!leaseRes.ok) {
    return {
      ok: false,
      status: 409,
      code: 'RECOVERY_ALREADY_RUNNING',
      error: leaseRes.message,
    };
  }
  const leaseToken = leaseRes.leaseToken;

  const diagnostics: RecoveryDiagnosticItem[] = [];
  const reclaimedJobIds: string[] = [];
  const failedInterruptedSnapshotIds: string[] = [];
  const quarantinedCorruptSnapshotIds: string[] = [];
  const missingStorageKeys: string[] = [];
  const orphanedStorageKeys: string[] = [];

  try {
    // 1. Reclaim expired worker leases across all persistence jobs in this project
    const reclaimed = await reclaimExpiredPersistenceJobs(
      persistenceStore,
      projectId,
      nowMs
    );
    for (const rJob of reclaimed) {
      if (rJob.jobId === job.jobId) continue;
      reclaimedJobIds.push(rJob.jobId);
      diagnostics.push({
        kind:
          rJob.jobType === 'RESTORE'
            ? 'INTERRUPTED_RESTORE'
            : rJob.jobType === 'AUTOSAVE'
              ? 'INTERRUPTED_AUTOSAVE'
              : rJob.jobType === 'SYNC'
                ? 'INTERRUPTED_SYNC'
                : 'EXPIRED_JOB_LEASE',
        severity: 'WARNING',
        resourceId: rJob.jobId,
        actionTaken: `Transitioned expired ${rJob.jobType} job to ${rJob.status}.`,
        recovered: true,
        detail: `Worker lease expired before completion (attempts=${rJob.attemptCount}/${rJob.maxAttempts}).`,
      });
    }

    await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step: 'reclaimed_expired_leases',
      detail: { reclaimedCount: reclaimedJobIds.length },
      nowMs,
    });

    // 2. Detect & cancel duplicate queued/retry jobs with identical idempotency keys
    const allJobs = await persistenceStore.listJobsByProject({
      projectId,
      limit: 100,
    });
    const seenActiveKeys = new Set<string>();
    for (const j of allJobs) {
      if (
        j.jobId === job.jobId ||
        !j.idempotencyKey ||
        j.status === 'COMPLETED' ||
        j.status === 'FAILED' ||
        j.status === 'CANCELLED'
      ) {
        continue;
      }
      const compositeKey = `${j.jobType}:${j.idempotencyKey}`;
      if (seenActiveKeys.has(compositeKey)) {
        await persistenceStore.saveJobUnchecked({
          ...j,
          status: 'CANCELLED',
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: nowIso,
          completedAt: nowIso,
        });
        diagnostics.push({
          kind: 'DUPLICATE_ACTIVE_JOB',
          severity: 'WARNING',
          resourceId: j.jobId,
          actionTaken: 'Cancelled duplicate active persistence job.',
          recovered: true,
          detail: `Duplicate active job for ${compositeKey}.`,
        });
      } else {
        seenActiveKeys.add(compositeKey);
      }
    }

    // 3. Recover stuck SAVING/SYNCING flags on projectSyncStates when no live job holds a lease
    const syncState = await persistenceStore.getSyncState(projectId);
    if (syncState) {
      const hasLiveAutosave = allJobs.some(
        (j) => j.jobType === 'AUTOSAVE' && j.status === 'RUNNING' && j.leaseExpiresAt && Date.parse(j.leaseExpiresAt) > nowMs
      );
      const hasLiveSync = allJobs.some(
        (j) => j.jobType === 'SYNC' && j.status === 'RUNNING' && j.leaseExpiresAt && Date.parse(j.leaseExpiresAt) > nowMs
      );

      let needsSyncStateSave = false;
      const patchedSyncState = { ...syncState };

      if (syncState.saveStatus === 'SAVING' && !hasLiveAutosave) {
        patchedSyncState.saveStatus = 'FAILED';
        patchedSyncState.pendingSaveOperationIds = [];
        patchedSyncState.lastError =
          'Interrupted autosave detected during crash recovery; marked FAILED for safe retry.';
        needsSyncStateSave = true;
        diagnostics.push({
          kind: 'INTERRUPTED_AUTOSAVE',
          severity: 'WARNING',
          resourceId: projectId,
          actionTaken: 'Transitioned stuck SAVING status to FAILED.',
          recovered: true,
          detail: 'No active autosave worker holds an unexpired lease.',
        });
      }

      if (syncState.syncStatus === 'SYNCING' && !hasLiveSync) {
        patchedSyncState.syncStatus = 'FAILED';
        patchedSyncState.lastError =
          'Interrupted sync batch detected during crash recovery; marked FAILED for safe retry.';
        needsSyncStateSave = true;
        diagnostics.push({
          kind: 'INTERRUPTED_SYNC',
          severity: 'WARNING',
          resourceId: projectId,
          actionTaken: 'Transitioned stuck SYNCING status to FAILED.',
          recovered: true,
          detail: 'No active sync worker holds an unexpired lease.',
        });
      }

      if (needsSyncStateSave) {
        patchedSyncState.updatedAt = nowIso;
        await persistenceStore.saveSyncState(patchedSyncState);
      }
    }

    // 4. Inspect snapshots: fail stale PENDING/CREATING snapshots & quarantine CORRUPTED COMPLETE snapshots
    const snapshots = await persistenceStore.listAllSnapshotsByProject(projectId);
    const activeSnapshotStorageKeys = new Set<string>();

    for (const snap of snapshots) {
      if (snap.status === 'PENDING' || snap.status === 'CREATING') {
        const ageMs = nowMs - Date.parse(snap.updatedAt);
        if (ageMs >= staleThresholdMs) {
          await persistenceStore.updateSnapshotTransactional({
            snapshotId: snap.snapshotId,
            expectedStatuses: ['PENDING', 'CREATING'],
            patch: {
              status: 'FAILED',
              failureReason: 'Snapshot creation interrupted and exceeded staleness threshold.',
              updatedAt: nowIso,
            },
          });
          failedInterruptedSnapshotIds.push(snap.snapshotId);
          diagnostics.push({
            kind: 'INTERRUPTED_SNAPSHOT',
            severity: 'WARNING',
            resourceId: snap.snapshotId,
            actionTaken: 'Marked interrupted partial snapshot as FAILED.',
            recovered: true,
            detail: `Snapshot remained in ${snap.status} for ${Math.round(ageMs / 1000)}s.`,
          });
        } else {
          for (const f of snap.files) activeSnapshotStorageKeys.add(f.storageKey);
        }
        continue;
      }

      if (snap.status === 'COMPLETE') {
        if (!verifySnapshotIntegrity(snap)) {
          await persistenceStore.updateSnapshotTransactional({
            snapshotId: snap.snapshotId,
            expectedStatuses: ['COMPLETE'],
            patch: {
              status: 'CORRUPTED',
              failureReason: 'Manifest integrity checksum verification failed during recovery.',
              updatedAt: nowIso,
            },
          });
          quarantinedCorruptSnapshotIds.push(snap.snapshotId);
          diagnostics.push({
            kind: 'CORRUPT_SNAPSHOT_MANIFEST',
            severity: 'CRITICAL',
            resourceId: snap.snapshotId,
            actionTaken: 'Quarantined snapshot as CORRUPTED; active project state untouched.',
            recovered: false,
            detail: 'Computed SHA-256 manifest checksum did not match stored integrityChecksum.',
          });
          continue;
        }

        for (const f of snap.files) {
          activeSnapshotStorageKeys.add(f.storageKey);
        }
      }
    }

    await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step: 'audited_snapshots',
      detail: {
        failedInterruptedSnapshots: failedInterruptedSnapshotIds.length,
        quarantinedCorruptSnapshots: quarantinedCorruptSnapshotIds.length,
      },
      nowMs,
    });

    // 5. Verify live VFS file references against Storage (missing/hash mismatch) + detect true orphans
    const [liveFiles, allProjectStorageKeys] = await Promise.all([
      vfsStore.listFilesByProject(projectId),
      storage.listProjectObjectKeys(projectId),
    ]);

    const liveVfsStorageKeys = new Set(liveFiles.map((f) => f.storageKey));

    for (const file of liveFiles) {
      const obj = await storage.getObject({
        projectId,
        storageKey: file.storageKey,
      });
      if (!obj) {
        missingStorageKeys.push(file.storageKey);
        diagnostics.push({
          kind: 'MISSING_STORAGE_OBJECT',
          severity: 'CRITICAL',
          resourceId: file.fileId,
          actionTaken: 'Flagged missing Storage object; active metadata preserved for restore.',
          recovered: false,
          detail: `File "${file.name}" (${file.fileId}) references missing object "${file.storageKey}".`,
        });
        continue;
      }

      const actualHash = computeSha256Hex(obj.content);
      if (actualHash !== file.contentHash) {
        diagnostics.push({
          kind: 'HASH_MISMATCH_STORAGE_OBJECT',
          severity: 'CRITICAL',
          resourceId: file.fileId,
          actionTaken: 'Flagged Storage checksum mismatch; recommend restoring from verified snapshot.',
          recovered: false,
          detail: `File "${file.name}" (${file.fileId}) SHA-256 mismatch.`,
        });
      }
    }

    // Also verify Storage presence for COMPLETE snapshots
    for (const snapKey of activeSnapshotStorageKeys) {
      if (liveVfsStorageKeys.has(snapKey)) continue;
      const exists = await storage.objectExists({ projectId, storageKey: snapKey });
      if (!exists) {
        missingStorageKeys.push(snapKey);
        diagnostics.push({
          kind: 'MISSING_STORAGE_OBJECT',
          severity: 'CRITICAL',
          resourceId: snapKey,
          actionTaken: 'Flagged missing snapshot-referenced Storage object.',
          recovered: false,
          detail: `Active snapshot references missing Storage object "${snapKey}".`,
        });
      }
    }

    // Detect truly orphaned Storage keys (NOT referenced by live VFS AND NOT referenced by any active snapshot)
    for (const storageKey of allProjectStorageKeys) {
      if (
        !liveVfsStorageKeys.has(storageKey) &&
        !activeSnapshotStorageKeys.has(storageKey)
      ) {
        orphanedStorageKeys.push(storageKey);
        diagnostics.push({
          kind: 'ORPHANED_STORAGE_OBJECT',
          severity: 'INFO',
          resourceId: storageKey,
          actionTaken: 'Reported unreferenced Storage key (not auto-deleted during diagnostic recovery).',
          recovered: true,
          detail: `Object "${storageKey}" is not referenced by live VFS or any active snapshot.`,
        });
      }
    }

    const hasCriticalUnrecovered = diagnostics.some(
      (d) => d.severity === 'CRITICAL' && !d.recovered
    );
    const status: RecoveryReport['status'] = hasCriticalUnrecovered
      ? 'ATTENTION_REQUIRED'
      : diagnostics.length > 0
        ? 'RECOVERED'
        : 'CLEAN';

    const report: RecoveryReport = {
      projectId,
      recoveryJobId: job.jobId,
      status,
      reclaimedJobIds,
      failedInterruptedSnapshotIds,
      quarantinedCorruptSnapshotIds,
      missingStorageKeys,
      orphanedStorageKeys,
      diagnostics,
      activeProjectStatePreserved: true,
      executedAt: nowIso,
    };

    await completePersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      result: { report },
      nowMs,
    });

    await projectsStore.recordProjectActivity({
      activityId: `pact_${randomBytes(8).toString('hex')}`,
      projectId,
      ownerUid: project.ownerUid,
      actorUid: actor.uid,
      actorRole: actor.systemRole,
      eventType: 'PROJECT_RECOVERY_EXECUTED',
      metadata: {
        recoveryJobId: job.jobId,
        status,
        reclaimedJobs: reclaimedJobIds.length,
        failedSnapshots: failedInterruptedSnapshotIds.length,
        corruptSnapshots: quarantinedCorruptSnapshotIds.length,
        missingStorageObjects: missingStorageKeys.length,
      },
      createdAt: nowIso,
    });

    return {
      ok: true,
      report,
      idempotentReplay: false,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Project recovery failed.';
    await failOrRetryPersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      code: 'RECOVERY_EXECUTION_FAILED',
      message,
      step: 'recovery_scan',
      retryable: true,
      nowMs,
    });
    return {
      ok: false,
      status: 500,
      code: 'RECOVERY_EXECUTION_FAILED',
      error: message,
    };
  }
}
