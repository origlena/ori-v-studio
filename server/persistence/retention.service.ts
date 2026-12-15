import { randomBytes } from 'node:crypto';
import type { ProjectsDataStore } from '@/server/projects/types';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
} from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import {
  assertSafeVfsStorageKey,
  computeSha256Hex,
} from '@/server/filesystem/path-utils';
import type {
  PersistenceActor,
  PersistenceDataStore,
  RetentionCleanupReport,
  SnapshotRetentionPolicyDocument,
  SnapshotScheduleDocument,
} from './types';
import {
  createDefaultRetentionPolicy,
  findImmutablePersistenceFields,
  generateScheduleId,
  updateRetentionPolicyRequestSchema,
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

export type RetentionPolicyOutcome =
  | {
      ok: true;
      policy: SnapshotRetentionPolicyDocument;
      schedule: SnapshotScheduleDocument | null;
      cleanupReport?: RetentionCleanupReport | null;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 500;
      code: string;
      error: string;
    };

/**
 * Shared Storage Reference Protection Helper:
 * Returns true if ANY active (`COMPLETE`, `PENDING`, `CREATING`) snapshot in the
 * project references `storageKey`. Used by Phase 05 VFS cleanup and Phase 06
 * retention cleanup to guarantee snapshot-backed Storage objects are NEVER deleted.
 */
export async function isStorageKeyProtectedBySnapshots(
  persistenceStore: PersistenceDataStore,
  projectId: string,
  storageKey: string,
  excludeSnapshotIds?: string[]
): Promise<boolean> {
  const count = await persistenceStore.countActiveSnapshotsReferencingStorageKey(
    projectId,
    storageKey,
    excludeSnapshotIds
  );
  return count > 0;
}

/**
 * Module H — Backup, Scheduling & Retention Policy Engine.
 *
 * Guarantees:
 * - Durable retention policies in `snapshotRetentionPolicies/{projectId}`.
 * - Durable external-scheduler-compatible records in `snapshotSchedules/{projectId}`
 *   (NEVER assumes Next.js runs continuously!).
 * - NEVER deletes `protected: true` snapshots.
 * - NEVER deletes the active recovery point (`activeSnapshotId`).
 * - NEVER deletes file revisions or Storage objects referenced by ANY active VFS
 *   file (including cross-project copies!) OR any remaining active snapshot.
 * - Verifies snapshot integrity & references before cleanup and executes inside
 *   a checkpointed, retry-safe `RETENTION` job.
 */
export async function getProjectRetentionPolicy(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string
): Promise<RetentionPolicyOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const nowIso = new Date().toISOString();
  const [existingPolicy, schedule] = await Promise.all([
    persistenceStore.getRetentionPolicy(projectId),
    persistenceStore.getSnapshotSchedule(projectId),
  ]);

  const policy =
    existingPolicy ??
    createDefaultRetentionPolicy(projectId, access.project.ownerUid, nowIso);

  return {
    ok: true,
    policy,
    schedule,
  };
}

export async function updateProjectRetentionPolicy(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  rawBody: unknown,
  options?: { nowMs?: number }
): Promise<RetentionPolicyOutcome> {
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

  const parsed = updateRetentionPolicyRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RETENTION_POLICY',
      error: parsed.error.issues[0]?.message ?? 'Invalid retention policy payload.',
    };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const existing =
    (await persistenceStore.getRetentionPolicy(projectId)) ??
    createDefaultRetentionPolicy(projectId, access.project.ownerUid, nowIso);

  const nextMax = parsed.data.maxSnapshots ?? existing.maxSnapshots;
  const nextMin = parsed.data.minRetainedSnapshots ?? existing.minRetainedSnapshots;
  if (nextMin > nextMax) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RETENTION_BOUNDS',
      error: `minRetainedSnapshots (${nextMin}) cannot exceed maxSnapshots (${nextMax}).`,
    };
  }

  const nextPolicy: SnapshotRetentionPolicyDocument = {
    ...existing,
    maxSnapshots: nextMax,
    retentionDays: parsed.data.retentionDays ?? existing.retentionDays,
    minRetainedSnapshots: nextMin,
    autoSnapshotEnabled:
      parsed.data.autoSnapshotEnabled ?? existing.autoSnapshotEnabled,
    autoSnapshotIntervalMinutes:
      parsed.data.autoSnapshotIntervalMinutes ??
      existing.autoSnapshotIntervalMinutes,
    protectPreRestoreSnapshots:
      parsed.data.protectPreRestoreSnapshots ??
      existing.protectPreRestoreSnapshots,
    updatedAt: nowIso,
  };

  const savedPolicy = await persistenceStore.saveRetentionPolicy(nextPolicy);

  // Sync durable snapshot schedule record (triggered by external Cloud Scheduler / worker)
  const existingSchedule = await persistenceStore.getSnapshotSchedule(projectId);
  const nextRunIso = new Date(
    nowMs + savedPolicy.autoSnapshotIntervalMinutes * 60 * 1000
  ).toISOString();

  const schedule: SnapshotScheduleDocument = existingSchedule
    ? {
        ...existingSchedule,
        status: savedPolicy.autoSnapshotEnabled ? 'ACTIVE' : 'DISABLED',
        intervalMinutes: savedPolicy.autoSnapshotIntervalMinutes,
        nextRunAt: savedPolicy.autoSnapshotEnabled
          ? existingSchedule.status === 'ACTIVE'
            ? existingSchedule.nextRunAt
            : nextRunIso
          : existingSchedule.nextRunAt,
        updatedAt: nowIso,
      }
    : {
        scheduleId: generateScheduleId(),
        projectId,
        ownerUid: access.project.ownerUid,
        status: savedPolicy.autoSnapshotEnabled ? 'ACTIVE' : 'DISABLED',
        intervalMinutes: savedPolicy.autoSnapshotIntervalMinutes,
        nextRunAt: nextRunIso,
        lastRunAt: null,
        lastSnapshotId: null,
        lastJobId: null,
        consecutiveFailures: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

  const savedSchedule = await persistenceStore.saveSnapshotSchedule(schedule);

  let cleanupReport: RetentionCleanupReport | null = null;
  if (parsed.data.runCleanupNow) {
    const cleanupRes = await executeRetentionCleanup(
      persistenceStore,
      projectsStore,
      vfsStore,
      storage,
      actor,
      projectId,
      {
        idempotencyKey: parsed.data.idempotencyKey,
        nowMs,
      }
    );
    if (!cleanupRes.ok) {
      return cleanupRes;
    }
    cleanupReport = cleanupRes.report;
  }

  return {
    ok: true,
    policy: (await persistenceStore.getRetentionPolicy(projectId)) ?? savedPolicy,
    schedule: savedSchedule,
    ...(cleanupReport ? { cleanupReport } : {}),
  };
}

export async function executeRetentionCleanup(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  options?: { idempotencyKey?: string; nowMs?: number; workerId?: string }
): Promise<
  | { ok: true; report: RetentionCleanupReport }
  | { ok: false; status: 403 | 404 | 409 | 500; code: string; error: string }
> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const project = access.project;

  const { job } = await enqueuePersistenceJob(persistenceStore, {
    projectId,
    ownerUid: project.ownerUid,
    requestedByUid: actor.uid,
    jobType: 'RETENTION',
    idempotencyKey: options?.idempotencyKey
      ? `retention:${options.idempotencyKey}`
      : null,
    payload: { projectId },
    nowMs,
  });

  if (job.status === 'COMPLETED' && job.result && job.result.report) {
    return {
      ok: true,
      report: job.result.report as RetentionCleanupReport,
    };
  }

  const workerId = options?.workerId ?? `retention-worker-${randomBytes(4).toString('hex')}`;
  const leaseRes = await acquirePersistenceJobLease(persistenceStore, {
    jobId: job.jobId,
    workerId,
    nowMs,
  });
  if (!leaseRes.ok) {
    return {
      ok: false,
      status: 409,
      code: 'RETENTION_JOB_LEASE_UNAVAILABLE',
      error: leaseRes.message,
    };
  }
  const leaseToken = leaseRes.leaseToken;

  try {
    const [policyOrNull, syncState, allSnapshots] = await Promise.all([
      persistenceStore.getRetentionPolicy(projectId),
      persistenceStore.getSyncState(projectId),
      persistenceStore.listAllSnapshotsByProject(projectId),
    ]);

    const policy =
      policyOrNull ??
      createDefaultRetentionPolicy(projectId, project.ownerUid, nowIso);

    const activeSnapshotId = syncState?.activeSnapshotId ?? null;

    // Step 1: Verify integrity of COMPLETE snapshots before making deletion decisions
    const completeSnapshots = allSnapshots
      .filter((s) => s.status === 'COMPLETE')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const corruptedSnapshotIds: string[] = [];
    let verifiedIntegrityCount = 0;

    for (const snap of completeSnapshots) {
      if (!verifySnapshotIntegrity(snap)) {
        corruptedSnapshotIds.push(snap.snapshotId);
        await persistenceStore.updateSnapshotTransactional({
          snapshotId: snap.snapshotId,
          expectedStatuses: ['COMPLETE'],
          patch: {
            status: 'CORRUPTED',
            failureReason: 'Detected corrupted snapshot manifest during retention integrity check.',
            updatedAt: nowIso,
          },
        });
      } else {
        verifiedIntegrityCount += 1;
      }
    }

    await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step: 'verified_snapshot_integrity',
      detail: {
        verifiedIntegrityCount,
        corruptedCount: corruptedSnapshotIds.length,
      },
      nowMs,
    });

    // Step 2: Determine eligible expired / over-limit snapshots while strictly protecting:
    //  - protected === true snapshots
    //  - activeSnapshotId recovery point
    //  - newest `minRetainedSnapshots` healthy snapshots
    const healthySnapshots = completeSnapshots.filter(
      (s) => !corruptedSnapshotIds.includes(s.snapshotId)
    );

    const preservedProtectedSnapshotIds: string[] = [];
    const preservedActiveSnapshotIds: string[] = [];
    const deleteCandidates: typeof healthySnapshots = [];

    healthySnapshots.forEach((snap, index) => {
      if (snap.protected) {
        preservedProtectedSnapshotIds.push(snap.snapshotId);
        return;
      }
      if (activeSnapshotId && snap.snapshotId === activeSnapshotId) {
        preservedActiveSnapshotIds.push(snap.snapshotId);
        return;
      }
      if (index < policy.minRetainedSnapshots) {
        return;
      }

      const isExpired = snap.expiresAt !== null && Date.parse(snap.expiresAt) <= nowMs;
      const isOverLimit = index >= policy.maxSnapshots;
      if (isExpired || isOverLimit) {
        deleteCandidates.push(snap);
      }
    });

    const deletedSnapshotIds: string[] = [];
    const candidateStorageKeys = new Set<string>();

    for (const candidate of deleteCandidates) {
      for (const fileEntry of candidate.files) {
        candidateStorageKeys.add(fileEntry.storageKey);
      }
      await persistenceStore.deleteSnapshotDocument(candidate.snapshotId);
      deletedSnapshotIds.push(candidate.snapshotId);
    }

    await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step: 'deleted_expired_snapshots',
      detail: { deletedSnapshots: deletedSnapshotIds.length },
      nowMs,
    });

    // Step 3: Reference-protected Storage cleanup — NEVER delete any Storage key
    // still referenced by ANY active VFS file OR ANY remaining active snapshot!
    const deletedStorageKeys: string[] = [];
    const preservedStorageKeys: string[] = [];

    for (const storageKey of candidateStorageKeys) {
      assertSafeVfsStorageKey(storageKey, projectId);

      const [vfsRefCount, snapshotRefCount] = await Promise.all([
        vfsStore.countFilesByStorageKey(storageKey),
        persistenceStore.countActiveSnapshotsReferencingStorageKey(
          projectId,
          storageKey
        ),
      ]);

      if (vfsRefCount > 0 || snapshotRefCount > 0) {
        preservedStorageKeys.push(storageKey);
        continue;
      }

      // Verify object actually exists before attempting deletion
      const exists = await storage.objectExists({ projectId, storageKey });
      if (exists) {
        const delRes = await storage.deleteObject({ projectId, storageKey });
        if (delRes.deleted) {
          deletedStorageKeys.push(storageKey);
        }
      }
    }

    await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step: 'cleanup_unreferenced_storage',
      detail: {
        deletedStorageKeys: deletedStorageKeys.length,
        preservedStorageKeys: preservedStorageKeys.length,
      },
      nowMs,
    });

    const report: RetentionCleanupReport = {
      projectId,
      jobId: job.jobId,
      evaluatedSnapshots: allSnapshots.length,
      deletedSnapshotIds,
      preservedProtectedSnapshotIds,
      preservedActiveSnapshotIds,
      deletedStorageKeys,
      preservedStorageKeys,
      verifiedIntegrityCount,
      corruptedSnapshotIds,
      executedAt: nowIso,
    };

    await persistenceStore.saveRetentionPolicy({
      ...policy,
      lastCleanupAt: nowIso,
      lastCleanupDeletedCount: deletedSnapshotIds.length,
      updatedAt: nowIso,
    });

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
      eventType: 'PROJECT_RETENTION_CLEANUP',
      metadata: {
        jobId: job.jobId,
        deletedSnapshotsCount: deletedSnapshotIds.length,
        preservedProtectedCount: preservedProtectedSnapshotIds.length,
        deletedStorageKeysCount: deletedStorageKeys.length,
        preservedStorageKeysCount: preservedStorageKeys.length,
        corruptedSnapshotsCount: corruptedSnapshotIds.length,
      },
      createdAt: nowIso,
    });

    return { ok: true, report };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Retention cleanup failed.';
    await failOrRetryPersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      code: 'RETENTION_CLEANUP_FAILED',
      message,
      step: 'retention_cleanup',
      retryable: true,
      nowMs,
    });
    return {
      ok: false,
      status: 500,
      code: 'RETENTION_CLEANUP_FAILED',
      error: message,
    };
  }
}

/**
 * External-scheduler / background-worker entrypoint that scans due
 * `snapshotSchedules` records and executes idempotent scheduled snapshots.
 * Never relies on an always-on Next.js web server!
 */
export async function runDueScheduledSnapshots(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  options?: { nowMs?: number; limit?: number; workerId?: string }
): Promise<{
  processedCount: number;
  createdSnapshotIds: string[];
  failedScheduleIds: string[];
}> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dueSchedules = await persistenceStore.listDueSchedules(
    nowIso,
    options?.limit ?? 20
  );

  const createdSnapshotIds: string[] = [];
  const failedScheduleIds: string[] = [];

  for (const schedule of dueSchedules) {
    const project = await projectsStore.getProjectById(schedule.projectId);
    if (!project || project.status !== 'ACTIVE') {
      await persistenceStore.saveSnapshotSchedule({
        ...schedule,
        status: 'PAUSED',
        updatedAt: nowIso,
      });
      continue;
    }

    const systemActor: PersistenceActor = {
      uid: project.ownerUid,
      email: null,
      name: 'Scheduled Backup Worker',
      systemRole: 'USER',
      accountStatus: 'ACTIVE',
    };

    const snapRes = await createProjectSnapshot(
      persistenceStore,
      projectsStore,
      vfsStore,
      storage,
      systemActor,
      schedule.projectId,
      {
        label: `Scheduled Backup v${project.version}`,
        notes: `Automated scheduled snapshot (${schedule.scheduleId}).`,
      },
      {
        triggerOverride: 'SCHEDULED',
        idempotencyKeyOverride: `sched:${schedule.scheduleId}:${schedule.nextRunAt}`,
        nowMs,
        workerId: options?.workerId,
      }
    );

    const nextRunAt = new Date(
      nowMs + schedule.intervalMinutes * 60 * 1000
    ).toISOString();

    if (snapRes.ok) {
      createdSnapshotIds.push(snapRes.snapshot.snapshotId);
      await persistenceStore.saveSnapshotSchedule({
        ...schedule,
        lastRunAt: nowIso,
        nextRunAt,
        lastSnapshotId: snapRes.snapshot.snapshotId,
        lastJobId: snapRes.jobId,
        consecutiveFailures: 0,
        updatedAt: nowIso,
      });
    } else {
      failedScheduleIds.push(schedule.scheduleId);
      await persistenceStore.saveSnapshotSchedule({
        ...schedule,
        lastRunAt: nowIso,
        nextRunAt,
        consecutiveFailures: schedule.consecutiveFailures + 1,
        updatedAt: nowIso,
      });
    }
  }

  return {
    processedCount: dueSchedules.length,
    createdSnapshotIds,
    failedScheduleIds,
  };
}

/**
 * Verifies a single snapshot's manifest integrity AND every referenced Storage
 * object's existence and SHA-256 hash.
 */
export async function verifySnapshotEndToEndIntegrity(
  persistenceStore: PersistenceDataStore,
  storage: VfsContentStorageAdapter,
  projectId: string,
  snapshotId: string
): Promise<{
  ok: boolean;
  manifestValid: boolean;
  missingStorageKeys: string[];
  mismatchedHashKeys: string[];
}> {
  const snapshot = await persistenceStore.getSnapshotById(snapshotId);
  if (!snapshot || snapshot.projectId !== projectId) {
    return {
      ok: false,
      manifestValid: false,
      missingStorageKeys: [],
      mismatchedHashKeys: [],
    };
  }

  const manifestValid = verifySnapshotIntegrity(snapshot);
  const missingStorageKeys: string[] = [];
  const mismatchedHashKeys: string[] = [];

  for (const fileEntry of snapshot.files) {
    const obj = await storage.getObject({
      projectId,
      storageKey: fileEntry.storageKey,
    });
    if (!obj) {
      missingStorageKeys.push(fileEntry.storageKey);
      continue;
    }
    if (computeSha256Hex(obj.content) !== fileEntry.contentHash) {
      mismatchedHashKeys.push(fileEntry.storageKey);
    }
  }

  return {
    ok:
      manifestValid &&
      missingStorageKeys.length === 0 &&
      mismatchedHashKeys.length === 0,
    manifestValid,
    missingStorageKeys,
    mismatchedHashKeys,
  };
}
