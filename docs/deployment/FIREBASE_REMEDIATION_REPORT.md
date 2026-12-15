# ORI V STUDIO — Firebase Remediation Sprint 01 Report

**Scope:** Local Remediation of Blockers B-01 through B-04 and High-Priority Security Risks (H-01 through H-05)  
**Target Firebase Project:** `analytical-portfolio-xqmt3`  
**Target Named Firestore Database:** `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`  
**Target Storage Bucket:** `analytical-portfolio-xqmt3.firebasestorage.app`  
**Production Changes Made:** **NONE** (zero deployments, zero production DB/IAM/key mutations)

---

## 1. Executive Summary & Itemized Status

| Item | Description | Local Code & Config Status | Production Execution Status |
|---|---|---|---|
| **B-01** | Firebase CLI configuration (`firebase.json`, `.firebaserc`) targeting named DB & bucket without accidental default target | `COMPLETE` | Awaiting operator deployment approval |
| **B-02** | Firebase Admin SDK readiness validator, fail-closed checks, and IAM/Secret Manager runbook | `COMPLETE` (local validator & docs) / `PARTIAL` overall | `BLOCKED` on operator provisioning live service account & secrets in production |
| **B-03** | Removal of 2 redundant single-field + `__name__ ASC` indexes (`users`, `roleAssignments`) & verified query matrix | `COMPLETE` | Awaiting operator index deploy |
| **B-04** | Hardening `projects`, `workspaces`, and `users` delete in `firestore.rules` + migrating `services/projects.service.ts` to Phase 04 APIs | `COMPLETE` | Awaiting operator rules & app rollout |
| **H-01** | Removal of hardcoded admin email (`origlena0299@gmail.com`) from `firestore.rules` + single-use server `POST /api/admin/bootstrap` | `COMPLETE` | Operator runs one-time bootstrap after backend deploy |
| **H-02** | Hardening `comments` rules to scope reads/writes to public `communityProjects` or project owner/admin & prevent `projectId` reassignment | `COMPLETE` | Awaiting operator rules deploy |
| **H-03** | Removal of `(default)` DB fallback in `storage.rules`, active-project write guard, and VFS ID regex tightening | `COMPLETE` | Awaiting operator storage rules deploy |
| **H-04** | `AUTH_TRUST_PROXY` default safety (`false` in dev), `validateAuthProxyConfig()`, multi-hop & fail-closed tests | `COMPLETE` | Operator sets `AUTH_TRUST_PROXY="true"` + hops in prod |
| **H-05** | Integration of Phases 03–05 (`workspaces`, `projectRevisions`, VFS metadata & reference-protected Storage blobs) into account deletion cascade | `COMPLETE` | Awaiting operator app rollout |

---

## 2. Detailed Remediation Breakdown

### B-01 — Firebase CLI Configuration
- **Files Created:** `firebase.json`, `.firebaserc`.
- **Configuration Verified:**
  - `firebase.json` explicitly targets named Firestore database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`, `firestore.rules`, `firestore.indexes.json`, and pins Cloud Storage bucket `analytical-portfolio-xqmt3.firebasestorage.app` to `storage.rules`.
  - `.firebaserc` defines `"production": "analytical-portfolio-xqmt3"` and intentionally omits `"default"` so operators must pass `--project production` explicitly.
- **Schema Check:** Validated against `node_modules/firebase-tools/schema/firebase-config.json` (`firebase-tools@15.39.0`).

### B-02 — Firebase Admin Credentials & Least-Privilege IAM Readiness
- **Code Added:** `validateFirebaseAdminReadiness(env)` in `lib/firebase/admin.ts` (server-only, non-secret diagnostic checking env var presence, PEM format after `\n` normalization, project ID parity against public config, named database ID, and bucket presence).
- **Fail-Closed Verification:** Confirmed `getFirebaseAdminDb()` and `getFirebaseAdminStorage()` return `null` when service-account credentials are absent, causing all Phase 02–05 server routes to return `503 ADMIN_SERVICE_ACCOUNT_REQUIRED`.
- **Least-Privilege IAM Matrix (Operator Action Required in Production):**
  - `roles/datastore.user` — Firestore Admin read/write/transactions for Phases 01–05 and `authRateLimits`.
  - `roles/firebaseauth.admin` — Session cookie creation, revocation checks, token revocation, account disable/delete.
  - `roles/storage.objectAdmin` (bucket-scoped to `gs://analytical-portfolio-xqmt3.firebasestorage.app` via IAM condition or bucket-level IAM binding rather than project-wide) — VFS object put/get/list/delete.
  - `roles/iam.serviceAccountTokenCreator` (scoped to the runtime service account itself) — Required only if V4 signed download URLs (`iam.serviceAccounts.signBlob`) are enabled. If signed URLs are disabled and all downloads stream exclusively through authenticated server endpoints, this role can be omitted.
- **Secret Handling:** Store `FIREBASE_ADMIN_PRIVATE_KEY` in Google Secret Manager (or hosting secret vault) with literal newlines escaped as `\n` if injected via `.env` format, rotate keys on a 90-day cadence (or adopt Workload Identity Federation on Cloud Run / GKE to eliminate static JSON keys completely).
- **Production Status:** `BLOCKED` until operator provisions the service account, configures IAM + GCS CORS, and attaches secrets to the production runtime.

### B-03 — Firestore Composite Index Cleanup
- **File Modified:** `firestore.indexes.json`.
- **Removed Redundant Entries (2):**
  1. `users`: `[accountStatus ASC, __name__ ASC]` (already covered by Firestore automatic single-field index).
  2. `roleAssignments`: `[role ASC, __name__ ASC]` (already covered by Firestore automatic single-field index).
- **Preserved Valid Composite Indexes:** **23** across `users`, `userActivity`, `userDeletionJobs`, `workspaces`, `workspaceDeletionJobs`, `projects`, `projectRevisions`, `projectActivity`, `projectDeletionJobs`, `projectDirectories`, `projectFiles`, `filesystemOperations`, and `filesystemDeletionJobs`.
- **Zero duplicates, zero redundant single-field+`__name__ ASC` entries.**

### B-04 — Project & Workspace Client Write Hardening
- **Files Modified:** `firestore.rules`, `services/projects.service.ts`.
- **Rules Hardened:**
  - `/projects/{projectId}`: `allow create, update, delete: if false;` (reads preserved for public, unlisted direct `get`, owner, and admin).
  - `/workspaces/{workspaceId}`: `allow create, update, delete: if false;` (reads preserved for owner and admin).
  - `/users/{userId}`: `allow delete: if false;` (forces all account deletions through Phase 02/Sprint 01 cascade orchestrator).
- **Client Migration:** `services/projects.service.ts` migrated `persistNewProject`, `persistUpdatedProject`, and `removeProject` from direct client Firestore writes to authenticated Phase 04 server API calls (`POST /api/projects`, `PATCH /api/projects/[id]`, `DELETE /api/projects/[id]`) using `Authorization: Bearer <idToken>` and `X-Requested-With: ori-v-studio`. See `docs/security/PROJECT_WORKSPACE_SECURITY.md`.

### H-01 — Removal of Hardcoded Admin Email Bypass & Single-Use Bootstrap API
- **Files Modified/Created:** `firestore.rules`, `server/users/route-handlers.ts`, `app/api/admin/bootstrap/route.ts`.
- **Changes:**
  - Removed `request.auth.token.email == 'origlena0299@gmail.com'` from `isAdmin()` in `firestore.rules`.
  - Added `isActiveAccount()` guard inside `isAdmin()` so suspended/pending-deletion accounts immediately lose admin rule access.
  - Exposed `POST /api/admin/bootstrap` requiring verified Firebase Auth + CSRF + match against `SUPER_ADMIN_BOOTSTRAP_UIDS` or verified `SUPER_ADMIN_BOOTSTRAP_EMAIL`, succeeding strictly once when zero active `SUPER_ADMIN`s exist in `roleAssignments`.

### H-02 — Comments Authorization Hardening
- **File Modified:** `firestore.rules`.
- **Changes:**
  - Replaced blanket `allow read: if isAuthenticated()` with `allow get, list: if isPublicCommunityProject(resource.data.projectId) || isProjectOwnerDoc(resource.data.projectId) || isOwner(resource.data.authorId) || isAdmin();`.
  - Restricted `allow create` to active accounts with valid comment fields where `authorId == request.auth.uid` AND target `projectId` is a public community project or owned by the caller (or admin).
  - Restricted `allow update` to author-only body edits (`affectedKeys().hasOnly(['body'])`), making `projectId`, `authorId`, `commentId`, `authorName`, and `createdAt` immutable.
  - Preserved `allow delete` for comment author, project owner (moderation), and admin.

### H-03 — Storage Rules Database Pinning & VFS Hardening
- **File Modified:** `storage.rules`.
- **Changes:**
  - Removed `/databases/(default)/documents/projects/$(projectId)` fallback from `isProjectOwner(projectId)`.
  - Pinned strictly to `/databases/ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf/documents/projects/$(projectId)` with `isValidProjectId(projectId)`.
  - Added `isActiveProjectOwner(projectId)` requiring `status == 'ACTIVE'` (or absent on legacy docs) for client-writable legacy paths (`assets`, `exports`, `firmware`, `community/thumbnails`).
  - Tightened VFS segment matching to `^file_[a-f0-9]{16}$` and `^crev_[a-f0-9]{16}$`, retaining `allow write, delete: if false;`.

### H-04 — Reverse Proxy & Distributed Rate Limiting
- **File Modified:** `server/auth/rate-limiter.ts`.
- **Changes:**
  - Preserved safe development default `AUTH_TRUST_PROXY=false` (spoofed forwarding headers ignored).
  - Added `validateAuthProxyConfig(env)` to validate `AUTH_TRUST_PROXY` and `AUTH_TRUSTED_PROXY_HOPS` (`1..10`) and emit clear production posture warnings if `AUTH_TRUST_PROXY=false` or `AUTH_RATE_LIMIT_FAIL_CLOSED=false` when `NODE_ENV=production`.

### H-05 — Account Deletion Cascade (Phases 03–05)
- **Files Modified:** `server/users/types.ts`, `server/users/firestore-adapter.ts`, `server/users/deletion.service.ts`, `server/users/route-handlers.ts`.
- **Changes:** Integrated preflight foreign-owner workspace/project checks, checkpointed VFS & reference-protected Storage cleanup (`cleanupProjectFilesystem`), `projectRevisions` cleanup, dual `ownerId`/`ownerUid` project cleanup, `workspaces` cleanup, preserved immutable audit trails, and extended orphan verification. See `docs/security/ACCOUNT_DELETION_CASCADE.md`.

---

## 3. Remaining Non-Blocking / Medium-Priority Follow-Ups (Post-Sprint)
1. **Live Firebase Emulator Rules Verification:** Install Java (JDK 17+) in CI or staging runner and execute live Firestore & Storage Rules Emulator tests against `firestore.rules` and `storage.rules` prior to production cutover.
2. **Firestore TTL for `authRateLimits`:** Add a Firestore `Timestamp` `expiresAt` field alongside `expiresAtMs` and enable native Firestore TTL auto-cleanup.
3. **App Check Activation:** Configure `NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY` (reCAPTCHA v3) for production abuse prevention.
