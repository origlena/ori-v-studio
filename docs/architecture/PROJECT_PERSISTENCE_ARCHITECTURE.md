# ORI V STUDIO — Project Persistence Architecture

**Version:** 1.0.0  
**Scope:** Phase 06 Persistence Engine layered over Phases 01–05  
**Database:** Named Cloud Firestore (`ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`)  
**Object Store:** Firebase Storage (`analytical-portfolio-xqmt3.firebasestorage.app`)

---

## 1. Layered Architecture & Ownership Boundaries

```
Next.js App Router API Routes (app/api/projects/[id]/*)
  │
  ├── Phase 01 Auth Guard (server/auth/auth-guard.ts: Bearer/Cookie + CSRF + Rate Limit)
  ├── Phase 02 RBAC & Account Status (server/users/role.service.ts)
  ├── Phase 04/05 Project Ownership & Isolation (server/filesystem/permissions.service.ts)
  │
  ▼
Phase 06 Persistence Services (server/persistence/*.service.ts)
  ├── autosave.service.ts   ──► validates VFS refs/hashes + updates project + syncState
  ├── snapshot.service.ts   ──► staged PENDING→CREATING→COMPLETE + SHA-256 manifest
  ├── history.service.ts    ──► merges Phase 04 projectRevisions + Phase 06 projectSnapshots
  ├── restore.service.ts    ──► 13-step restore + mandatory PRE_RESTORE + atomic pointer switch
  ├── sync.service.ts       ──► ordered idempotent ops + conflict capture + Phase 05 line diff
  ├── conflict.service.ts   ──► ACCEPT_SERVER / ACCEPT_CLIENT / MANUAL_MERGE (new crev_)
  ├── job-queue.service.ts  ──► transactional worker leases + checkpoints + exponential backoff
  ├── retention.service.ts  ──► durable snapshotSchedules + reference-safe cleanup
  └── recovery.service.ts   ──► expired leases + stale snapshots + corrupt manifests + orphans
  │
  ▼
PersistenceDataStore (server/persistence/firestore-adapter.ts)
  ├── Firestore Transactions (job leases, lease-checked checkpoints, snapshot transitions)
  └── Shared Phase 05 Storage Objects (projects/{projectId}/vfs/{fileId}/{contentRevisionId})
```

---

## 2. Data Model & Content Deduplication

### Canonical Snapshot Manifest (`projectSnapshots/{snapshotId}`)
- **Immutable once `COMPLETE`**: Captures `metadata` (`ProjectMetadataSnapshot`), sorted `directories` (`SnapshotDirectoryEntry[]`), and sorted `files` (`SnapshotFileEntry[]`).
- **Content Reuse (Zero Duplication)**: Each `SnapshotFileEntry` points directly to the immutable Phase 05 `storageKey` (`projects/{projectId}/vfs/{fileId}/{contentRevisionId}`) and `contentHash` (SHA-256).
- **Tamper-Evident Checksum**: `integrityChecksum = SHA-256(canonicalJson({ projectId, projectVersion, metadata, directories, files }))`. Any post-capture alteration invalidates `verifySnapshotIntegrity()`.

### Reference-Safe Storage Lifecycle
A Firebase Storage object at `projects/{projectId}/vfs/{fileId}/{contentRevisionId}` can only be deleted when **BOTH** of the following are zero:
1. Active VFS files referencing `storageKey` (`vfsStore.countFilesReferencingStorageKey`), **AND**
2. Active/pending snapshots referencing `storageKey` (`persistenceStore.countActiveSnapshotsReferencingStorageKey`).

This invariant holds across:
- Phase 05 `PUT /api/projects/[id]/files/[fileId]/content` (superseded content cleanup)
- Phase 05 `DELETE /api/projects/[id]/files/[fileId]` and directory deletion
- Phase 06 `POST /api/projects/[id]/sync` (`UPSERT_FILE_CONTENT` and `DELETE_FILE`)
- Phase 06 `executeRetentionCleanup` (snapshot expiration & pruning)

---

## 3. State Machines

### Snapshot Lifecycle
`PENDING` → `CREATING` → `COMPLETE` | `FAILED`  
`COMPLETE` → `CORRUPTED` (only via recovery quarantine when `verifySnapshotIntegrity` fails)

### Persistence Job Lifecycle
`PENDING` → `RUNNING` (worker holds `leaseToken` + `leaseExpiresAt`)  
`RUNNING` → `COMPLETED` | `RETRY_WAIT` | `FAILED`  
`PENDING` | `RETRY_WAIT` → `CANCELLED`

### Autosave & Sync Statuses
- `saveStatus`: `IDLE` | `SAVING` | `SAVED` | `FAILED` | `CONFLICT`
- `syncStatus`: `SYNCED` | `PENDING` | `SYNCING` | `FAILED` | `CONFLICT`

---

## 4. Consistency & Concurrency Protections

1. **Snapshot Consistency Boundary**: `createProjectSnapshot()` captures a deterministic fingerprint of `{ project.version, project.updatedAt, directory versions, file versions & contentRevisionIds }` at capture start and re-computes it after Storage verification. Any concurrent mutation aborts the snapshot as `FAILED` (`409 SNAPSHOT_CONSISTENCY_DRIFT`).
2. **Optimistic Locking**: Autosave (`expectedVersion`), sync (`expectedServerVersion`, `expectedFileVersion`), and restore (`expectedVersion`) enforce transactional version checks. Conflicts are persisted in `projectConflicts` rather than silently overwriting data.
3. **13-Step Safe Restore**:
   1. Authorize project owner & `ACTIVE` status.
   2. Validate snapshot ownership, `COMPLETE` status, and `integrityChecksum`.
   3. Verify every referenced Storage object exists and matches its SHA-256 hash.
   4. Check `expectedVersion` before mutating anything.
   5. Create mandatory `PRE_RESTORE` backup snapshot of the current live state.
   6. Enqueue & lease durable `RESTORE` job (`idempotencyKey` or `retryJobId`).
   7. Stage missing/updated directories in topological parent-first order.
   8. Stage file metadata pointers referencing immutable Storage revisions (never deleting old revisions or shared blobs).
   9. Remove live files/directories absent from target snapshot (without deleting snapshot-referenced Storage objects).
   10. Atomically switch project metadata via `updateProjectTransactional({ expectedVersion })`.
   11. Update `projectSyncStates` (`activeSnapshotId`, `serverVersion`, `saveStatus: 'SAVED'`, `syncStatus: 'SYNCED'`).
   12. Record `PROJECT_SNAPSHOT_RESTORED` audit activity and mark `RESTORE` job `COMPLETED`.
   13. Verify post-restore file count and project version before returning `200 OK`.

---

## 5. Composite Index Strategy (`firestore.indexes.json`)

Phase 06 adds 11 multi-field composite indexes (zero single-field + `__name__` redundant entries, zero duplicates):
- `projectSnapshots`: `(projectId, createdAt DESC)`, `(projectId, status, createdAt DESC)`, `(projectId, idempotencyKey)`
- `projectPersistenceJobs`: `(projectId, createdAt DESC)`, `(projectId, jobType, createdAt DESC)`, `(projectId, status, createdAt DESC)`, `(projectId, jobType, status, createdAt DESC)`, `(projectId, jobType, idempotencyKey)`
- `projectConflicts`: `(projectId, createdAt DESC)`, `(projectId, status, createdAt DESC)`
- `snapshotSchedules`: `(status, nextRunAt ASC)`
