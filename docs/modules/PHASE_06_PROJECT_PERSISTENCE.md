# ORI V STUDIO — Phase 06: Project Persistence Engine

**Phase:** 06 — Project Persistence Engine  
**Status:** COMPLETE (Local Backend & Config Ready; Firebase Production Deployment ON HOLD)  
**Target Firebase Project:** `analytical-portfolio-xqmt3`  
**Named Firestore Database:** `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`  
**Firebase Storage Bucket:** `analytical-portfolio-xqmt3.firebasestorage.app`

---

## 1. Scope & Subsystem Overview

Phase 06 delivers a durable, project-isolated, crash-recoverable Project Persistence Engine integrated directly with Phases 01–05:

| Module | Subsystem | Primary Implementation |
| --- | --- | --- |
| **A** | Autosave Engine | `server/persistence/autosave.service.ts` |
| **B** | Immutable Snapshot Engine | `server/persistence/snapshot.service.ts` |
| **C** | Version History & Comparison | `server/persistence/history.service.ts` |
| **D** | Safe Restore Engine | `server/persistence/restore.service.ts` |
| **E** | Server-Side Synchronization | `server/persistence/sync.service.ts` |
| **F** | Conflict Resolution | `server/persistence/conflict.service.ts` |
| **G** | Durable Persistence Job Queue | `server/persistence/job-queue.service.ts` |
| **H** | Backup Schedules & Retention | `server/persistence/retention.service.ts` |
| **I** | Crash & Failure Recovery | `server/persistence/recovery.service.ts` |

Explicitly out of scope for Phase 06: real-time collaborative editing (CRDT/OT), Git integration, Studio UI redesign, browser tests, and Firebase production deployment.

---

## 2. API Surface (`/api/projects/[id]/*`)

All endpoints enforce Phase 01 `requireAuth` (plus `requireCsrf: true` on mutating requests), Phase 02 server-authoritative RBAC (`resolveAuthoritativeSystemRole`), Phase 03/04/05 project isolation (`authorizeProjectVfsAccess`), strict Zod validation, immutable field rejection (`403 IMMUTABLE_FIELD_FORBIDDEN`), and fail-closed `503 ADMIN_SERVICE_ACCOUNT_REQUIRED` when server Admin credentials are absent.

| Endpoint | Methods | Purpose |
| --- | --- | --- |
| `/api/projects/[id]/save` | `POST` | Durable project autosave with `expectedVersion`, `idempotencyKey`, VFS reference/hash verification, and optional auto-snapshot trigger |
| `/api/projects/[id]/save-status` | `GET` | Authoritative `saveStatus`, `syncStatus`, `serverVersion`, `activeSnapshotId`, and latest autosave timestamp |
| `/api/projects/[id]/snapshots` | `GET`, `POST` | List snapshots (cursor-paginated, `COMPLETE` by default) / create immutable point-in-time snapshot |
| `/api/projects/[id]/snapshots/[snapshotId]` | `GET`, `PATCH` | Retrieve integrity-verified snapshot manifest / update `protected` flag and `retentionTag` |
| `/api/projects/[id]/restore` | `POST` | **Backward-compatible**: restores `ARCHIVED` project (Phase 04) when body is empty; executes safe 13-step snapshot restore (Phase 06) when `snapshotId` or `retryJobId` is supplied |
| `/api/projects/[id]/history` | `GET` | Unified cursor-paginated timeline merging Phase 04 `projectRevisions` and Phase 06 `projectSnapshots` |
| `/api/projects/[id]/history/compare` | `GET` | Compare snapshot-to-snapshot or snapshot-to-live state with Phase 05 line-by-line text diffs (`computeTextLineDiff`) |
| `/api/projects/[id]/sync` | `GET`, `POST` | Retrieve authoritative sync state / execute ordered idempotent sync batch (`UPDATE_METADATA`, `CREATE_DIRECTORY`, `UPSERT_FILE_CONTENT`, `DELETE_FILE`, `REQUEST_SNAPSHOT`) |
| `/api/projects/[id]/conflicts` | `GET` | List tracked `OPEN`, `RESOLVED`, or `DISMISSED` persistence conflicts |
| `/api/projects/[id]/conflicts/[conflictId]/resolve` | `POST` | Resolve conflicts via `ACCEPT_SERVER`, `ACCEPT_CLIENT`, or `MANUAL_MERGE` (creates new immutable Phase 05 `crev_` revision) |
| `/api/projects/[id]/persistence/jobs/[jobId]` | `GET` | Inspect project-isolated durable job status, lease metadata, checkpoints, and error history |
| `/api/projects/[id]/retention` | `GET`, `PATCH` | Inspect and configure per-project snapshot retention limits, pre-restore preservation, and durable backup schedule |

---

## 3. Firestore Collections & Security (Local Only — NOT Deployed)

Six new server-written collections were added to `lib/firebase/collections.ts` (total 30 collections), `firebase-blueprint.json`, `firestore.rules`, and `firestore.indexes.json`:

1. `projectSnapshots/{snapshotId}` — Immutable manifests with canonical SHA-256 `integrityChecksum`.
2. `projectPersistenceJobs/{jobId}` — Durable job queue with transactional `leaseOwner`, `leaseToken`, `leaseExpiresAt`, checkpoints, and retry backoff.
3. `projectSyncStates/{projectId}` — Authoritative per-project autosave & sync tracking keyed by `projectId`.
4. `projectConflicts/{conflictId}` — Explicit conflict payloads, diff summaries, resolution strategy, and audit history.
5. `snapshotSchedules/{projectId}` — Durable external-scheduler records (`ACTIVE` | `PAUSED`, `nextRunAt`, `cadenceMinutes`).
6. `snapshotRetentionPolicies/{projectId}` — Per-project retention & automatic backup policy.

**Security rules (`firestore.rules`)**: All 6 collections enforce `allow create, update, delete: if false;` (strictly server-written via Firebase Admin SDK) and owner-or-admin read isolation (`isOwner(resource.data.ownerUid) || isAdmin()`).

**Storage rules (`storage.rules`)**: No changes required. Phase 06 reuses Phase 05 canonical `projects/{projectId}/vfs/{fileId}/{contentRevisionId}` paths, which are already server-only for writes/deletes and owner/admin for reads.

**Snapshot Storage Protection**: `server/filesystem/content.service.ts`, `server/filesystem/deletion.service.ts`, `server/filesystem/route-handlers.ts`, and `server/persistence/sync.service.ts` check `isStorageKeyProtectedBySnapshots` before removing any superseded or deleted VFS Storage object, guaranteeing that active snapshots never lose referenced Storage blobs.

---

## 4. Compatibility & Non-Negotiable Safety Guarantees

- **Zero silent overwrites**: Stale `expectedVersion` or `expectedFileVersion` always produces `409` and persists an explicit `ProjectConflictDocument`.
- **Zero fake `SYNCED` / `SAVED` statuses**: `syncStatus` is only set to `SYNCED` when every operation succeeds and live server state is verified.
- **No partial `COMPLETE` snapshots**: Snapshots transition `PENDING -> CREATING -> COMPLETE | FAILED`, re-verify a live project/VFS fingerprint before completion (`409 SNAPSHOT_CONSISTENCY_DRIFT` on mid-capture mutation), and compute a canonical SHA-256 `integrityChecksum`.
- **Mandatory `PRE_RESTORE` backup**: Every snapshot restore captures a verified `PRE_RESTORE` snapshot before modifying any active project metadata, directory, or file.
- **No in-memory schedulers or timers**: Periodic backups use durable `snapshotSchedules` queried by an external scheduler/worker invoking `runDueScheduledSnapshots()`.
