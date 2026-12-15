import { type Firestore } from 'firebase-admin/firestore';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import type {
  ConflictStatus,
  PersistenceDataStore,
  PersistenceJobDocument,
  PersistenceJobStatus,
  PersistenceJobType,
  PersistencePaginatedResponse,
  ProjectConflictDocument,
  ProjectSnapshotDocument,
  ProjectSyncStateDocument,
  SnapshotRetentionPolicyDocument,
  SnapshotScheduleDocument,
  SnapshotStatus,
} from './types';
import { computeRetryBackoffMs } from './job-queue.service';

/**
 * Production Cloud Firestore Admin implementation of `PersistenceDataStore`
 * targeting the named ORI V STUDIO database
 * (`ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`).
 *
 * Uses real Firestore transactions for:
 * - Job lease acquisition & expired lease reclamation (`acquireJobLeaseTransactional`)
 * - Lease-verified checkpointing & status transitions (`updateJobWithLeaseCheckTransactional`)
 * - Snapshot state transitions (`updateSnapshotTransactional`)
 */
export class FirestorePersistenceDataStore implements PersistenceDataStore {
  constructor(private readonly db: Firestore) {}

  private get snapshotsCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.PROJECT_SNAPSHOTS);
  }

  private get jobsCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.PROJECT_PERSISTENCE_JOBS);
  }

  private get syncStatesCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.PROJECT_SYNC_STATES);
  }

  private get conflictsCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.PROJECT_CONFLICTS);
  }

  private get schedulesCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.SNAPSHOT_SCHEDULES);
  }

  private get retentionCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.SNAPSHOT_RETENTION_POLICIES);
  }

  // ------------------------------------------------------------------
  // Snapshots
  // ------------------------------------------------------------------

  async createSnapshot(
    snapshot: ProjectSnapshotDocument
  ): Promise<ProjectSnapshotDocument> {
    await this.snapshotsCol.doc(snapshot.snapshotId).set(snapshot);
    return snapshot;
  }

  async getSnapshotById(
    snapshotId: string
  ): Promise<ProjectSnapshotDocument | null> {
    const snap = await this.snapshotsCol.doc(snapshotId).get();
    if (!snap.exists) return null;
    return snap.data() as ProjectSnapshotDocument;
  }

  async findSnapshotByIdempotencyKey(
    projectId: string,
    idempotencyKey: string
  ): Promise<ProjectSnapshotDocument | null> {
    const querySnap = await this.snapshotsCol
      .where('projectId', '==', projectId)
      .where('idempotencyKey', '==', idempotencyKey)
      .limit(1)
      .get();
    if (querySnap.empty) return null;
    return querySnap.docs[0]!.data() as ProjectSnapshotDocument;
  }

  async listSnapshotsByProject(input: {
    projectId: string;
    limit: number;
    cursor?: string;
    status?: SnapshotStatus;
    includeFailed?: boolean;
  }): Promise<PersistencePaginatedResponse<ProjectSnapshotDocument>> {
    let query = this.snapshotsCol.where('projectId', '==', input.projectId);
    if (input.status) {
      query = query.where('status', '==', input.status);
    }
    query = query.orderBy('createdAt', 'desc');

    const snap = await query.limit(200).get();
    let all = snap.docs.map((d) => d.data() as ProjectSnapshotDocument);
    if (!input.status && !input.includeFailed) {
      all = all.filter((s) => s.status === 'COMPLETE');
    }

    let startIdx = 0;
    if (input.cursor) {
      const idx = all.findIndex((s) => s.snapshotId === input.cursor);
      startIdx = idx >= 0 ? idx + 1 : all.length;
    }

    const slice = all.slice(startIdx, startIdx + input.limit);
    const hasMore = startIdx + slice.length < all.length;
    const nextCursor =
      hasMore && slice.length > 0 ? slice[slice.length - 1]!.snapshotId : null;

    return {
      items: slice,
      nextCursor,
      hasMore,
      count: slice.length,
    };
  }

  async listAllSnapshotsByProject(
    projectId: string
  ): Promise<ProjectSnapshotDocument[]> {
    const snap = await this.snapshotsCol
      .where('projectId', '==', projectId)
      .orderBy('createdAt', 'desc')
      .get();
    return snap.docs.map((d) => d.data() as ProjectSnapshotDocument);
  }

  async updateSnapshotTransactional(input: {
    snapshotId: string;
    expectedStatuses?: SnapshotStatus[];
    patch: Partial<
      Pick<
        ProjectSnapshotDocument,
        | 'status'
        | 'integrityChecksum'
        | 'protected'
        | 'retentionTag'
        | 'expiresAt'
        | 'failureReason'
        | 'updatedAt'
        | 'completedAt'
        | 'directories'
        | 'files'
        | 'fileCount'
        | 'directoryCount'
        | 'totalBytes'
      >
    >;
  }): Promise<
    | { ok: true; snapshot: ProjectSnapshotDocument }
    | { ok: false; code: 'NOT_FOUND' | 'INVALID_TRANSITION'; message: string }
  > {
    const ref = this.snapshotsCol.doc(input.snapshotId);
    return this.db.runTransaction(async (tx) => {
      const docSnap = await tx.get(ref);
      if (!docSnap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Snapshot not found.',
        };
      }
      const existing = docSnap.data() as ProjectSnapshotDocument;
      if (
        input.expectedStatuses &&
        !input.expectedStatuses.includes(existing.status)
      ) {
        return {
          ok: false as const,
          code: 'INVALID_TRANSITION' as const,
          message: `Snapshot status is ${existing.status}, expected one of ${input.expectedStatuses.join(', ')}.`,
        };
      }

      const updated: ProjectSnapshotDocument = {
        ...existing,
        ...input.patch,
      };
      tx.set(ref, updated);
      return { ok: true as const, snapshot: updated };
    });
  }

  async deleteSnapshotDocument(snapshotId: string): Promise<boolean> {
    const ref = this.snapshotsCol.doc(snapshotId);
    const snap = await ref.get();
    if (!snap.exists) return false;
    await ref.delete();
    return true;
  }

  async countActiveSnapshotsReferencingStorageKey(
    projectId: string,
    storageKey: string,
    excludeSnapshotIds: string[] = []
  ): Promise<number> {
    const excludeSet = new Set(excludeSnapshotIds);
    const all = await this.listAllSnapshotsByProject(projectId);
    let count = 0;
    for (const snap of all) {
      if (excludeSet.has(snap.snapshotId)) continue;
      if (
        snap.status !== 'COMPLETE' &&
        snap.status !== 'PENDING' &&
        snap.status !== 'CREATING'
      ) {
        continue;
      }
      if (snap.files.some((f) => f.storageKey === storageKey)) {
        count += 1;
      }
    }
    return count;
  }

  // ------------------------------------------------------------------
  // Sync & Autosave State
  // ------------------------------------------------------------------

  async getSyncState(projectId: string): Promise<ProjectSyncStateDocument | null> {
    const snap = await this.syncStatesCol.doc(projectId).get();
    if (!snap.exists) return null;
    return snap.data() as ProjectSyncStateDocument;
  }

  async saveSyncState(
    state: ProjectSyncStateDocument
  ): Promise<ProjectSyncStateDocument> {
    await this.syncStatesCol.doc(state.projectId).set(state);
    return state;
  }

  // ------------------------------------------------------------------
  // Conflicts
  // ------------------------------------------------------------------

  async createConflict(
    conflict: ProjectConflictDocument
  ): Promise<ProjectConflictDocument> {
    await this.conflictsCol.doc(conflict.conflictId).set(conflict);
    return conflict;
  }

  async getConflictById(
    conflictId: string
  ): Promise<ProjectConflictDocument | null> {
    const snap = await this.conflictsCol.doc(conflictId).get();
    if (!snap.exists) return null;
    return snap.data() as ProjectConflictDocument;
  }

  async listConflictsByProject(input: {
    projectId: string;
    status?: ConflictStatus;
    limit: number;
    cursor?: string;
  }): Promise<PersistencePaginatedResponse<ProjectConflictDocument>> {
    let query = this.conflictsCol.where('projectId', '==', input.projectId);
    if (input.status) {
      query = query.where('status', '==', input.status);
    }
    query = query.orderBy('createdAt', 'desc');

    const snap = await query.limit(200).get();
    const all = snap.docs.map((d) => d.data() as ProjectConflictDocument);

    let startIdx = 0;
    if (input.cursor) {
      const idx = all.findIndex((c) => c.conflictId === input.cursor);
      startIdx = idx >= 0 ? idx + 1 : all.length;
    }

    const slice = all.slice(startIdx, startIdx + input.limit);
    const hasMore = startIdx + slice.length < all.length;
    const nextCursor =
      hasMore && slice.length > 0 ? slice[slice.length - 1]!.conflictId : null;

    return {
      items: slice,
      nextCursor,
      hasMore,
      count: slice.length,
    };
  }

  async updateConflict(
    conflict: ProjectConflictDocument
  ): Promise<ProjectConflictDocument> {
    await this.conflictsCol.doc(conflict.conflictId).set(conflict);
    return conflict;
  }

  // ------------------------------------------------------------------
  // Durable Persistence Job Queue (Transactional Worker Leasing)
  // ------------------------------------------------------------------

  async createJob(job: PersistenceJobDocument): Promise<PersistenceJobDocument> {
    await this.jobsCol.doc(job.jobId).set(job);
    return job;
  }

  async getJobById(jobId: string): Promise<PersistenceJobDocument | null> {
    const snap = await this.jobsCol.doc(jobId).get();
    if (!snap.exists) return null;
    return snap.data() as PersistenceJobDocument;
  }

  async findJobByIdempotencyKey(
    projectId: string,
    jobType: PersistenceJobType,
    idempotencyKey: string
  ): Promise<PersistenceJobDocument | null> {
    const snap = await this.jobsCol
      .where('projectId', '==', projectId)
      .where('jobType', '==', jobType)
      .where('idempotencyKey', '==', idempotencyKey)
      .limit(1)
      .get();
    if (snap.empty) return null;
    return snap.docs[0]!.data() as PersistenceJobDocument;
  }

  async listJobsByProject(input: {
    projectId: string;
    jobType?: PersistenceJobType;
    status?: PersistenceJobStatus;
    limit: number;
  }): Promise<PersistenceJobDocument[]> {
    let query = this.jobsCol.where('projectId', '==', input.projectId);
    if (input.jobType) {
      query = query.where('jobType', '==', input.jobType);
    }
    if (input.status) {
      query = query.where('status', '==', input.status);
    }
    const snap = await query.orderBy('createdAt', 'desc').limit(input.limit).get();
    return snap.docs.map((d) => d.data() as PersistenceJobDocument);
  }

  async acquireJobLeaseTransactional(input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    leaseDurationMs: number;
    nowIso: string;
  }): Promise<
    | { ok: true; job: PersistenceJobDocument; reclaimedExpiredLease: boolean }
    | { ok: false; code: 'NOT_FOUND' | 'ALREADY_LEASED' | 'NOT_RUNNABLE'; message: string }
  > {
    const ref = this.jobsCol.doc(input.jobId);
    const nowMs = Date.parse(input.nowIso);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Persistence job not found.',
        };
      }

      const job = snap.data() as PersistenceJobDocument;
      if (
        job.status === 'COMPLETED' ||
        job.status === 'FAILED' ||
        job.status === 'CANCELLED'
      ) {
        return {
          ok: false as const,
          code: 'NOT_RUNNABLE' as const,
          message: `Job is in terminal state ${job.status}.`,
        };
      }

      if (
        job.status === 'RETRY_WAIT' &&
        job.nextRetryAt &&
        Date.parse(job.nextRetryAt) > nowMs
      ) {
        return {
          ok: false as const,
          code: 'NOT_RUNNABLE' as const,
          message: `Job is waiting for retry window at ${job.nextRetryAt}.`,
        };
      }

      let reclaimedExpiredLease = false;
      if (job.status === 'RUNNING') {
        const leaseExpiryMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : 0;
        if (leaseExpiryMs > nowMs) {
          return {
            ok: false as const,
            code: 'ALREADY_LEASED' as const,
            message: `Job is currently leased by worker "${job.leaseOwner}" until ${job.leaseExpiresAt}.`,
          };
        }
        reclaimedExpiredLease = true;
      }

      if (job.attemptCount >= job.maxAttempts) {
        const failed: PersistenceJobDocument = {
          ...job,
          status: 'FAILED',
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: input.nowIso,
          completedAt: input.nowIso,
        };
        tx.set(ref, failed);
        return {
          ok: false as const,
          code: 'NOT_RUNNABLE' as const,
          message: `Job exceeded maxAttempts (${job.maxAttempts}).`,
        };
      }

      const leased: PersistenceJobDocument = {
        ...job,
        status: 'RUNNING',
        attemptCount: job.attemptCount + 1,
        leaseOwner: input.workerId,
        leaseToken: input.leaseToken,
        leaseAcquiredAt: input.nowIso,
        leaseExpiresAt: new Date(nowMs + input.leaseDurationMs).toISOString(),
        nextRetryAt: null,
        updatedAt: input.nowIso,
      };
      tx.set(ref, leased);

      return {
        ok: true as const,
        job: leased,
        reclaimedExpiredLease,
      };
    });
  }

  async updateJobWithLeaseCheckTransactional(input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    nowIso: string;
    mutate: (job: PersistenceJobDocument) => PersistenceJobDocument;
  }): Promise<
    | { ok: true; job: PersistenceJobDocument }
    | { ok: false; code: 'NOT_FOUND' | 'LEASE_LOST' | 'INVALID_STATE'; message: string }
  > {
    const ref = this.jobsCol.doc(input.jobId);
    const nowMs = Date.parse(input.nowIso);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Persistence job not found.',
        };
      }

      const job = snap.data() as PersistenceJobDocument;
      if (job.status !== 'RUNNING') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Cannot commit progress for job in ${job.status} state.`,
        };
      }

      const leaseExpiryMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : 0;
      if (
        job.leaseOwner !== input.workerId ||
        job.leaseToken !== input.leaseToken ||
        leaseExpiryMs <= nowMs
      ) {
        return {
          ok: false as const,
          code: 'LEASE_LOST' as const,
          message:
            'Worker no longer holds an active valid lease for this persistence job.',
        };
      }

      const next = input.mutate(job);
      tx.set(ref, next);
      return { ok: true as const, job: next };
    });
  }

  async reclaimExpiredLeasesForProject(input: {
    projectId: string;
    nowIso: string;
  }): Promise<PersistenceJobDocument[]> {
    const nowMs = Date.parse(input.nowIso);
    const snap = await this.jobsCol
      .where('projectId', '==', input.projectId)
      .where('status', '==', 'RUNNING')
      .get();

    const reclaimed: PersistenceJobDocument[] = [];
    for (const doc of snap.docs) {
      const ref = doc.ref;
      const result = await this.db.runTransaction(async (tx) => {
        const fresh = await tx.get(ref);
        if (!fresh.exists) return null;
        const job = fresh.data() as PersistenceJobDocument;
        if (job.status !== 'RUNNING') return null;
        const expiryMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : 0;
        if (expiryMs > nowMs) return null;

        const canRetry = job.attemptCount < job.maxAttempts;
        const nextStatus: PersistenceJobStatus = canRetry ? 'RETRY_WAIT' : 'FAILED';
        const errRecord = {
          attempt: job.attemptCount,
          code: 'WORKER_LEASE_EXPIRED',
          message: `Worker "${job.leaseOwner ?? 'unknown'}" lease expired at ${job.leaseExpiresAt}.`,
          occurredAt: input.nowIso,
        };

        const updated: PersistenceJobDocument = {
          ...job,
          status: nextStatus,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          nextRetryAt: canRetry
            ? new Date(nowMs + computeRetryBackoffMs(job.attemptCount)).toISOString()
            : null,
          lastError: errRecord,
          errorHistory: [...job.errorHistory.slice(-19), errRecord],
          updatedAt: input.nowIso,
          completedAt: nextStatus === 'FAILED' ? input.nowIso : null,
        };
        tx.set(ref, updated);
        return updated;
      });

      if (result) reclaimed.push(result);
    }

    return reclaimed;
  }

  async saveJobUnchecked(
    job: PersistenceJobDocument
  ): Promise<PersistenceJobDocument> {
    await this.jobsCol.doc(job.jobId).set(job);
    return job;
  }

  // ------------------------------------------------------------------
  // Retention Policies & Durable Schedules
  // ------------------------------------------------------------------

  async getRetentionPolicy(
    projectId: string
  ): Promise<SnapshotRetentionPolicyDocument | null> {
    const snap = await this.retentionCol.doc(projectId).get();
    if (!snap.exists) return null;
    return snap.data() as SnapshotRetentionPolicyDocument;
  }

  async saveRetentionPolicy(
    policy: SnapshotRetentionPolicyDocument
  ): Promise<SnapshotRetentionPolicyDocument> {
    await this.retentionCol.doc(policy.projectId).set(policy);
    return policy;
  }

  async getSnapshotSchedule(
    projectId: string
  ): Promise<SnapshotScheduleDocument | null> {
    const snap = await this.schedulesCol.doc(projectId).get();
    if (!snap.exists) return null;
    return snap.data() as SnapshotScheduleDocument;
  }

  async saveSnapshotSchedule(
    schedule: SnapshotScheduleDocument
  ): Promise<SnapshotScheduleDocument> {
    await this.schedulesCol.doc(schedule.projectId).set(schedule);
    return schedule;
  }

  async listDueSchedules(
    nowIso: string,
    limit: number
  ): Promise<SnapshotScheduleDocument[]> {
    const snap = await this.schedulesCol
      .where('status', '==', 'ACTIVE')
      .where('nextRunAt', '<=', nowIso)
      .orderBy('nextRunAt', 'asc')
      .limit(limit)
      .get();
    return snap.docs.map((d) => d.data() as SnapshotScheduleDocument);
  }
}

export function createProductionPersistenceStore(): PersistenceDataStore | null {
  const db = getFirebaseAdminDb();
  if (!db) return null;
  return new FirestorePersistenceDataStore(db);
}
