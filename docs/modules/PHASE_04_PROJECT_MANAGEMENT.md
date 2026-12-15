# ORI V STUDIO — PHASE 04: PROJECT MANAGEMENT SYSTEM

**Module Status:** COMPLETE  
**Phase:** 04 (Stage 2 — Project Infrastructure)  
**Production Rules & Indexes Deployment:** ON HOLD (prepared and validated locally only)

---

## 1. Architecture Overview

Phase 04 implements the complete server-authoritative **Project Management System** under `server/projects/` and upgrades `/api/projects/*`, reusing Phase 01 authentication/rate-limiting (`server/auth/auth-guard.ts`, `server/auth/rate-limiter.ts`), Phase 02 authoritative system roles/account status (`server/users/*`), and Phase 03 workspace authorization (`server/workspaces/permissions.service.ts`, `server/workspaces/firestore-adapter.ts`).

### Module Layout
- `server/projects/types.ts` — Canonical Phase 04 project, metadata snapshot, provenance, revision, activity, deletion job, and data-store interfaces.
- `server/projects/validation.ts` — Strict Zod schemas, immutable field guards, metadata content sanitizer, default metadata inference, and deterministic SHA-256 revision integrity checksum helpers.
- `server/projects/permissions.service.ts` — Owner-first access enforcement, active-account verification, admin read-only inspection, and Phase 03 workspace ownership/state verification.
- `server/projects/project.service.ts` — Project creation, retrieval, paginated/filtered listing, versioned metadata updates, archival, and idempotent restoration.
- `server/projects/duplication-fork.service.ts` — Retry-safe metadata-only project duplication and provenance-tracked project forking with circular ancestry protection.
- `server/projects/revision.service.ts` — Project-level metadata revision history (with retention pruning and SHA-256 checksums) and concurrency-safe metadata rollback with audit logging.
- `server/projects/deletion.service.ts` — Dependency-checked, checkpointed, retry-safe, idempotent project deletion orchestrator with configurable revision cleanup/retention policy.
- `server/projects/firestore-adapter.ts` — Transactional Firestore Admin SDK implementation backed by the named Firestore database (`ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`).
- `server/projects/route-handlers.ts` — Injectable Next.js App Router handler factories wired to `app/api/projects/**`.

---

## 2. Project Schema & Backward Compatibility

All Phase 04 documents store both `ownerUid` (canonical Phase 04 owner field) and `ownerId` (identical mirror) so existing Phase 01–03 consumers, Phase 02 account deletion, Phase 03 workspace dependency scans, and client SDK fallback queries remain fully compatible.

| Field | Type | Mutability / Notes |
| --- | --- | --- |
| `projectId` / `id` | `string` (`proj_<hex16>`) | Server-generated, immutable |
| `ownerUid` / `ownerId` | `string` | Server-assigned from authenticated UID, immutable |
| `ownerName` | `string` | Server-derived from profile/token |
| `workspaceId` | `string \| null` | Verified against Phase 03 workspaces before attach |
| `name` | `string` (2–80 chars) | Owner-updatable |
| `description` | `string` (0–300 chars) | Owner-updatable |
| `projectType` | `embedded-firmware \| hardware-circuit \| robotics \| iot-telemetry \| sensor-node \| general` | Derived from template/board if omitted |
| `language` | `cpp \| python \| c \| ino` | Derived from template if omitted |
| `framework` | `arduino \| esp-idf \| micropython \| pico-sdk \| stm32-hal \| custom` | Derived from board/template if omitted |
| `board`, `templateId` | `TargetBoard`, `ProjectTemplateId` | Backward-compatible hardware metadata |
| `status` | `ACTIVE \| ARCHIVED \| PENDING_DELETION \| DELETED` | Lifecycle state machine |
| `visibility` | `private \| unlisted \| public` | Metadata field (does not grant cross-user API access in Phase 04) |
| `provenance` | `ProjectProvenance \| null` | Immutable server-written duplicate/fork lineage |
| `operationKey` | `string \| null` | Server-managed idempotency key for retry-safe duplicate/fork |
| `latestRevisionNumber`, `revisionCount` | `number` | Server-managed revision counters |
| `archivedAt`, `archivedBy` | `string \| null` | Server-managed archival metadata |
| `createdAt`, `updatedAt` | `Timestamp` / ISO | Server timestamps |
| `version` | `number` (>= 1) | Monotonic optimistic concurrency counter |

---

## 3. Ownership & Authorization Model

Reuses Phase 02 `resolveAuthoritativeSystemRole` + `accountStatus` and Phase 03 `authorizeWorkspaceAction` without introducing a separate RBAC system:

1. **Active Account Gate:** Users with `accountStatus !== 'ACTIVE'` (`SUSPENDED`, `PENDING_DELETION`, `DELETED`) are blocked with `403 ACCOUNT_INACTIVE`.
2. **Owner (`OWNER`):** Requires `project.ownerUid === actor.uid && project.ownerId === actor.uid`. Granted full lifecycle access (read, update, archive, restore, duplicate, fork, create/list revisions, rollback, delete).
3. **Admin Inspection (`ADMIN_READ`):** Authoritative Phase 02 `ADMIN` / `SUPER_ADMIN` accounts receive read-only inspection (`GET /api/projects/[id]`, `GET /api/projects/[id]/revisions`) and are strictly denied all mutations (`403 INSUFFICIENT_PROJECT_PERMISSION`).
4. **Cross-User Isolation:** Unrelated users are denied (`403 PROJECT_ACCESS_DENIED`). Public sharing and multi-user project collaboration are intentionally out of scope for Phase 04.
5. **Immutable Field Protection:** Any client payload attempting to supply `ownerUid`, `ownerId`, `projectId`, `provenance`, `version`, `status`, or system fields is rejected with `403 IMMUTABLE_FIELD_FORBIDDEN`.

---

## 4. Workspace Integration (Phase 03)

- **Attach Verification (`ATTACH`):** Creating a project with `workspaceId`, reassigning `workspaceId` via `PATCH`, duplicating/forking into `targetWorkspaceId`, or rolling back to a different `workspaceId` verifies the workspace exists (`404`), is owned by `actor.uid` (`403`), and is `ACTIVE` (`409 WORKSPACE_NOT_ACTIVE`).
- **Archived Workspace Preservation (`LIST`):** Archiving a workspace never deletes or mutates its projects. `GET /api/projects?workspaceId=<id>` uses `READ` verification so owners can still inspect projects associated with an archived workspace.
- **Safe Workspace Deletion Dependency:** Because every project keeps `ownerId === ownerUid` and stores `workspaceId`, Phase 03's `orchestrateWorkspaceDeletion` automatically detects active project dependencies and blocks unsafe workspace deletion (`409 WORKSPACE_DELETION_BLOCKED`) with zero changes to Phase 03.

---

## 5. Duplication & Forking Architecture (Metadata-Only Boundary)

### Explicit Phase 04 Boundary
Phase 05 (File System Engine) is not implemented in Phase 04. Both **Duplication** and **Forking** operate strictly at the **project metadata & supported configuration boundary**:
- Copies permitted metadata (`name`, `description`, `projectType`, `language`, `framework`, `board`, `templateId`, `visibility`, `tags`, `libraries`, `mainFile`) and initializes clean starter template metadata.
- Every duplicated or forked project records `provenance.copiedMetadataOnly = true` and `provenance.fileCopyBoundary = 'METADATA_ONLY_PHASE_04'`, and API responses return `metadataOnlyBoundary` transparently.
- **No full file-tree duplication is claimed.**

### Safety & Reliability Guarantees
- **Owner-Only:** Prevents copying or forking foreign-owned projects (`403 PROJECT_ACCESS_DENIED`).
- **Retry-Safe Idempotency:** Optional `idempotencyKey` is mapped to a server-managed `operationKey` (`dup:<sourceId>:<key>` or `fork:<sourceId>:<key>`). Failed attempts before persistence can be retried cleanly; completed operations replay deterministically (`200`, `idempotentReplay: true`) without creating duplicate projects.
- **Circular Fork & Depth Protection:** Forking verifies `source.provenance` has no self-references or duplicate ancestry IDs (`409 CIRCULAR_FORK_REFERENCE`) and enforces `MAX_FORK_ANCESTRY_DEPTH = 32` (`409 FORK_DEPTH_EXCEEDED`).

---

## 6. Revision History & Metadata Rollback Architecture

### Revision History (Module E)
- **Metadata Snapshots Only:** Captures `ProjectMetadataSnapshot` (`name`, `description`, `projectType`, `language`, `framework`, `board`, `visibility`, `workspaceId`, `tags`, `mainFile`) without implementing Git or file-level version control.
- **State Preservation:** Creating a revision never alters project metadata or bumps `project.version`; only `latestRevisionNumber` and `revisionCount` advance transactionally.
- **Integrity Validation:** Every revision computes a deterministic SHA-256 `integrityHash` over canonical snapshot JSON. Both single-revision retrieval and rollback verify `verifyRevisionIntegrity(revision)` and reject tampered or corrupted records with `409 REVISION_INTEGRITY_FAILED`.
- **Retention Policy:** Enforces `MAX_REVISIONS_PER_PROJECT = 50` (configurable for tests), automatically pruning oldest revisions beyond the retention cap.

### Metadata Rollback (Module F)
- Strictly owner-only on `ACTIVE` projects.
- **Mandatory Optimistic Concurrency:** Requires `expectedVersion` (`409 PROJECT_VERSION_CONFLICT` with `currentVersion` on stale concurrent updates) so rollback can never silently overwrite newer edits.
- **Target Validation:** Verifies revision belongs to `projectId` and `actor.uid`, passes SHA-256 checksum validation, and (if restoring a different `workspaceId`) confirms the workspace is still owned and `ACTIVE`.
- **Immutable Preservation & Audit:** Restores only permitted metadata fields, preserves `projectId`, `ownerUid`, `ownerId`, `createdAt`, `provenance`, and `status`, increments `project.version`, and writes an immutable `PROJECT_ROLLED_BACK` audit entry to `projectActivity`.

---

## 7. Deletion & Recovery Architecture (Module H)

`DELETE /api/projects/[id]` runs a checkpointed, owner-only state machine stored in `projectDeletionJobs`:
1. `preflight_dependency_check`: Scans `submissions` and `communityProjects` referencing `projectId`. If shared/external resources exist, pauses in `BLOCKED` (`409 PROJECT_DELETION_BLOCKED`) and preserves all shared resources.
2. `mark_pending_deletion`: Transitions project to `PENDING_DELETION`.
3. `apply_revision_policy`: Executes `DELETE_REVISIONS` (deletes only `projectRevisions` matching `projectId` AND `ownerUid`) or `RETAIN_AUDIT_SUMMARY` (marks revisions `RETAINED_AFTER_DELETE`). Never deletes unrelated projects or Phase 05 file-system artifacts.
4. `delete_project_document`: Removes `projects/{projectId}`.
5. `verify_project_removed`: Verifies removal (and zero leftover revisions under `DELETE_REVISIONS`).

Mid-flight failures record `PARTIAL_FAILURE` (`202`) so callers can safely resume via `retryJobId`; completed deletions replay idempotently (`200`, `idempotentReplay: true`).

---

## 8. API Contracts

All endpoints enforce Phase 01 `requireAuth` (Firebase token/session verification, Origin-first CSRF checks on mutations, distributed token-bucket rate limiting, and `Cache-Control: no-store`):

| Method & Path | Purpose | Key Status Codes |
| --- | --- | --- |
| `GET /api/projects` | List authenticated owner's projects (`limit`, `cursor`, `workspaceId`, `status`, `includeArchived`, `projectType`, `language`, `search`) | `200`, `400`, `401`, `403`, `404`, `503` |
| `POST /api/projects` | Create project with server ID/timestamps & optional validated `workspaceId` | `201`, `400`, `401`, `403`, `404`, `409`, `503` |
| `GET /api/projects/[id]` | Retrieve project (owner or admin read-only) | `200`, `400`, `401`, `403`, `404`, `503` |
| `PATCH /api/projects/[id]` | Update metadata (with optional `expectedVersion`) or archive (`action: "archive"`) | `200`, `400`, `401`, `403`, `404`, `409`, `503` |
| `DELETE /api/projects/[id]` | Dependency-checked, checkpointed deletion (`reason`, `retryJobId`, `revisionPolicy`) | `200`, `202`, `400`, `401`, `403`, `404`, `409`, `503` |
| `POST /api/projects/[id]/duplicate` | Metadata-only duplication (`name`, `description`, `targetWorkspaceId`, `visibility`, `idempotencyKey`) | `201`, `200` (replay), `400`, `401`, `403`, `404`, `409`, `500`, `503` |
| `POST /api/projects/[id]/fork` | Owner-scoped metadata fork (`name`, `description`, `targetWorkspaceId`, `forkNote`, `idempotencyKey`) | `201`, `200` (replay), `400`, `401`, `403`, `404`, `409`, `500`, `503` |
| `GET /api/projects/[id]/revisions` | List revisions descending (`limit`, `cursor`) or get single verified revision (`?revisionId=...`) | `200`, `400`, `401`, `403`, `404`, `409`, `503` |
| `POST /api/projects/[id]/revisions` | Create immutable metadata revision snapshot (`label`, `notes`) | `201`, `400`, `401`, `403`, `404`, `409`, `503` |
| `POST /api/projects/[id]/rollback` | Roll back metadata (`revisionId`, required `expectedVersion`, optional `reason`) | `200`, `400`, `401`, `403`, `404`, `409`, `503` |
| `POST /api/projects/[id]/restore` | Idempotently restore an `ARCHIVED` project to `ACTIVE` | `200`, `400`, `401`, `403`, `404`, `409`, `503` |

---

## 9. Firestore Collections, Indexes & Security Rules

### New Collections Registered (`lib/firebase/collections.ts` — 20 total)
- `projectRevisions` — Immutable metadata snapshots (`allow create, update, delete: if false;` in `firestore.rules`, owner/admin read).
- `projectActivity` — Immutable lifecycle/rollback audit trail (`allow create, update, delete: if false;`, owner/admin read).
- `projectDeletionJobs` — Server-orchestrated deletion checkpoints (`allow create, update, delete: if false;`, owner/admin read).

### Composite Indexes Added (`firestore.indexes.json` — Local Only)
- `projects`: `(ownerUid ASC, updatedAt DESC, __name__ DESC)`, `(ownerUid ASC, status ASC, updatedAt DESC, __name__ DESC)`, `(ownerUid ASC, workspaceId ASC, updatedAt DESC, __name__ DESC)`, `(ownerUid ASC, operationKey ASC)` (plus existing `(workspaceId ASC, ownerId ASC)`).
- `projectRevisions`: `(projectId ASC, revisionNumber DESC, __name__ DESC)`, `(projectId ASC, ownerUid ASC, revisionNumber DESC)`.
- `projectActivity`: `(projectId ASC, createdAt DESC, __name__ DESC)`.
- `projectDeletionJobs`: `(projectId ASC, createdAt DESC)`.

### Security Rules (`firestore.rules` — Local Only, NOT Deployed)
- Added `isValidProjectId(id)` path-variable hardening on `/projects/{projectId}` and the three new server-managed project collections.
- Extended `validProjectFields(projectId)` to enforce `ownerUid == ownerId`, strict enums (`projectType`, `language`, `framework`, `status`), size bounds, and strict `affectedKeys().hasOnly(...)` on client updates so clients cannot alter `ownerId`, `ownerUid`, `projectId`, `createdAt`, `provenance`, `operationKey`, `latestRevisionNumber`, or `revisionCount`.

---

## 10. Migration Instructions

Existing legacy `projects` documents created prior to Phase 04 require **zero downtime** and **no destructive migration**:
1. **Lazy Read Normalization:** `FirestoreProjectsDataStore` transparently hydrates missing Phase 04 fields (`ownerUid` from `ownerId`, `status: 'ACTIVE'`, `version: 1`, `projectType`/`language`/`framework` from `board`/`templateId`, `workspaceId: null`, `latestRevisionNumber: 0`, `revisionCount: 0`) on read and backfills `ownerUid` + `status` + `version` on the first transactional write.
2. **Production Deployment (When Explicitly Approved):**
   - Deploy `firestore.indexes.json` first and wait for index build completion.
   - Deploy `firestore.rules` next.
   - Optional backfill script: batch-update existing `projects` documents lacking `ownerUid` or `status` with `{ ownerUid: doc.ownerId, status: 'ACTIVE', version: 1, workspaceId: doc.workspaceId ?? null }`.

---

## 11. Testing & Verification

- **Phase 04 Suite (`features/projects/project-management.test.ts`):** 9 automated tests:
  - *8 simulated-store integration tests* using an in-memory `ProjectsDataStore` test double exercising real route handlers, Phase 01 `requireAuth` + `AuthRateLimiter`, and Phase 03 `orchestrateWorkspaceDeletion`.
  - *1 real runtime/schema/rules/indexes test* validating `computeRevisionChecksum`, `verifyRevisionIntegrity`, `FIRESTORE_COLLECTIONS`, `firebase-blueprint.json`, `firestore.rules`, and `firestore.indexes.json`.
- **Regression Suites:** Phase 01 (`auth-system.test.ts`), Phase 02 (`user-management.test.ts`), Phase 03 (`workspace-management.test.ts`), `stability-audit.test.ts`, `firebase-architecture.test.ts`, `validation.test.ts`, `workspace-logic.test.ts`, and `hardware-engine.test.ts`.

---

## 12. Known Limitations

1. **Metadata-Only Duplication & Forking:** File-tree deep copying and file-level deletion belong to **Phase 05 (File System Engine)**; Phase 04 duplicates/forks metadata and supported project configuration only and discloses this via `copiedMetadataOnly: true`.
2. **Metadata-Level Revisions Only:** Project revisions snapshot structured project metadata only; file-level diffing and Git-style version control belong to later phases.
3. **No Public Sharing / Collaboration Engine:** Project APIs strictly isolate access to the owner (plus read-only admin inspection).
4. **Starter Tier Admin SDK:** Live server-side Firestore mutations on `/api/projects/*` require `FIREBASE_ADMIN_*` credentials in production; when absent, server routes fail closed with `503 ADMIN_SERVICE_ACCOUNT_REQUIRED`.
5. **Production Rules/Indexes Deployment On Hold:** Local `firestore.rules` and `firestore.indexes.json` are validated but NOT deployed until explicitly approved.
