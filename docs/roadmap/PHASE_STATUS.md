# ORI V STUDIO — Official Development Phase Status Matrix

**Document Version:** 1.0.0  
**Audit Date:** December 14, 2026  
**Status:** Baseline Status Audit Across All 19 Development Phases  
**Strategy:** ONE PHASE = ONE COMPLETE MODULE  
**Author:** Senior Software Architect & Backend Engineering Lead

---

## 1. Summary of Stage Completion

- **Stage 1 (Core Infrastructure):** 100% Complete — Phase 01 Authentication System COMPLETE (`auth-guard.ts`, distributed token-bucket `rate-limiter.ts`, hardened `/api/auth/session`); Phase 02 User Management COMPLETE (versioned profiles, server-authoritative RBAC, admin APIs, idempotent account deletion orchestration, immutable user activity logs); Phase 03 Workspace Management COMPLETE (lifecycle APIs, versioned settings & layout persistence, server-side ownership/permission enforcement, dependency-safe deletion orchestration).
- **Stage 2 (Project Infrastructure):** 100% Complete — Phase 04 Project Management COMPLETE (lifecycle APIs, ownership/workspace authorization, duplication & forking with provenance, integrity-verified revisions & concurrency-safe metadata rollback, dependency-checked deletion); Phase 05 File System Engine COMPLETE (project-isolated VFS directories & files, Firebase Storage content persistence with SHA-256 verification, strict path security, deterministic tree generation, copy/move with partial-failure recovery, full VFS deep-copy integration into project duplication & forking, text/binary diff engine, reference-protected deletion); Phase 06 Project Persistence Engine COMPLETE (durable autosave, immutable SHA-256 snapshots, unified version history & diff comparison, 13-step safe restore with mandatory `PRE_RESTORE` backup, server-side sync, explicit conflict resolution, durable Firestore job queue with transactional worker leases, backup schedules & retention, crash recovery; Firebase production deployment remains ON HOLD).
- **Stage 3 (Development Engine):** 95% Complete — Phase 07 Code Editor Backend + Reliability Remediation COMPLETE locally (single-instance guardrail `503 EDITOR_TOPOLOGY_UNSUPPORTED`, mandatory `expectedBufferRevision` + per-document atomic locks, bounded SHA-256 `editorSessions.recoveryCheckpoints`, VFS + Phase 06 partial-commit tracking & idempotent `/recover`, TS LanguageService + JSON/CSS/lexical fallback providers, 17 API routes; production `next build` gated on clean `>= 8 GB` CI runner); Phase 08 Terminal & Execution Engine COMPLETE locally (`DisabledSandboxIsolationProvider` fail-closed default `503 TERMINAL_ISOLATION_UNAVAILABLE`, opt-in Linux `ContainerSandboxIsolationProvider`, allowlisted commands, VFS workspace materializer, SSE streaming + reconnection, resource governance, 5 API routes, Terminal UI dock integration, secret-scrubbed history + `projectActivity` audit; 17/17 tests passing); Phase 09 AVR compilation complete (ESP32 sandbox toolchain blocked).
- **Stage 4 (AI & Hardware):** 30% Complete — Hardware vector engine complete (90%); AI engine (0%) and device communication (0%) not started.
- **Stage 5 (Platform Services):** 52% Complete — Storage artifacts and security rules complete (85%); library registry partial (60%); activity logging not started (10%).
- **Stage 6 (Integration & UI):** 68% Complete — Studio UI complete (90%); backend integration partial (65%); production build pending container optimization (50%).

---

## 2. Phase-by-Phase Audit & Status Matrix

### STAGE 1 — CORE INFRASTRUCTURE

#### Phase 01: Authentication System
- **Current Status:** **COMPLETE** (100% — subject to documented Starter Tier service-account note)
- **Evidence:**
  - `server/auth/auth-guard.ts`: Unified authentication guard (`authenticateRequest`, `requireAuth`, `authErrorResponse`) with Bearer & cookie verification, UID extraction, CSRF check, IP/UID rate limiting, and read-only role hook.
  - `server/auth/rate-limiter.ts`: Distributed Firestore transaction token-bucket rate limiter (`FirestoreTokenBucketStore`, `AuthRateLimiter`, `resolveClientIp`) with trusted proxy boundaries, SHA-256 key hashing, and `Retry-After` headers.
  - `lib/firebase/admin.ts`: Detailed ID token and session cookie verification (`verifyIdTokenDetailed`, `verifySessionCookieDetailed`), Origin-first CSRF guard (`isSameOriginMutation`).
  - `app/api/auth/session/route.ts`: Hardened `GET`, `POST`, `DELETE` endpoints with `HttpOnly`/`SameSite`/`Secure` cookies, `Cache-Control: no-store`, and `revokeRefreshTokens` on logout.
  - `app/api/profile/route.ts`, `app/api/projects/route.ts`, `app/api/projects/[id]/route.ts`, `app/api/classroom/route.ts`, `server/compiler/build-auth.ts`: Migrated to `requireAuth` / `authenticateRequest`.
  - Documentation: `docs/modules/PHASE_01_AUTHENTICATION.md`.
  - Tests: `server/auth/auth-system.test.ts` (10/10 passing), `lib/stability-audit.test.ts`, `lib/firebase/firebase-architecture.test.ts`.
- **Remaining:** None for Phase 01. (Note: Multi-instance rate limiting, 5-day session cookies, and `revokeRefreshTokens` require `FIREBASE_ADMIN_*` service account credentials; Starter Tier runs in documented degraded/ID-token-fallback mode.)
- **Blockers:** None.

#### Phase 02: User Management
- **Current Status:** **COMPLETE** (100% — subject to documented Starter Tier service-account note; production `firestore.rules` and `firestore.indexes.json` prepared locally and awaiting explicit deployment approval)
- **Evidence:**
  - `server/users/types.ts`, `server/users/validation.ts`: Canonical Phase 02 schemas (`SystemRole`, `AccountStatus`, `UserProfileDocument` with `profileVersion`, `RoleAssignmentRecord`, `UserActivityRecord`, `AccountDeletionJob`), `.strict()` Zod validators, text normalizers, and sensitive activity metadata scrubber.
  - `server/users/profile.service.ts`: Auto-provisioned profile retrieval, immutable field blocking (`uid`, `email`, `systemRole`, `accountStatus`, `plan`), optimistic concurrency via `expectedProfileVersion` (`409 PROFILE_VERSION_CONFLICT`), and `PROFILE_CREATED` / `PROFILE_UPDATED` audit logging.
  - `server/users/role.service.ts`: Server-authoritative RBAC (`SUPER_ADMIN`, `ADMIN`, `USER`) backed by `roleAssignments/{uid}`, self-escalation prevention, `SUPER_ADMIN` protection, atomic last-`SUPER_ADMIN` protection, and explicit single-use `bootstrapInitialSuperAdmin`.
  - `server/users/admin.service.ts`: Paginated & filtered admin user listing, user detail with `activitySummary` and `latestDeletionJob`, account suspension (`setUserDisabled(true)` + `revokeRefreshTokens`) and reactivation.
  - `server/users/deletion.service.ts`: Reauthentication-gated (`auth_time`), confirmation-checked, checkpointed, retry-safe, idempotent account deletion orchestrator with shared-classroom blocking (`409 BLOCKED`), owner-scoped multi-collection cleanup, Firebase Auth removal, and post-deletion orphan verification.
  - `server/users/activity.service.ts`, `server/users/firestore-adapter.ts`, `server/users/route-handlers.ts`: Immutable audit trail service, Firestore transactional adapter, and reusable Next.js route handlers built on Phase 01 `requireAuth`.
  - API Routes: `/api/profile` (`GET`, `PATCH`), `/api/admin/users` (`GET`), `/api/admin/users/[uid]` (`GET`, `PATCH`), `/api/account/deletion` (`GET`, `POST`), `/api/account/activity` (`GET`).
  - Database & Security: `lib/firebase/collections.ts` (15 collections), `firebase-blueprint.json`, `firestore.rules`, `firestore.indexes.json`, `.env.example`.
  - Documentation: `docs/modules/PHASE_02_USER_MANAGEMENT.md`.
  - Verification: `features/users/user-management.test.ts` (**13/13 passing** — 11 simulated-store integration tests + 2 real runtime/schema checks); full suite **57/57 passing**; `npx tsc --noEmit` **0 errors**; `npm run lint` **0 errors** (0 new warnings); `next build` **succeeded**.
- **Remaining:** None for Phase 02 implementation. Production deployment of updated `firestore.rules` and `firestore.indexes.json` awaits explicit operator approval.
- **Blockers:** None.

#### Phase 03: Workspace Management
- **Current Status:** **COMPLETE** (100% — subject to documented Starter Tier service-account note; production `firestore.rules` and `firestore.indexes.json` prepared locally and awaiting explicit deployment approval)
- **Evidence:**
  - `server/workspaces/types.ts`, `server/workspaces/validation.ts`: Canonical Phase 03 models (`WorkspaceStatus`, `WorkspacePermission`, versioned `WorkspaceSettings`, versioned `WorkspaceLayout`, `WorkspaceDocument`, `WorkspaceDeletionJob`), strict Zod schemas, immutable field guards, 16 KiB layout payload size limit, executable-content sanitization, and backward-compatible layout/settings migration reusing `clampPanelSize` from `lib/workspace-logic.ts`.
  - `server/workspaces/permissions.service.ts`: Server-authoritative access matrix (`OWNER` full lifecycle, server-resolved `EDIT` metadata/settings/layout only, Phase 02 `ADMIN`/`SUPER_ADMIN` read-only inspection, unrelated users denied) with inactive account blocking (`403 ACCOUNT_INACTIVE`). Multi-user workspace sharing is explicitly out of scope for Phase 03.
  - `server/workspaces/workspace.service.ts`: Server-generated `ws_<hex16>` IDs, authoritative `ownerUid`, cursor-paginated owner listing with search/status filters, metadata & settings updates with `expectedVersion` optimistic concurrency (`409 WORKSPACE_VERSION_CONFLICT`), archive, and idempotent restore.
  - `server/workspaces/layout.service.ts`: Dedicated layout retrieval and transactional save with `expectedLayoutVersion` optimistic concurrency (`409 LAYOUT_VERSION_CONFLICT`), payload cap (`413`), and archived workspace protection (`409 WORKSPACE_NOT_ACTIVE`).
  - `server/workspaces/deletion.service.ts`: Owner-only, preflight project-dependency-checked (`409 WORKSPACE_DELETION_BLOCKED`), checkpointed, retry-safe, idempotent workspace deletion orchestrator backed by `workspaceDeletionJobs`.
  - `server/workspaces/firestore-adapter.ts`, `server/workspaces/route-handlers.ts`: Transactional Firestore Admin store and injectable Next.js route handlers built on Phase 01 `requireAuth` and Phase 02 `resolveAuthoritativeSystemRole`.
  - API Routes: `/api/workspaces` (`GET`, `POST`), `/api/workspaces/[workspaceId]` (`GET`, `PATCH`, `DELETE`), `/api/workspaces/[workspaceId]/layout` (`GET`, `PATCH`), `/api/workspaces/[workspaceId]/restore` (`POST`).
  - Database & Security: `lib/firebase/collections.ts` (17 collections), `firebase-blueprint.json`, `firestore.rules`, `firestore.indexes.json`.
  - Documentation: `docs/modules/PHASE_03_WORKSPACE_MANAGEMENT.md`.
  - Verification: `features/workspaces/workspace-management.test.ts` (**7/7 passing** — 6 simulated-store integration tests + 1 real runtime/schema/rules/indexes check); full suite **64/64 passing**; `npx tsc --noEmit` **0 errors**; `npm run lint` **0 errors** (0 new warnings); `next build` **succeeded**.
- **Remaining:** None for Phase 03 implementation. Production deployment of updated `firestore.rules` and `firestore.indexes.json` awaits explicit operator approval.
- **Blockers:** None.

---

### STAGE 2 — PROJECT INFRASTRUCTURE

#### Phase 04: Project Management
- **Current Status:** **COMPLETE** (100% — subject to documented metadata-only duplication/forking boundary and Starter Tier service-account note; production `firestore.rules` and `firestore.indexes.json` prepared locally and awaiting explicit deployment approval)
- **Evidence:**
  - `server/projects/types.ts`, `server/projects/validation.ts`: Canonical Phase 04 schemas (`ProjectStatus`, `ProjectType`, `ProjectLanguage`, `ProjectFramework`, `ProjectProvenance`, `ProjectMetadataSnapshot`, `ProjectRevisionRecord`, `ProjectActivityRecord`, `ProjectDeletionJob`), strict Zod validators, immutable field guards, content sanitizer, and deterministic SHA-256 revision checksum verification.
  - `server/projects/permissions.service.ts`: Server-authoritative ownership & isolation reusing Phase 02 roles/account status (`OWNER` full lifecycle, `ADMIN`/`SUPER_ADMIN` read-only inspection, unrelated users blocked) and Phase 03 workspace ownership/active-state verification (`ATTACH` vs `LIST` modes).
  - `server/projects/project.service.ts`: Server-generated `proj_<hex16>` IDs, synced `ownerUid`/`ownerId`, backward-compatible metadata defaults, cursor-paginated & workspace-filtered listing, `expectedVersion` optimistic concurrency updates (`409 PROJECT_VERSION_CONFLICT`), archive, and idempotent restore.
  - `server/projects/duplication-fork.service.ts`: Owner-only metadata-only duplication & forking (`copiedMetadataOnly: true`, `METADATA_ONLY_PHASE_04`), retry-safe idempotency via `idempotencyKey`, full provenance/ancestry tracking, and circular reference + max-depth (`32`) protection.
  - `server/projects/revision.service.ts`: Metadata-level revision creation preserving project state, SHA-256 integrity validation (`409 REVISION_INTEGRITY_FAILED`), retention pruning (`MAX_REVISIONS_PER_PROJECT = 50`), and concurrency-safe metadata rollback (`expectedVersion` required, immutable field protection, `PROJECT_ROLLED_BACK` audit record).
  - `server/projects/deletion.service.ts`: Owner-only, shared-resource dependency-checked (`409 PROJECT_DELETION_BLOCKED`), checkpointed, retry-safe, idempotent deletion orchestrator with configurable revision cleanup/retention policy (`DELETE_REVISIONS` | `RETAIN_AUDIT_SUMMARY`).
  - `server/projects/firestore-adapter.ts`, `server/projects/route-handlers.ts`: Transactional Firestore Admin store and injectable Next.js route handlers built on Phase 01 `requireAuth`.
  - API Routes: `/api/projects` (`GET`, `POST`), `/api/projects/[id]` (`GET`, `PATCH`, `DELETE`), `/api/projects/[id]/duplicate` (`POST`), `/api/projects/[id]/fork` (`POST`), `/api/projects/[id]/revisions` (`GET`, `POST`), `/api/projects/[id]/rollback` (`POST`), `/api/projects/[id]/restore` (`POST`).
  - Database & Security: `lib/firebase/collections.ts` (20 collections), `firebase-blueprint.json`, `firestore.rules`, `firestore.indexes.json`.
  - Documentation: `docs/modules/PHASE_04_PROJECT_MANAGEMENT.md`.
  - Verification: `features/projects/project-management.test.ts` (**9/9 passing** — 8 simulated-store integration tests + 1 real runtime/schema/rules/indexes check); full suite **73/73 passing**; `npx tsc --noEmit` **0 errors**; `npm run lint` **0 errors** (0 new warnings); `next build` **succeeded**.
- **Remaining:** None for Phase 04 implementation. File-tree deep copying/deletion belongs to Phase 05 (File System Engine); production deployment of updated `firestore.rules` and `firestore.indexes.json` awaits explicit operator approval.
- **Blockers:** None.

#### Phase 05: File System Engine
- **Current Status:** **COMPLETE** (100% — subject to documented Starter Tier service-account note; live Firebase Storage/Firestore integration blocked in sandbox without `FIREBASE_ADMIN_*` credentials or Java Emulator; production `firestore.rules`, `firestore.indexes.json`, and `storage.rules` prepared locally and awaiting explicit deployment approval)
- **Evidence:**
  - `server/filesystem/types.ts`, `server/filesystem/path-utils.ts`, `server/filesystem/validation.ts`: Canonical VFS directory/file/operation/deletion models, strict virtual path & Unicode NFC security (blocks `../`, encoded/double-encoded traversal, absolute paths, null bytes, Windows reserved names), canonical `projects/{projectId}/vfs/{fileId}/{contentRevisionId}` storage key confinement, extensible file type registry (all 16 core categories + `registerFileType` + UTF-8 fallback + explicit binary MIME/size policy), and strict Zod schemas with immutable field guards.
  - `server/filesystem/permissions.service.ts`: Strict project isolation reusing Phase 01–04 auth/RBAC/project ownership (`OWNER` full CRUD on `ACTIVE` projects, `ADMIN`/`SUPER_ADMIN` read-only inspection, unrelated users `403`, archived/pending-deletion mutations `409`).
  - `server/filesystem/directory.service.ts`, `server/filesystem/file.service.ts`, `server/filesystem/content.service.ts`, `server/filesystem/tree.service.ts`: Directory CRUD with circular move prevention & depth caps; file CRUD with size/quota enforcement; SHA-256 verified content read/write with `expectedVersion` optimistic concurrency (`409 FILE_VERSION_CONFLICT`) and reference-safe superseded blob cleanup; deterministic file tree generator with lazy `maxDepth`, hidden filter, pagination, empty flags, and cycle protection.
  - `server/filesystem/move-copy.service.ts`, `server/filesystem/diff.service.ts`, `server/filesystem/deletion.service.ts`: Checkpointed single-file & recursive-directory copy/move (same-project & authorized cross-project) with independent IDs/storageKeys, SHA-256 verification, idempotency, and partial-failure retry; deterministic LCS text diff & binary hash comparison with size cap; checkpointed deletion with shared storage reference guard (`preservedStorageKeys`), orphan detection (`detectOrphanedStorageKeys`), and retry safety.
  - Phase 04 Integration (`server/projects/types.ts`, `server/projects/duplication-fork.service.ts`, `server/projects/deletion.service.ts`, `server/projects/route-handlers.ts`): Upgraded project duplication & forking to deep-copy full VFS directory trees and file contents with SHA-256 verification (`VFS_DEEP_COPY_PHASE_05`, `copiedMetadataOnly: false`) and retryable partial-failure checkpoints, plus integrated VFS cleanup into project deletion.
  - Adapters & API Routes: `lib/firebase/admin.ts` (`getFirebaseAdminStorage`), `server/filesystem/storage-adapter.ts`, `server/filesystem/firestore-adapter.ts`, `server/filesystem/route-handlers.ts`, and 10 Next.js App Router endpoints under `app/api/projects/[id]/` (`directories`, `directories/[directoryId]`, `files`, `files/[fileId]`, `files/[fileId]/content`, `tree`, `filesystem/copy`, `filesystem/move`, `filesystem/operations/[operationId]`, `filesystem/diff`).
  - Database & Storage Config (Local Only — NOT Deployed): `lib/firebase/collections.ts` (24 collections + `projectVfsObject` + VFS limits), `firebase-blueprint.json`, `firestore.rules`, `firestore.indexes.json`, `storage.rules`, `.env.example`.
  - Documentation: `docs/modules/PHASE_05_FILE_SYSTEM_ENGINE.md`.
  - Verification: `features/filesystem/filesystem-engine.test.ts` (**10/10 passing** — 9 simulated-store/storage integration tests + 1 non-mocked schema/rules/indexes/fail-closed runtime check); full suite **83/83 passing**; `npx tsc --noEmit` **0 errors**; `npm run lint` **0 errors** (0 new warnings); `next build` **succeeded**.
- **Remaining:** None for Phase 05 implementation. Production deployment of `firestore.rules`, `firestore.indexes.json`, and `storage.rules` awaits explicit operator approval; live Firebase Storage/Firestore integration tests require `FIREBASE_ADMIN_*` credentials or emulator environment.
- **Blockers:** None for code completion; live Firebase Storage/Firestore runtime verification blocked in sandbox without `FIREBASE_ADMIN_*` or Java emulator.

#### Phase 06: Project Persistence Engine
- **Current Status:** **COMPLETE** (100% local backend & configuration — live Firebase Firestore/Storage integration and Rules Emulator tests blocked in sandbox without `FIREBASE_ADMIN_*` credentials or Java runtime; Firebase production deployment remains ON HOLD)
- **Evidence:**
  - `server/persistence/types.ts`, `server/persistence/validation.ts`: Canonical Phase 06 schemas (Modules A–I), strict Zod validators, immutable field guards, ID generators (`snap_`, `pjob_`, `conf_`, `sched_`, `lease_`, `sop_`, `sync_`), and canonical SHA-256 `computeSnapshotIntegrityChecksum` / `verifySnapshotIntegrity`.
  - `server/persistence/autosave.service.ts` (Module A): Durable autosave with `expectedVersion` optimistic locking, explicit conflict capture on stale versions, `idempotencyKey` deduplication, VFS/Storage reference verification (forged key rejection), optional auto-snapshot cadence, and `GET /save-status`.
  - `server/persistence/snapshot.service.ts` (Module B): Staged `PENDING -> CREATING -> COMPLETE | FAILED` immutable snapshots reusing immutable Phase 05 content revisions, SHA-256 Storage verification, consistency boundary drift check (`409 SNAPSHOT_CONSISTENCY_DRIFT`), and tamper detection.
  - `server/persistence/history.service.ts` (Module C): Unified cursor-paginated timeline integrating Phase 04 `projectRevisions` and Phase 06 `projectSnapshots`, plus snapshot-to-snapshot and snapshot-to-live comparison reusing Phase 05 `computeTextLineDiff`.
  - `server/persistence/restore.service.ts` (Module D): 13-step safe restore with manifest & Storage verification prior to mutation, mandatory `PRE_RESTORE` backup snapshot, checkpointed `RESTORE` job, `expectedVersion` atomic pointer switch, and full backward compatibility for Phase 04 project unarchiving via unified `/api/projects/[id]/restore`.
  - `server/persistence/sync.service.ts`, `server/persistence/conflict.service.ts` (Modules E & F): Ordered idempotent server-side sync (never reports `SYNCED` on partial failure/conflict), explicit conflict storage with Phase 05 file diffs, and `ACCEPT_SERVER` / `ACCEPT_CLIENT` / `MANUAL_MERGE` resolution (creating new immutable `crev_` revisions).
  - `server/persistence/job-queue.service.ts`, `server/persistence/retention.service.ts`, `server/persistence/recovery.service.ts` (Modules G, H & I): Transactional worker lease acquisition/renewal/reclamation with stale-worker rejection (`LEASE_LOST`), durable external-scheduler `snapshotSchedules`, reference-protected snapshot retention cleanup (integrated into Phase 05 `content.service.ts`, `deletion.service.ts`, and `route-handlers.ts`), and idempotent crash/failure recovery.
  - Adapters & API Routes: `server/persistence/firestore-adapter.ts`, `server/persistence/route-handlers.ts`, 11 new App Router routes + unified `app/api/projects/[id]/restore/route.ts`.
  - Database & Security Config (Local Only — NOT Deployed): `lib/firebase/collections.ts` (30 collections), `firebase-blueprint.json`, `firestore.rules` (server-only writes on all 6 new collections), `firestore.indexes.json` (34 composite indexes, zero duplicates/redundant).
  - Documentation: `docs/modules/PHASE_06_PROJECT_PERSISTENCE.md`, `docs/architecture/PROJECT_PERSISTENCE_ARCHITECTURE.md`, `docs/operations/PERSISTENCE_WORKER_OPERATIONS.md`, `docs/operations/PROJECT_RECOVERY_RUNBOOK.md`.
  - Verification: `features/persistence/project-persistence.test.ts` (**9/9 passing** — 8 test-double integration tests + 1 local schema/rules/indexes/fail-closed check); full suite **102/102 passing**; `npx tsc --noEmit` **0 errors**; `eslint firestore.rules storage.rules` **0 errors**; `compile_applet` & `lint_applet` **passed**.
- **Remaining:** None for Phase 06 backend implementation. Production deployment of Firebase configs stays ON HOLD pending explicit operator approval; Emulator and live Firebase runtime tests require Java + `FIREBASE_ADMIN_*` credentials.
- **Blockers:** Live Firebase runtime & Rules Emulator verification blocked in sandbox (`NO_JAVA` and absent `FIREBASE_ADMIN_*` credentials).

---

### STAGE 3 — DEVELOPMENT ENGINE

#### Phase 07: Code Editor Backend
- **Current Status:** **COMPLETE (Phase 07 + Remediation Sprint A–E Complete Locally; CI Build Gate Configured)** (Single-instance deployment guardrail enforced fail-closed; live Firebase Firestore/Storage runtime & Rules Emulator tests blocked in sandbox without `FIREBASE_ADMIN_*` credentials or Java runtime; `npm run build` blocked inside 4 GiB / 0-swap container and gated via `.github/workflows/ci-verification.yml`; Firebase production deployment remains ON HOLD)
- **Evidence:**
  - `server/editor/deployment-guardrail.service.ts`, `.env.example`, `docs/architecture/EDITOR_BUFFER_DEPLOYMENT_MODEL.md`: Single-instance deployment guardrail (`ORIV_EDITOR_DEPLOYMENT_MODE=single-instance`, `ORIV_SERVER_REPLICAS=1`) failing closed with `503 EDITOR_TOPOLOGY_UNSUPPORTED` on multi-instance, clustered, or unpinned serverless (`K_SERVICE` without `MAX_INSTANCES=1`) environments.
  - `server/editor/types.ts`, `server/editor/validation.ts`: Canonical Phase 07 schemas with **mandatory non-optional `expectedBufferRevision`** on all buffer mutations (`edits`, `undo`, `redo`, mutating `format`, mutating `code-actions`, and `save`), strict `.strict()` Zod validators, and immutable field guards (`sessionId`, `projectId`, `ownerUid`, `version`, `createdAt`, `updatedAt`, `lastActiveAt`).
  - `server/editor/documents/document.service.ts`, `server/editor/buffer.service.ts`, `server/editor/operations.service.ts`, `server/editor/history.service.ts`: Project-isolated working buffers with per-document serialized mutation locks (`runWithDocumentLock` / `mutateBufferAtomic`), binary rejection (`400`), CRLF/LF & SHA-256 tracking, clean-only LRU eviction (`24` max buffers/project), 1 MiB cap (`413`), strict range/overlap checks, exact batch undo/redo, durable partial-commit tracking (`edpipe:...` `AUTOSAVE` jobs with explicit `savePhase` & `vfsCommit`), idempotent `reconcilePartialCommitJob` recovery without duplicate `sop_`/`crev_` entries, and snapshot-protected Storage blob retention.
  - `server/editor/checkpoint.service.ts`, `server/editor/session.service.ts`, `server/editor/firestore-adapter.ts`: Bounded dirty-buffer crash recovery checkpoints in owner-scoped `editorSessions.recoveryCheckpoints` (no per-keystroke Firestore writes, SHA-256 content + integrity verification, 72h TTL, 512 KiB/file & 700 KiB/session cap, VFS conflict guard, idempotent restore returning `undoHistoryLost: true`).
  - `server/editor/language.service.ts`, `server/editor/providers/*`, `completion.service.ts`, `diagnostics.service.ts`, `formatting.service.ts`, `symbols.service.ts`: Real `TypeScriptLanguageProvider`, `JsonLanguageProvider`, `CssLanguageProvider`, and honest `FallbackLexicalLanguageProvider` (explicit `supported: false` / `UNSUPPORTED` for non-implemented semantic capabilities; zero fake intelligence).
  - `server/editor/route-handlers.ts` & **17 Next.js App Router endpoints** under `app/api/projects/[id]/editor/` (`documents`, `documents/[fileId]`, `edits`, `undo`, `redo`, `save`, `checkpoint`, `recover`, `completions`, `hover`, `definition`, `references`, `symbols`, `diagnostics`, `format`, `code-actions`, `session`) with topology guardrail, Phase 01 auth/CSRF/rate limiting, and `READ`/`WRITE` RBAC isolation.
  - Database & Security Config (Local Only — NOT Deployed): `lib/firebase/collections.ts` (31 collections), `firebase-blueprint.json` (`EditorSession.recoveryCheckpoints` added within existing collection), `firestore.rules` (`editorSessions` rule #31 owner/admin read, client writes denied), `firestore.indexes.json` (35 composite indexes, zero duplicates).
  - Documentation & CI: `docs/modules/PHASE_07_CODE_EDITOR_BACKEND.md`, `docs/architecture/CODE_EDITOR_ARCHITECTURE.md`, `docs/architecture/EDITOR_BUFFER_DEPLOYMENT_MODEL.md`, `docs/modules/LANGUAGE_PROVIDER_REGISTRY.md`, `docs/operations/EDITOR_BUFFER_LIFECYCLE.md`, `docs/audits/PHASE_07_BUFFER_RELIABILITY_AUDIT.md`, `docs/audits/PHASE_07_REMEDIATION_REPORT.md`, `docs/audits/PHASE_07_BUILD_VERIFICATION.md`, `.github/workflows/ci-verification.yml`.
  - Verification: `features/editor/*.test.ts` (**22/22 passing** — 11 Phase 07 suites + 7 `Audit C.1`–`C.7` tests + 4 Workstream A–D remediation suites); all non-compiler tests (**124/124 passing**); `npx tsc --noEmit` **0 errors**; `npm run lint` & `npx eslint firestore.rules storage.rules` **0 errors** (1 pre-existing warning on `storage.rules:107`).
- **Remaining:** Execute `.github/workflows/ci-verification.yml` on a clean `>= 8 GB RAM` CI runner to verify standalone `next build` off-sandbox. Phase 08+ horizontal scaling requires Redis/Memorystore or project-sharded stateful editor workers; Firebase production deployment stays ON HOLD.
- **Blockers:** `npm run build` blocked inside the 4 GiB / 0-swap sandbox alongside `next dev`; live Firebase Firestore/Storage & Rules Emulator verification blocked in sandbox (`NO_JAVA` and absent `FIREBASE_ADMIN_*` credentials).

#### Phase 08: Terminal & Execution Engine
- **Current Status:** **COMPLETE LOCALLY (Sandbox Runtime Provisioning & CI `next build` Gate Pending)** (Steps 2–11 complete; `DisabledSandboxIsolationProvider` active by default returning `503 TERMINAL_ISOLATION_UNAVAILABLE` with zero unsandboxed `child_process` fallback; Firebase production deployment remains ON HOLD)
- **Evidence:**
  - `server/terminal/types.ts`, `server/terminal/validation.ts`: Terminal lifecycle states (`QUEUED`, `STARTING`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED`, `TIMED_OUT`, `RESOURCE_LIMIT_EXCEEDED`), conservative governance defaults (`60s` max timeout, `1 MiB` output cap, `2` active / `5` queued per user), and `.strict()` Zod validators.
  - `server/terminal/execution/{isolation-provider,disabled-sandbox.provider,container-sandbox.provider,mock-isolation.provider}.ts`: Fail-closed isolation boundary (`503 TERMINAL_ISOLATION_UNAVAILABLE` default), verified Linux cgroup v2 `ContainerSandboxIsolationProvider`, and test-only `MockIsolationProvider` strictly blocked in production.
  - `server/terminal/security/{command-validator,environment-builder,workspace-path-validator,permissions}.ts`: Strict command ID allowlisting (`workspace.*`, `node.*`, `typescript.typecheck`, `python.syntax`, `arduino.verify`), shell injection blocking, secret-free isolated env, path/symlink escape blocking, and project/workspace/execution RBAC ownership.
  - `server/terminal/execution/{execution-registry,workspace-materializer,process-manager,execution-manager,queue-manager}.ts`, `server/terminal/process/resource-monitor.ts`: Bounded execution state machine (`200` entries, 30m TTL), SHA-256 VFS workspace materialization + idempotent cleanup, orphan-safe cancellation with grace deadline, per-user FIFO queue governance, and timeout/output limit enforcement.
  - `server/terminal/{output-stream.service,session-manager,history.service,terminal.service,route-handlers}.ts` & **5 Next.js API Routes** (`app/api/terminal/executions/**`, `app/api/terminal/history/route.ts`): Monotonic SSE event streaming with `afterSeq` / `Last-Event-ID` deduplication, bounded subscribers/connections, secret-scrubbed in-memory history (`100` entries/user), and existing `projectActivity` audit logging (`TERMINAL_EXECUTION_FINISHED`), preserving the exact **31-collection / 35-index** Firebase invariant.
  - `features/terminal/{terminal-client,stores/useTerminalStore,hooks/useTerminalExecution}.ts`, `features/terminal/components/*`, `features/studio/StudioBottomDock.tsx`, `stores/useWorkspaceStore.ts`, `server/workspaces/{types,validation}.ts`: Studio bottom dock `Terminal` tab with live capability banner, allowlisted command bar, colorized streaming output, cancel/reconnect controls, and sanitized execution history.
  - Documentation: `docs/architecture/TERMINAL_EXECUTION_ARCHITECTURE.md`, `docs/security/TERMINAL_SECURITY_MODEL.md`, `docs/audits/PHASE_08_EXECUTION_AUDIT.md`, `.env.example`.
  - Verification: `features/terminal/*.test.ts` (**17/17 passing** — Steps 2, 3, and 10 end-to-end lifecycle, security, streaming, governance, API, and UI store tests); `features/editor/*.test.ts` (**22/22 passing**); `npx tsc --noEmit` **0 errors**; `npm run lint` **0 errors** (1 pre-existing warning on `storage.rules:107`).
- **Remaining:** None for Phase 08 codebase implementation. Production enablement requires a verified Linux container sandbox host (`ORIV_TERMINAL_SANDBOX_MODE=container` + verified image) and standalone CI `next build` execution on `>= 8 GB RAM`.
- **Blockers:** `docker`/`bwrap`/`nsjail` absent in sandbox container (`DisabledSandboxIsolationProvider` fail-closed active); `next build` blocked inside 4 GiB / 0-swap container alongside `next dev`; Firebase production deployment ON HOLD.

#### Phase 09: Firmware Compilation Engine
- **Current Status:** **PARTIAL / BLOCKED (ESP32)** (85%)
- **Evidence:**
  - `server/compiler/*`: Real AVR compiler adapter, isolated child worker, build queue, diagnostics.
  - Real Arduino Uno R3 compilation: **PASSED** (produces validated `.hex` & `.elf`).
  - Real Classic Arduino Nano compilation: **PASSED** for both bootloader variants.
  - Verified tests: 9 unit and integration tests passing in `compiler-engine.test.ts`.
- **Remaining to satisfy Phase Completion Standard:**
  1. ESP32 toolchain is blocked in the current sandbox environment due to multi-GB package limits; requires external container worker execution.
  2. Transition in-memory build queue to persistent Firestore task queue.
- **Blockers:** ESP32 toolchain download in lightweight sandbox (handled via Docker worker config).

---

### STAGE 4 — AI & HARDWARE

#### Phase 10: AI Intelligence Engine
- **Current Status:** **NOT STARTED** (0%)
- **Evidence:** `@google/genai` in `package.json` only.
- **Remaining to satisfy Phase Completion Standard:**
  1. Server API route `/api/ai/circuit-advisor` with Gemini 2.5 Flash.
  2. Code explanation and bug-fix suggestion engine.
  3. Circuit troubleshooting advisor with token quotas and input sanitization.
- **Blockers:** None.

#### Phase 11: Hardware Management
- **Current Status:** **COMPLETE** (90%)
- **Evidence:**
  - `features/hardware/*`: Board registry, pin mapping, breadboard conductivity, circuit validator, netlist generator.
  - `components/hardware/*`: Vector SVG board renderers.
  - Tests: `features/hardware/hardware-engine.test.ts` (10 tests passing).
- **Remaining to satisfy Phase Completion Standard:**
  1. User-custom breakout board definition schema.
- **Blockers:** None.

#### Phase 12: Device Communication Engine
- **Current Status:** **NOT STARTED** (0%)
- **Evidence:** None.
- **Remaining to satisfy Phase Completion Standard:**
  1. Web Serial API driver for USB flashing.
  2. In-browser Serial Monitor with baud rate selector.
- **Blockers:** Requires browser Web Serial API support.

---

### STAGE 5 — PLATFORM SERVICES

#### Phase 13: Library & Package Management
- **Current Status:** **PARTIAL** (60%)
- **Evidence:**
  - `features/compiler/types/compiler.types.ts`: Curated library catalog and `#include` detector.
  - `features/studio/CodeEditorPanel.tsx`: Library dependency manager UI.
- **Remaining to satisfy Phase Completion Standard:**
  1. Library search and registry API (`/api/libraries`).
  2. Dynamic library installation worker.
- **Blockers:** None.

#### Phase 14: Storage & Artifact Management
- **Current Status:** **COMPLETE** (85%)
- **Evidence:**
  - `server/compiler/artifact-manager.ts`: Binary validation, SHA-256 generation, retention pruning.
  - `app/api/builds/[id]/artifacts/route.ts`: Authenticated binary download route.
  - `storage.rules`: Hardened bucket access rules.
- **Remaining to satisfy Phase Completion Standard:**
  1. Long-term Cloud Storage archiving for build records.
- **Blockers:** None.

#### Phase 15: Notification & Activity Engine
- **Current Status:** **NOT STARTED** (10%)
- **Evidence:** `/activity_logs` collection defined in `firebase-blueprint.json`.
- **Remaining to satisfy Phase Completion Standard:**
  1. Activity logger middleware.
  2. Security audit event recorder.
- **Blockers:** None.

#### Phase 16: Security & Audit Engine
- **Current Status:** **COMPLETE** (85%)
- **Evidence:**
  - `firestore.rules`, `storage.rules`, `lib/stability-audit.test.ts`, `server/compiler/build-auth.ts`.
- **Remaining to satisfy Phase Completion Standard:**
  1. Automated periodic rule regression testing.
- **Blockers:** None.

---

### STAGE 6 — INTEGRATION & UI

#### Phase 17: Backend Integration
- **Current Status:** **PARTIAL** (65%)
- **Evidence:**
  - `features/compiler/services/compiler-client.ts`, `features/compiler/services/build-service.ts`.
- **Remaining to satisfy Phase Completion Standard:**
  1. Eliminate direct client Firestore writes; route all state mutations through backend API handlers.
- **Blockers:** None.

#### Phase 18: Studio UI
- **Current Status:** **COMPLETE** (90%)
- **Evidence:**
  - All Studio IDE components implemented with responsive design, keyboard shortcuts, and theme support.
- **Remaining to satisfy Phase Completion Standard:**
  1. Minor visual polish for mobile dock navigation.
- **Blockers:** None.

#### Phase 19: Final Production Verification
- **Current Status:** **PARTIAL** (60%)
- **Evidence:**
  - Core, Auth, User, Workspace, Project, File System, Sprint 01, Project Persistence, Code Editor & Reliability Remediation, Terminal & Execution Engine, Validation & Hardware Automated Tests (`npx tsx --test`): `features/terminal/*.test.ts` (**17/17 passing**), `features/editor/*.test.ts` (**22/22 passing**), `features/projects/*.test.ts` & `features/workspaces/*.test.ts` (**16/16 passing**), `lib/firebase/firebase-architecture.test.ts` (**8/8 passing**), plus existing persistence/filesystem/users/auth/stability suites.
  - TypeScript (`npx tsc --noEmit`): **0 errors** passing.
  - ESLint (`npm run lint`): **0 errors** passing (1 pre-existing warning on `storage.rules:107`).
  - Production Build (`next build`): **BLOCKED** inside 4 GiB / 0-swap sandbox alongside `next dev`; gated via `.github/workflows/ci-verification.yml` (`>= 8 GB RAM` clean runner).
- **Remaining to satisfy Phase Completion Standard:**
  1. Execute `.github/workflows/ci-verification.yml` on a clean `>= 8 GB RAM` CI runner to verify standalone `next build`.
  2. Provision Linux container runtime for Phase 08 sandboxed command execution before production cutover.
  3. Live browser test verification across desktop and mobile viewports (scheduled after backend modules).
- **Blockers:** 4 GiB / 0-swap container cgroup ceiling for `next build`; missing container sandbox runtime in dev container; ephemeral `/opt/oriv-toolchain` resets for compiler tests.
