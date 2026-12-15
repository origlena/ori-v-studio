# ORI V STUDIO — Project Persistence Failure & Recovery Runbook

**Scope:** Incident triage and deterministic recovery for Autosave, Snapshots, Restore, Sync, Jobs, and Storage integrity  
**Primary Recovery Entrypoint:** `runProjectFailureRecovery()` (`server/persistence/recovery.service.ts`)

---

## 1. General Recovery Principles

1. **Never delete Storage blobs manually** before verifying both `projectFiles` and `projectSnapshots` reference counts (`isStorageKeyProtectedBySnapshots`).
2. **Recovery operations are idempotent**: Re-running `runProjectFailureRecovery()` on an already-recovered project produces zero redundant mutations.
3. **Never force a failed snapshot to `COMPLETE`**: Corrupt or incomplete snapshots must remain `FAILED` or `CORRUPTED`.
4. **Always inspect `projectActivity` and `projectPersistenceJobs` checkpoints** before retrying a failed restore.

---

## 2. Failure Scenarios & Deterministic Procedures

### Scenario 1: Worker Crashed Mid-Job (Expired Lease)
- **Symptoms**: Job stuck in `RUNNING` with `leaseExpiresAt < now`; client sees `409 SYNC_IN_PROGRESS` or stalled restore.
- **Automated Recovery**:
  1. Run `runProjectFailureRecovery(persistenceStore, projectsStore, vfsStore, storage, adminActor, projectId)`.
  2. `reclaimExpiredPersistenceJobs()` transitions expired `RUNNING` jobs to `RETRY_WAIT` (if `attemptCount < maxAttempts`) or `FAILED` and clears `leaseOwner`/`leaseToken`.
  3. Any zombie worker still holding the old `leaseToken` is deterministically rejected with `LEASE_LOST`.
  4. For `RESTORE` jobs, re-submit `POST /api/projects/[id]/restore` with `{ retryJobId: "<jobId>", snapshotId: "<snapId>", expectedVersion: <currentVersion> }`.

### Scenario 2: Interrupted Snapshot Capture (`PENDING` / `CREATING`)
- **Symptoms**: Snapshot remains `PENDING` or `CREATING` past `staleThresholdMs` (default 10 minutes).
- **Automated Recovery**:
  1. `runProjectFailureRecovery()` transitions stale `PENDING`/`CREATING` snapshots to `FAILED` with an explicit `failureReason`.
  2. Because Phase 06 snapshots reuse immutable Phase 05 content revisions, no live VFS files are harmed.
  3. Trigger a fresh `POST /api/projects/[id]/snapshots` once live state is quiescent.

### Scenario 3: Stuck `SAVING` or `SYNCING` State
- **Symptoms**: `GET /api/projects/[id]/save-status` or `GET /api/projects/[id]/sync` reports `SAVING` or `SYNCING` with no active unexpired job.
- **Automated Recovery**:
  1. `runProjectFailureRecovery()` verifies zero active unexpired `AUTOSAVE` or `SYNC` jobs remain.
  2. Resets `saveStatus` and/or `syncStatus` to `FAILED` (never silently to `SAVED`/`SYNCED`) and sets a diagnostic `lastError`.
  3. Client can safely retry with the latest `serverVersion`.

### Scenario 4: Corrupt Snapshot Manifest (`SNAPSHOT_INTEGRITY_FAILED`)
- **Symptoms**: `GET /api/projects/[id]/snapshots/[snapshotId]` or `POST /api/projects/[id]/restore` returns `409 SNAPSHOT_INTEGRITY_FAILED`.
- **Procedure**:
  1. Run `runProjectFailureRecovery()` — the snapshot is automatically quarantined from `COMPLETE` to `CORRUPTED`.
  2. Do **NOT** attempt to restore from a `CORRUPTED` snapshot.
  3. Run `verifySnapshotEndToEndIntegrity()` on adjacent snapshots (such as the most recent `PRE_RESTORE` or `MILESTONE` snapshot) to select a verified restore point.

### Scenario 5: Missing or Hash-Mismatched Firebase Storage Object
- **Symptoms**: `SNAPSHOT_STORAGE_MISSING`, `RESTORE_STORAGE_MISSING`, or `missingLiveFileStorageKeys` / `corruptLiveFileStorageKeys` reported by `runProjectFailureRecovery()`.
- **Procedure**:
  1. **Restore safety**: `restoreProjectFromSnapshot()` checks all Storage blobs *before* mutating live state, so a missing blob aborts cleanly without harming the active project.
  2. Check Firebase Storage bucket soft-delete/object versioning in `analytical-portfolio-xqmt3.firebasestorage.app` for the missing `projects/{projectId}/vfs/{fileId}/{contentRevisionId}` key.
  3. If the live file is missing its latest blob, inspect `GET /api/projects/[id]/snapshots` for the newest intact snapshot (`verifySnapshotEndToEndIntegrity()`) and restore from it.

### Scenario 6: Partial Restore Failure
- **Symptoms**: `POST /api/projects/[id]/restore` fails mid-way after creating the `PRE_RESTORE` snapshot.
- **Procedure**:
  1. Inspect `GET /api/projects/[id]/persistence/jobs/[jobId]` to see the last recorded checkpoint (`pre_restore_snapshot_created`, `directories_staged`, `files_staged`, `metadata_switched`).
  2. Fix the underlying cause (e.g., transient Storage/Firestore outage or stale `expectedVersion`).
  3. Retry using `retryJobId` with the current `expectedVersion`, OR restore back to the automatically created `preRestoreSnapshotId`.

### Scenario 7: Unreferenced Storage Objects (Orphans)
- **Symptoms**: `runProjectFailureRecovery()` lists keys in `unreferencedStorageKeys`.
- **Procedure**:
  1. Recovery intentionally **detects and reports** unreferenced keys without blindly deleting them during an incident.
  2. Confirm no `PENDING`/`CREATING` snapshots or in-flight VFS copy/upload operations are active for the project.
  3. Run `executeRetentionCleanup()` or a verified operator cleanup after confirming zero references in both `projectFiles` and `projectSnapshots`.
