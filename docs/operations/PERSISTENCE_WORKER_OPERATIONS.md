# ORI V STUDIO — Persistence Worker & Scheduler Operations Guide

**Scope:** Durable Job Queue (Module G), Scheduled Backups & Retention (Module H), and Lease Reclamation (Module I)  
**Production Deployment Status:** ON HOLD (Configuration prepared locally only)

---

## 1. Worker Leasing Protocol

Persistence jobs in `projectPersistenceJobs` never rely on in-memory locks or `setTimeout`/`setInterval` loops. Multiple stateless workers can safely execute concurrently using Firestore transactions:

1. **Enqueue**: `enqueuePersistenceJob()` writes a `PENDING` job (deduplicated by `(projectId, jobType, idempotencyKey)`).
2. **Acquire Lease**: `acquirePersistenceJobLease()` executes `acquireJobLeaseTransactional()`:
   - Rejects `COMPLETED`, `FAILED`, `CANCELLED`, or `RETRY_WAIT` jobs whose `nextRetryAt > now`.
   - Rejects `RUNNING` jobs whose `leaseExpiresAt > now` (`ALREADY_LEASED`).
   - Reclaims `RUNNING` jobs whose `leaseExpiresAt <= now` if `attemptCount < maxAttempts`.
   - Generates a unique `leaseToken` (`lease_<hex16>`), increments `attemptCount`, sets `leaseOwner = workerId`, and sets `leaseExpiresAt = now + leaseDurationMs` (default `60_000 ms`).
3. **Heartbeat / Lease Renewal**: Long-running jobs call `renewPersistenceJobLease()` before `leaseExpiresAt` using the exact `(workerId, leaseToken)` pair.
4. **Lease-Checked Checkpoints**: Every major step calls `recordJobCheckpoint()`, which transactionally verifies `status == 'RUNNING'`, `leaseOwner == workerId`, `leaseToken == leaseToken`, and `leaseExpiresAt > now`. If another worker reclaimed the job after a crash or network partition, the stale worker receives `LEASE_LOST` and must halt immediately.
5. **Completion / Retry**:
   - Success: `completePersistenceJob()` releases the lease and stores structured `result`.
   - Failure: `failOrRetryPersistenceJob()` records a structured `PersistenceJobErrorRecord` and either transitions to `RETRY_WAIT` with exponential backoff (`min(base * 2^(attempt-1), 300_000 ms)`) or terminal `FAILED` when `retryable == false` or `attemptCount >= maxAttempts`.

---

## 2. External Scheduler Triggers (No In-Memory Cron)

Because Next.js / Cloud Run instances are ephemeral and horizontally scaled, periodic tasks MUST be driven by an external scheduler (e.g., Cloud Scheduler or a dedicated worker container):

| Recurring Task | Recommended Cadence | Service Entrypoint |
| --- | --- | --- |
| Due scheduled backup snapshots | Every 5 minutes | `runDueScheduledSnapshots(persistenceStore, projectsStore, vfsStore, storage)` |
| Expired lease & stuck-state sweep | Every 5 minutes | `reclaimExpiredPersistenceJobs()` / `runProjectFailureRecovery()` |
| Snapshot retention cleanup | Daily per active project | `executeRetentionCleanup(persistenceStore, projectsStore, vfsStore, storage, actor, projectId)` |

### Scheduled Backup Execution Rules
- `listDueSchedules(nowIso, limit)` queries `snapshotSchedules` using composite index `(status ASC, nextRunAt ASC)`.
- For each due `ACTIVE` schedule:
  - Skips if the project is missing or not `ACTIVE` (automatically pauses the schedule).
  - Creates a `SCHEDULED` snapshot using deterministic idempotency key `sched:${scheduleId}:${nextRunAt}` so duplicate scheduler invocations never double-create snapshots.
  - Advances `nextRunAt` by `cadenceMinutes` and resets `consecutiveFailures = 0` on success, or increments `consecutiveFailures` on error while advancing `nextRunAt` to avoid hot failure loops.

---

## 3. Monitoring & Alerting Thresholds

| Metric / Signal | Collection / Field | Recommended Alert |
| --- | --- | --- |
| Expired worker leases | `projectPersistenceJobs` (`lastError.code == 'WORKER_LEASE_EXPIRED'`) | Alert if > 3 per 15 min |
| Terminal failed restore/snapshot jobs | `projectPersistenceJobs` (`status == 'FAILED'`) | Immediate operator page for `jobType == 'RESTORE'` |
| Quarantined corrupt snapshots | `projectSnapshots` (`status == 'CORRUPTED'`) | Immediate P1 alert |
| Missing Storage objects | `runProjectFailureRecovery()` `missingLiveFileStorageKeys.length > 0` | Immediate P1 alert |
| Scheduled backup consecutive failures | `snapshotSchedules` (`consecutiveFailures >= 3`) | P2 alert |
| Open unresolved conflicts | `projectConflicts` (`status == 'OPEN'`) | Informational / dashboard metric |

---

## 4. Environment & Deployment Prerequisites

Before running workers in production (when deployment hold is lifted):
1. Provide `FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, `FIREBASE_ADMIN_PRIVATE_KEY`, `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`, and `NEXT_PUBLIC_FIREBASE_DATABASE_ID` (`ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`).
2. Deploy updated `firestore.rules` and `firestore.indexes.json` (wait for all 11 Phase 06 composite indexes to reach `READY` state before enabling production traffic).
3. Verify `storage.rules` matches `analytical-portfolio-xqmt3.firebasestorage.app` and the named Firestore database ID.
