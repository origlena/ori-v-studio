import type { ProjectsDataStore } from '@/server/projects/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import {
  DEFAULT_JOB_LEASE_MS,
  DEFAULT_JOB_MAX_ATTEMPTS,
  type PersistenceActor,
  type PersistenceDataStore,
  type PersistenceJobDocument,
  type PersistenceJobStatus,
  type PersistenceJobType,
} from './types';
import { generateLeaseToken, generatePersistenceJobId } from './validation';

export interface EnqueueJobInput {
  projectId: string;
  ownerUid: string;
  requestedByUid: string;
  jobType: PersistenceJobType;
  idempotencyKey?: string | null;
  priority?: number;
  maxAttempts?: number;
  payload?: Record<string, unknown>;
  nowMs?: number;
}

export interface EnqueueJobResult {
  job: PersistenceJobDocument;
  idempotentReplay: boolean;
}

/**
 * Module G — Durable Firestore-Backed Persistence Job Queue.
 *
 * Guarantees:
 * - No in-memory authoritative queue: every job, checkpoint, retry timer, and
 *   worker lease lives in Firestore `projectPersistenceJobs`.
 * - Idempotent enqueueing keyed on `(projectId, jobType, idempotencyKey)`.
 * - Transactional lease acquisition (`acquireJobLeaseTransactional`) prevents
 *   duplicate workers from running the same job concurrently.
 * - Expired leases can be safely reclaimed by another worker.
 * - Workers MUST verify `(workerId, leaseToken)` inside a transaction before
 *   committing any checkpoint or terminal status transition.
 */
export async function enqueuePersistenceJob(
  store: PersistenceDataStore,
  input: EnqueueJobInput
): Promise<EnqueueJobResult> {
  if (input.idempotencyKey) {
    const existing = await store.findJobByIdempotencyKey(
      input.projectId,
      input.jobType,
      input.idempotencyKey
    );
    if (existing) {
      return { job: existing, idempotentReplay: true };
    }
  }

  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  const job: PersistenceJobDocument = {
    jobId: generatePersistenceJobId(),
    projectId: input.projectId,
    ownerUid: input.ownerUid,
    requestedByUid: input.requestedByUid,
    jobType: input.jobType,
    status: 'QUEUED',
    idempotencyKey: input.idempotencyKey ?? null,
    priority: input.priority ?? 5,
    attemptCount: 0,
    maxAttempts: Math.max(1, Math.min(20, input.maxAttempts ?? DEFAULT_JOB_MAX_ATTEMPTS)),
    leaseOwner: null,
    leaseToken: null,
    leaseAcquiredAt: null,
    leaseExpiresAt: null,
    nextRetryAt: null,
    checkpoints: [],
    payload: input.payload ?? {},
    result: null,
    lastError: null,
    errorHistory: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
  };

  const created = await store.createJob(job);
  return { job: created, idempotentReplay: false };
}

export async function acquirePersistenceJobLease(
  store: PersistenceDataStore,
  input: {
    jobId: string;
    workerId: string;
    leaseDurationMs?: number;
    nowMs?: number;
  }
): Promise<
  | {
      ok: true;
      job: PersistenceJobDocument;
      leaseToken: string;
      reclaimedExpiredLease: boolean;
    }
  | {
      ok: false;
      code: 'NOT_FOUND' | 'ALREADY_LEASED' | 'NOT_RUNNABLE';
      message: string;
    }
> {
  const leaseToken = generateLeaseToken();
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  const leaseDurationMs = Math.max(
    1_000,
    Math.min(10 * 60_000, input.leaseDurationMs ?? DEFAULT_JOB_LEASE_MS)
  );

  const res = await store.acquireJobLeaseTransactional({
    jobId: input.jobId,
    workerId: input.workerId,
    leaseToken,
    leaseDurationMs,
    nowIso,
  });

  if (!res.ok) return res;
  return {
    ok: true,
    job: res.job,
    leaseToken,
    reclaimedExpiredLease: res.reclaimedExpiredLease,
  };
}

export async function renewPersistenceJobLease(
  store: PersistenceDataStore,
  input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    leaseDurationMs?: number;
    nowMs?: number;
  }
) {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseDurationMs = Math.max(
    1_000,
    Math.min(10 * 60_000, input.leaseDurationMs ?? DEFAULT_JOB_LEASE_MS)
  );
  const newExpiresAt = new Date(nowMs + leaseDurationMs).toISOString();

  return store.updateJobWithLeaseCheckTransactional({
    jobId: input.jobId,
    workerId: input.workerId,
    leaseToken: input.leaseToken,
    nowIso,
    mutate: (job) => ({
      ...job,
      leaseExpiresAt: newExpiresAt,
      updatedAt: nowIso,
    }),
  });
}

export async function recordJobCheckpoint(
  store: PersistenceDataStore,
  input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    step: string;
    detail?: Record<string, string | number | boolean | null>;
    extendLeaseMs?: number;
    nowMs?: number;
  }
) {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExtendMs = input.extendLeaseMs ?? DEFAULT_JOB_LEASE_MS;
  const newExpiresAt = new Date(nowMs + leaseExtendMs).toISOString();

  return store.updateJobWithLeaseCheckTransactional({
    jobId: input.jobId,
    workerId: input.workerId,
    leaseToken: input.leaseToken,
    nowIso,
    mutate: (job) => {
      const filtered = job.checkpoints.filter((cp) => cp.step !== input.step);
      return {
        ...job,
        checkpoints: [
          ...filtered,
          {
            step: input.step,
            completedAt: nowIso,
            ...(input.detail ? { detail: input.detail } : {}),
          },
        ],
        leaseExpiresAt: newExpiresAt,
        updatedAt: nowIso,
      };
    },
  });
}

export async function completePersistenceJob(
  store: PersistenceDataStore,
  input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    result?: Record<string, unknown>;
    nowMs?: number;
  }
) {
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  return store.updateJobWithLeaseCheckTransactional({
    jobId: input.jobId,
    workerId: input.workerId,
    leaseToken: input.leaseToken,
    nowIso,
    mutate: (job) => ({
      ...job,
      status: 'COMPLETED',
      result: input.result ?? job.result ?? {},
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      nextRetryAt: null,
      completedAt: nowIso,
      updatedAt: nowIso,
    }),
  });
}

export function computeRetryBackoffMs(attemptCount: number, baseMs = 2_000): number {
  const exponent = Math.max(0, Math.min(8, attemptCount - 1));
  return Math.min(15 * 60_000, baseMs * Math.pow(2, exponent));
}

export async function failOrRetryPersistenceJob(
  store: PersistenceDataStore,
  input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    code: string;
    message: string;
    step?: string;
    retryable?: boolean;
    baseBackoffMs?: number;
    nowMs?: number;
  }
) {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return store.updateJobWithLeaseCheckTransactional({
    jobId: input.jobId,
    workerId: input.workerId,
    leaseToken: input.leaseToken,
    nowIso,
    mutate: (job) => {
      const errorEntry = {
        attempt: job.attemptCount,
        code: input.code,
        message: input.message.slice(0, 300),
        ...(input.step ? { step: input.step } : {}),
        occurredAt: nowIso,
      };
      const canRetry =
        (input.retryable ?? true) && job.attemptCount < job.maxAttempts;
      const nextStatus: PersistenceJobStatus = canRetry ? 'RETRY_WAIT' : 'FAILED';
      const nextRetryAt = canRetry
        ? new Date(
            nowMs + computeRetryBackoffMs(job.attemptCount, input.baseBackoffMs)
          ).toISOString()
        : null;

      return {
        ...job,
        status: nextStatus,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        nextRetryAt,
        lastError: errorEntry,
        errorHistory: [...job.errorHistory.slice(-19), errorEntry],
        updatedAt: nowIso,
        completedAt: nextStatus === 'FAILED' ? nowIso : null,
      };
    },
  });
}

export async function cancelPersistenceJob(
  store: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string,
  jobId: string,
  nowMs?: number
): Promise<
  | { ok: true; job: PersistenceJobDocument }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string }
> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const existing = await store.getJobById(jobId);
  if (!existing || existing.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'JOB_NOT_FOUND',
      error: 'Persistence job not found for this project.',
    };
  }

  if (existing.status === 'COMPLETED' || existing.status === 'CANCELLED') {
    return {
      ok: false,
      status: 409,
      code: 'JOB_TERMINAL_STATE',
      error: `Cannot cancel job in ${existing.status} state.`,
    };
  }

  const nowIso = new Date(nowMs ?? Date.now()).toISOString();
  const updated = await store.saveJobUnchecked({
    ...existing,
    status: 'CANCELLED',
    leaseOwner: null,
    leaseToken: null,
    leaseExpiresAt: null,
    nextRetryAt: null,
    updatedAt: nowIso,
    completedAt: nowIso,
  });

  return { ok: true, job: updated };
}

export async function getProjectPersistenceJob(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string,
  jobId: string
): Promise<
  | { ok: true; job: PersistenceJobDocument }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string }
> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const job = await persistenceStore.getJobById(jobId);
  if (!job || job.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'JOB_NOT_FOUND',
      error: 'Persistence job not found in this project.',
    };
  }

  return { ok: true, job };
}

export async function reclaimExpiredPersistenceJobs(
  store: PersistenceDataStore,
  projectId: string,
  nowMs?: number
): Promise<PersistenceJobDocument[]> {
  const nowIso = new Date(nowMs ?? Date.now()).toISOString();
  return store.reclaimExpiredLeasesForProject({ projectId, nowIso });
}
