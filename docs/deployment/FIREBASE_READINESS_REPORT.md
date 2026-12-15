# ORI V STUDIO — Firebase Deployment Readiness Report

**Audit Type:** Read-Only Pre-Production Readiness & Security Audit  
**Scope:** Phases 01–05 Local Firebase Configuration (`firestore.rules`, `firestore.indexes.json`, `storage.rules`, `firebase-blueprint.json`, `firebase-applet-config.json`, Firebase Admin & Client SDK wiring, server adapters, and environment configuration)  
**Target Firebase Project:** `analytical-portfolio-xqmt3`  
**Target Named Firestore Database:** `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`  
**Target Storage Bucket:** `analytical-portfolio-xqmt3.firebasestorage.app`  
**Production Changes Made During Audit:** None (0 deployments, 0 rule/index/data/code modifications)

---

## 1. Executive Readiness Verdict

> **READINESS STATUS (POST-REMEDIATION SPRINT 01): `CONDITIONALLY READY — LOCAL CODE/CONFIG REMEDIATED; 1 OPERATOR PRODUCTION GATE (B-02 SECRETS/IAM) + EMULATOR VERIFICATION REMAIN`**

Remediation Sprint 01 locally resolved **B-01** (`firebase.json`/`.firebaserc`), **B-03** (removed 2 redundant single-field indexes from `firestore.indexes.json`), **B-04** (locked `projects`, `workspaces`, and `users` delete to server-only APIs and migrated `services/projects.service.ts`), and **all 5 High Risks (H-01 to H-05)** (removed hardcoded admin email bypass + added `POST /api/admin/bootstrap`, scoped `comments`, pinned `storage.rules` to the single named DB, added `validateAuthProxyConfig()`, and integrated Phases 03–05 into the account deletion cascade). See `FIREBASE_REMEDIATION_REPORT.md` and `FIREBASE_LOCAL_VALIDATION.md`.

| Severity | Original Count | Post-Sprint 01 Local Status | Summary |
|---|---:|---|---|
| **Critical Blocker (P0)** | **4** | **3 Local COMPLETE / 1 Prod BLOCKED (B-02)** | B-01, B-03, B-04 remediated locally. **B-02** requires operator to provision live service account, IAM roles, GCS CORS, and `FIREBASE_ADMIN_*` secrets in production. |
| **High Risk (P1)** | **5** | **5 Local COMPLETE** | H-01 through H-05 remediated locally and verified by `server/security/firebase-remediation-sprint01.test.ts` (83/83 backend/architecture/security tests passing). |
| **Medium Risk (P2)** | **4** | **1 Remediated / 3 Tracked** | VFS ID regexes & `firestore.rules` header updated; `authRateLimits` Firestore TTL, intentional public thumbnail read, and App Check remain tracked. |
| **Emulator Verification** | **1** | **BLOCKED (Sandbox lacks Java)** | Live Firebase Rules Emulator could not execute in sandbox (`NO_JAVA`); operator must run emulator checks on a JDK 17+ workstation/CI prior to deploy. |

---

## 2. Critical Blockers (Must Resolve Before Production Deployment)

### Blocker B-01 — Missing `firebase.json` and `.firebaserc` at Workspace Root
- **Evidence:** Root directory inspection confirmed neither `firebase.json` nor `.firebaserc` exists.
- **Impact:**
  - `firebase deploy --only firestore:rules,firestore:indexes,storage` **cannot run**.
  - Without a `"firestore": { "database": "ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf", ... }` block in `firebase.json`, CLI deployments default to `(default)` instead of the application's named Firestore database.
  - Note: Built-in rules-only deployment tools deploy `firestore.rules` only and do **not** deploy `firestore.indexes.json` or `storage.rules`.
- **Required Fix Before Deploy:** Create `firebase.json` (explicitly targeting the named database, `firestore.rules`, `firestore.indexes.json`, and `storage.rules`) and `.firebaserc` before executing the deployment plan.

### Blocker B-02 — Missing Firebase Admin Service Account Credentials & Required IAM Permissions
- **Evidence:** `FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, and `FIREBASE_ADMIN_PRIVATE_KEY` are currently unset in the runtime environment (`lib/firebase/admin.ts:17–39`).
- **Impact:**
  - `getFirebaseAdminDb()` (`lib/firebase/admin.ts:98`) and `getFirebaseAdminStorage()` (`lib/firebase/admin.ts:110`) return `null`.
  - **All** Phase 02 (Users), Phase 03 (Workspaces), Phase 04 (Projects), and Phase 05 (VFS) backend routes fail closed with `503`.
  - Session cookies (`POST /api/auth/session`) fall back to 1-hour ID tokens without server revocation checks (`verifyIdToken(..., false)`).
  - Distributed rate limiting (`server/auth/rate-limiter.ts`) falls back to degraded pass-through (or `503` if `AUTH_RATE_LIMIT_FAIL_CLOSED="true"`).
- **Required Fix Before Deploy:** Provision a GCP service account on a Blaze-enabled Firebase/GCP project with these minimum IAM roles and inject credentials into the production secret store:
  - `roles/datastore.user` (Firestore Admin read/write/transactions)
  - `roles/storage.objectAdmin` (Firebase Storage VFS put/get/list/delete)
  - `roles/firebaseauth.admin` (Session cookies, refresh token revocation, account disable/delete)
  - `roles/iam.serviceAccountTokenCreator` (`iam.serviceAccounts.signBlob`, required by `server/filesystem/storage-adapter.ts:106` for V4 signed download URLs)

### Blocker B-03 — Potentially Invalid Composite Index Entries in `firestore.indexes.json`
- **Evidence:** `firestore.indexes.json` defines two 2-field composite indexes whose only fields are a single ascending field plus `__name__ ASC`:
  1. Lines 3–10: `users` — `[accountStatus ASC, __name__ ASC]`
  2. Lines 48–54: `roleAssignments` — `[role ASC, __name__ ASC]`
- **Impact:** In Cloud Firestore, automatic single-field indexes already index `(field ASC, __name__ ASC)`. Deploying an explicit composite index with only `[field ASC, __name__ ASC]` causes the Firestore Admin API / Firebase CLI (`firebase deploy --only firestore:indexes`) to reject the deployment with `HTTP 400 INVALID_ARGUMENT: this index is not necessary`.
- **Required Fix Before Deploy:** Remove those two redundant composite index definitions (or dry-run validate against a staging project via Firebase CLI) before deploying `firestore.indexes.json` to production.

### Blocker B-04 — Direct Client Write/Delete Bypass of Server-Side Authorization & Lifecycle Invariants
- **Evidence:** `firestore.rules` still allows direct Firebase Client SDK mutations on core collections now governed by Phases 02–05 server services:
  - **`/projects/{projectId}` (`firestore.rules:262–282`):**
    - `allow delete` permits owners to directly delete a project document via Client SDK (used by legacy `lib/firebase/firestore.ts:231`), **completely bypassing** Phase 04 dependency blocks (`submissions`, `communityProjects`), revision retention policies (`projectRevisions`), deletion audit logs, and Phase 05 VFS cleanup (leaving orphaned `projectDirectories`, `projectFiles`, and Storage blobs under `projects/{projectId}/vfs/*`).
    - `allow update` does **not** verify `resource.data.status == 'ACTIVE'`, allowing direct client edits to `ARCHIVED` or `PENDING_DELETION` projects and bypassing Phase 04 `version` optimistic concurrency and `projectActivity` audit logging.
    - `allow create` and `allow update` accept any syntactically valid `workspaceId` string without checking that the workspace exists, is `ACTIVE`, or is owned by `request.auth.uid` (cross-user workspace association spoofing).
  - **`/workspaces/{workspaceId}` (`firestore.rules:504–521`):**
    - `allow delete: if false;` is properly locked, **but** `allow create` and `allow update` still allow direct client writes. Crucially, `allow update` permits changing `workspaceStatus` to `'PENDING_DELETION'` or `'DELETED'` (`validWorkspaceFields` line 226 allows all four statuses), mutating `settings`/`layout` without server schema validation, and skipping monotonic `version` increments.
  - **`/users/{userId}` (`firestore.rules:242–244`):**
    - Direct client `create`/`update` bypasses `profileVersion` optimistic concurrency and `userActivity` auditing; `allow delete: if isAdmin();` permits direct admin deletion of a user document without running Phase 02's safe deletion orchestrator.
- **Required Fix / Decision Before Deploy:** Either (a) migrate remaining legacy client writes in `lib/firebase/firestore.ts` to the Phase 02–04 server APIs and lock `projects`, `workspaces`, and `users` client writes (`allow create, update, delete: if false;`), OR (b) at minimum harden `firestore.rules` immediately to deny `projects` client `delete`, require `resource.data.status == 'ACTIVE'` on `projects` update, restrict `workspaces` client `workspaceStatus` transitions to `['ACTIVE', 'ARCHIVED']`, and require `get(/databases/$(database)/documents/workspaces/$(data.workspaceId)).data.ownerUid == request.auth.uid` on `projects` workspace association.

---

## 3. Detailed 14-Point Audit Findings

### 3.1 `firestore.rules` — Conflicts, Duplicates & Security Verification
- **Conflicting / Duplicate Matchers:** **None.** All 24 collection `match` blocks (`lines 239–595`) target distinct top-level paths, terminated by a strict default-deny catch-all (`match /{document=**} { allow read, write: if false; }`, lines 600–602).
- **Server-Only Collections Properly Locked (`allow create, update, delete: if false;`):**
  - `roleAssignments` (line 476), `userActivity` (line 485), `userDeletionJobs` (line 494), `workspaceDeletionJobs` (line 531), `projectRevisions` (line 540), `projectActivity` (line 549), `projectDeletionJobs` (line 558), `projectDirectories` (line 567), `projectFiles` (line 576), `filesystemOperations` (line 585), `filesystemDeletionJobs` (line 594), and implicit `authRateLimits` (caught by default-deny).
- **High Risk H-01 — Hardcoded Admin Email Backdoor (`firestore.rules:42–43`):**
  - `isAdmin()` grants unconditional Firestore admin privileges to verified email `origlena0299@gmail.com` directly in rules, bypassing `roleAssignments` revocation and audit trails. Once the initial `SUPER_ADMIN` is provisioned via Phase 02's server bootstrap endpoint (`SUPER_ADMIN_BOOTSTRAP_EMAIL` / `SUPER_ADMIN_BOOTSTRAP_UIDS`), this hardcoded bypass should be removed from `firestore.rules`.
- **High Risk H-02 — Over-Permissive `comments` Rules (`firestore.rules:422–431`):**
  - `allow read: if isAuthenticated() || exists(.../communityProjects/$(resource.data.projectId));` allows any signed-in user to read comments on any `projectId`, and `allow create` does not verify that `projectId` is a public community project.
- **Role Escalation Check:** **PASS** on `users` self-create/update (`validUserCreate` restricts `accountRole` to `['student', 'engineer']`, `systemRole` to `'USER'`, `accountStatus` to `'ACTIVE'`, `plan` to `'Student Free'`; `validUserSelfUpdate` locks `accountRole`, `systemRole`, `accountStatus`, `email`, `plan`, and `createdAt`).
- **Rule Read-Cost Budget:** `isAdmin()` executes up to 2 `exists()`/`get()` calls per evaluated request (`roleAssignments` + `users`), which is well within Firestore's 10-call limit per single-doc request, though list queries referencing `isAdmin()` on large collections incur per-query lookup overhead.
- **Documentation Drift:** Header comment (`firestore.rules:4`) still reads `11 Collections` instead of `24 Collections (+1 server-only rate-limit collection)`.

### 3.2 `firestore.indexes.json` — Query-to-Index Cross-Check Matrix
Every `.where()` and `.orderBy()` query across `server/users/firestore-adapter.ts`, `server/workspaces/firestore-adapter.ts`, `server/projects/firestore-adapter.ts`, `server/filesystem/firestore-adapter.ts`, `server/auth/rate-limiter.ts`, `app/api/classroom/route.ts`, and `lib/firebase/firestore.ts` was verified against `firestore.indexes.json` (25 indexes):

| Collection | Runtime Query Location | Filter / Order Pattern | Index Status | Notes |
|---|---|---|---|---|
| `users` | `server/users/firestore-adapter.ts:601–605` | `accountStatus == X`, `orderBy(__name__)` | **BLOCKER (B-03)** | Covered by auto single-field index; explicit `[accountStatus ASC, __name__ ASC]` in `firestore.indexes.json:3–10` may fail CLI deploy. |
| `users` | Pre-provisioned | `systemRole ASC, accountStatus ASC, __name__ ASC` | OK (Unused today) | Safe to keep for future server-side role+status queries. |
| `userActivity` | `server/users/firestore-adapter.ts:700,706` | `targetUid == X`, `orderBy(createdAt DESC, __name__ DESC)` | **MATCH** | Index #3 (`lines 20–28`). |
| `userActivity` | `server/users/firestore-adapter.ts:700,703,706` | `targetUid == X, eventType == Y`, `orderBy(createdAt DESC, __name__ DESC)` | **MATCH** | Index #4 (`lines 29–38`). |
| `userDeletionJobs` | `server/users/firestore-adapter.ts:758–759` | `targetUid == X`, `orderBy(createdAt DESC)` | **MATCH** | Index #5 (`lines 39–46`). |
| `roleAssignments` | `server/users/firestore-adapter.ts:376,405,502` | `role == 'SUPER_ADMIN'` | **BLOCKER (B-03)** | Covered by auto single-field index; explicit `[role ASC, __name__ ASC]` in `firestore.indexes.json:48–54` may fail CLI deploy. |
| `workspaces` | `server/workspaces/firestore-adapter.ts:180,186` | `ownerUid == X`, `orderBy(updatedAt DESC)` | **MATCH** | Index #7 (`lines 55–63`, includes implicit `__name__ DESC`). |
| `workspaces` | `server/workspaces/firestore-adapter.ts:180,183,186` | `ownerUid == X, workspaceStatus == Y`, `orderBy(updatedAt DESC)` | **MATCH** | Index #8 (`lines 64–73`). |
| `workspaceDeletionJobs` | `server/workspaces/firestore-adapter.ts:603–604` | `workspaceId == X`, `orderBy(createdAt DESC)` | **MATCH** | Index #9 (`lines 74–81`). |
| `projects` | `server/workspaces/firestore-adapter.ts:557` | `workspaceId == X` | **MATCH** | Auto single-field index (+ index #10). |
| `projects` | `server/projects/firestore-adapter.ts:309` & `lib/firebase/firestore.ts:141` | `ownerId == X` (sorted in memory) | **MATCH** | Auto single-field index; backward compatible with legacy docs lacking `ownerUid`. |
| `projects` | `server/projects/firestore-adapter.ts:285–286` | `ownerUid == X, operationKey == Y` | **MATCH** | Index #14 (`lines 119–126`). |
| `projects` | Pre-provisioned | `ownerUid + updatedAt`, `ownerUid + status + updatedAt`, `ownerUid + workspaceId + updatedAt` | OK (Unused today) | Indexes #11–#13 ready for future sorted queries. |
| `projectRevisions` | `server/projects/firestore-adapter.ts:686–687,730–731` | `projectId == X`, `orderBy(revisionNumber DESC)` | **MATCH** | Index #15 (`lines 127–135`). |
| `projectRevisions` | `server/projects/firestore-adapter.ts:861–862` | `projectId == X, ownerUid == Y` | **MATCH** | Served via single-field index merge; index #16 (`lines 136–144`) also pre-provisioned. |
| `projectActivity` | `server/projects/firestore-adapter.ts:908–909` | `projectId == X`, `orderBy(createdAt DESC)` | **MATCH** | Index #17 (`lines 145–153`). |
| `projectDeletionJobs` | `server/projects/firestore-adapter.ts:975–976` | `projectId == X`, `orderBy(createdAt DESC)` | **MATCH** | Index #18 (`lines 154–161`). |
| `projectDirectories` | `server/filesystem/firestore-adapter.ts:49,59–60,71–73` | `projectId == X`, `+ parentDirectoryId == Y`, `+ normalizedName == Z` | **MATCH** | Single-field + Index #19 (`lines 162–170`). |
| `projectFiles` | `server/filesystem/firestore-adapter.ts:153,162–163,174–176,304` | `projectId == X`, `+ directoryId == Y`, `+ normalizedName == Z`, `storageKey == K` | **MATCH** | Single-field + Indexes #20–#22 (`lines 171–195`). |
| `filesystemOperations` | `server/filesystem/firestore-adapter.ts:326–328` | `projectId == X, ownerUid == Y, idempotencyKey == Z` | **MATCH** | Index #23 (`lines 196–204`). |
| `filesystemDeletionJobs` | `server/filesystem/firestore-adapter.ts:351–353` | `projectId == X, targetType == Y, targetId == Z` | **MATCH** | Equality merge + Index #25 (`lines 213–222`). |
| `builds`, `classrooms`, `classroomMembers`, `submissions`, `assignments`, `comments`, `communityProjects`, `notifications` | `lib/firebase/firestore.ts`, `app/api/classroom/route.ts`, `server/users/firestore-adapter.ts`, `server/projects/firestore-adapter.ts` | Single-field equality `.where(field, '==', val)` only | **MATCH** | Covered by Firestore automatic single-field indexes. |

- **Missing Composite Indexes:** **None** for currently active queries.
- **Action Required:** Remove redundant single-field+`__name__` indexes #1 and #6 (Blocker B-03) before CLI deployment.

### 3.3 `storage.rules` & VFS Path Security
- **Conflicting / Duplicate Matchers:** **None.** Six distinct path matchers (`lines 29–101`) plus default-deny catch-all (`lines 104–106`).
- **VFS Isolation (`storage.rules:96–101`):**
  - Path: `projects/{projectId}/vfs/{fileId}/{revisionId}`.
  - `allow write, delete: if false;` — Clients can **never** directly upload, overwrite, or delete VFS blobs, preventing storage-key forgery, SHA-256 bypass, and quota evasion.
  - `allow read: if isProjectOwner(projectId) && isSafeFilename(fileId) && isSafeFilename(revisionId);` — Strictly owner-scoped.
  - *Hardening suggestion (P2):* Tighten `isSafeFilename` on VFS segments to `fileId.matches('^file_[a-f0-9]{16}$')` and `revisionId.matches('^crev_[a-f0-9]{16}$')`.
- **High Risk H-03 — Dual-Database Fallback & Missing Project Status Check (`storage.rules:19–26, 40–91`):**
  - `isProjectOwner(projectId)` queries the hardcoded named database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` **and falls back** to `(default)`. In production, a stale document in `(default)` with a matching `projectId` could authorize unintended Storage access. Pin `storage.rules` to the **single active production database ID** before deployment.
  - Legacy client-writable paths (`assets`, `exports`, `firmware`, `community/thumbnails`) do not check `project.status == 'ACTIVE'`, permitting uploads/deletes on `ARCHIVED` or `PENDING_DELETION` projects.
- **Medium Risk M-01 — Public Read on Community Thumbnails (`storage.rules:84`):**
  - `match /community/{projectId}/thumbnails/{fileName}` uses `allow read: if true;` (causes 1 pre-existing ESLint warning). This is intentional for public gallery thumbnails; confirm acceptance during sign-off.

### 3.4 `firebase.json` & `.firebaserc`
- **Status:** **MISSING (Blocker B-01).** Must be created prior to any CLI deployment and configured with the exact named database ID (`ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`).

### 3.5 `firebase-blueprint.json` & Collection Registry Parity
- All 24 collections in `lib/firebase/collections.ts` (`FIRESTORE_COLLECTIONS`) have matching entity schemas and `/collection/{id}` paths in `firebase-blueprint.json` and explicit `match` rules in `firestore.rules`.
- **Gap (Medium Risk M-02):** `authRateLimits` (`server/auth/rate-limiter.ts:51`) is used by the distributed rate limiter but is absent from `FIRESTORE_COLLECTIONS` and `firebase-blueprint.json`. It is safely denied to clients by the catch-all rule, **but** its `expiresAtMs` field is stored as a numeric millisecond epoch rather than a Firestore `Timestamp`, so Firestore native TTL auto-cleanup cannot purge expired rate-limit buckets. Plan a future TTL `Timestamp` field or scheduled cleanup job.

### 3.6 Firebase Admin & Client Configuration Compatibility
- **Client Config (`lib/firebase/config.ts` & `firebase-applet-config.json`):** Env vars (`NEXT_PUBLIC_FIREBASE_*`) override `firebase-applet-config.json`. Both client (`lib/firebase/client.ts:106–108`) and server Admin (`lib/firebase/admin.ts:105`) resolve `firestoreDatabaseId` from the same `getFirebaseConfig()` helper, guaranteeing consistent named-database targeting.
- **Storage Bucket (`lib/firebase/admin.ts:25–28, 110–118`):** Resolves `FIREBASE_ADMIN_STORAGE_BUCKET` or falls back to `publicConfig.storageBucket` (`analytical-portfolio-xqmt3.firebasestorage.app`).
- **Signed URLs & Bucket CORS (Medium Risk M-03):** `server/filesystem/storage-adapter.ts:106` uses `fileRef.getSignedUrl({ version: 'v4', action: 'read', ... })`. This requires (a) `roles/iam.serviceAccountTokenCreator` on the service account, and (b) GCS bucket CORS rules allowing `GET` from the production `APP_URL` if client code fetches signed URLs directly via `fetch()`.
- **App Check:** Wired in `lib/firebase/client.ts:112–122`, currently inactive (`recaptchaSiteKey: ""` in `firebase-applet-config.json` and empty `NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY`). Recommended for production abuse protection.

### 3.7 Authentication, Authorization & Rate Limiting Compatibility
- **Unified Auth Guard (`server/auth/auth-guard.ts`):** Verifies Bearer ID tokens and `ori_v_session` HTTP-only cookies, enforces same-origin CSRF checks on mutations, and checks token revocation when Admin credentials exist.
- **Session Cookies (`server/auth/session-handler.ts:77–104`):** Uses `HttpOnly; Secure; SameSite=None; Partitioned` in production/HTTPS (compatible with iframe/embedded previews) and `SameSite=Lax` on local HTTP.
- **High Risk H-04 — Reverse-Proxy IP Rate-Limiting Default (`.env.example:55`):** `AUTH_TRUST_PROXY` defaults to `"false"`. Behind Cloud Run, Vercel, Firebase App Hosting, or a load balancer, leaving `AUTH_TRUST_PROXY="false"` causes `resolveClientIp()` (`server/auth/rate-limiter.ts:122–124`) to bucket **all** users under the single key `'untrusted-proxy-unknown'`, triggering global `429` lockouts after 15–20 requests/minute across all users. Must be set to `"true"` with accurate `AUTH_TRUSTED_PROXY_HOPS` in production.

### 3.8 Project & Workspace Ownership Isolation
- **Server-Side Isolation:** **PASS.** All Phase 03–05 services enforce `ownerUid` matching, active account checks (`accountStatus === 'ACTIVE'`), cross-project confinement (`assertSafeVfsStorageKey`), and server-generated IDs.
- **Client-Side Rules Isolation:** **PARTIAL (Blocker B-04).** Read isolation is enforced (`isOwner` / `isAdmin`, unlisted projects blocked from `list`), and server-only collections are completely locked from client writes. However, legacy client write/delete rules on `projects` and `workspaces` remain overly permissive as detailed in Blocker B-04.

### 3.9 Migration, Backward Compatibility & Existing Production Data Impact
- **Destructive Schema Migrations:** **NONE.** All Phase 02–05 fields added to `users` (`displayName`, `photoURL`, `systemRole`, `accountStatus`, `preferences`, `profileVersion`) and `projects` (`ownerUid`, `workspaceId`, `projectType`, `language`, `framework`, `status`, `provenance`, `operationKey`, `latestRevisionNumber`, `revisionCount`, `archivedAt`, `archivedBy`, `version`) are strictly additive and optional in `firestore.rules`.
- **Timestamp vs. String Compatibility:** **VERIFIED SAFE.**
  - Hybrid collections (`users`, `workspaces`, `projects`) write Firestore `FieldValue.serverTimestamp()` from both client (`lib/firebase/firestore.ts`) and server Admin adapters (`server/users`, `server/workspaces`, `server/projects`), matching `firestore.rules` (`is timestamp`).
  - `archivedAt` on `workspaces` and `projects` is consistently written as an ISO-8601 string and validated as `is string` in `firestore.rules`.
  - Server-only collections (`projectDirectories`, `projectFiles`, `projectRevisions`, `projectActivity`, `filesystemOperations`, and all `*DeletionJobs`) consistently write ISO-8601 strings; clients cannot write to them.
- **Existing Production Data Compatibility:**
  - Legacy `users` docs without `systemRole`/`accountStatus`/`profileVersion` normalize safely to `USER` / `ACTIVE` / `1` on read (`server/users/firestore-adapter.ts:69–128`) and pass `validUserSelfUpdate`.
  - Legacy `projects` docs without `ownerUid`/`status`/`version` are still returned by `listProjectsByOwner` (which queries `ownerId` for backward compatibility) and normalize safely to `ACTIVE` / `version: 1`.
- **High Risk H-05 — Incomplete Account-Deletion Cascade (`server/users/deletion.service.ts:325–497`):**
  - Phase 02's `orchestrateAccountDeletion` cleans up original Sprint 01–03 collections (`projects`, `projectVersions`, `builds`, `communityProjects`, `comments`, `submissions`, `classroomMembers`, `classrooms`, `assignments`, `notifications`, `usageRecords`, `roleAssignments`, `users`), **but does not yet delete Phase 03–05 records** (`workspaces`, `projectRevisions`, `projectDirectories`, `projectFiles`, or VFS Storage objects under `projects/{projectId}/vfs/*`).
  - Deleting a user who has created workspaces or VFS files will leave orphaned records and Storage blobs.

### 3.10 Production Environment Variables Audit
| Variable | Scope | Required in Prod? | Current Status | Notes |
|---|---|---|---|---|
| `NEXT_PUBLIC_FIREBASE_API_KEY` | Client | Yes (or applet config) | Present in `firebase-applet-config.json` | Public web identifier. |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | Client | Yes (or applet config) | Present in `firebase-applet-config.json` | Must match authorized domains in Firebase Auth. |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | Client | Yes (or applet config) | `analytical-portfolio-xqmt3` | Must match `FIREBASE_ADMIN_PROJECT_ID`. |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | Client | Yes (or applet config) | `analytical-portfolio-xqmt3.firebasestorage.app` | Must match initialized GCS bucket. |
| `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID` | Client | Yes (or applet config) | Present in `firebase-applet-config.json` | Public web identifier. |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | Client | Yes (or applet config) | Present in `firebase-applet-config.json` | Public web identifier. |
| `NEXT_PUBLIC_FIREBASE_FIRESTORE_DATABASE_ID` | Client + Server | Yes (named DB) | `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` | Leave empty only if using `(default)`. |
| `NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY` | Client | Recommended | **UNSET** | Enables reCAPTCHA v3 App Check. |
| `FIREBASE_ADMIN_PROJECT_ID` | Server-only | **YES (P0)** | **MISSING** | Required for all Phase 02–05 APIs. |
| `FIREBASE_ADMIN_CLIENT_EMAIL` | Server-only | **YES (P0)** | **MISSING** | Service account email. |
| `FIREBASE_ADMIN_PRIVATE_KEY` | Server-only | **YES (P0)** | **MISSING** | PEM key with `\n` escapes; secret manager only. |
| `FIREBASE_ADMIN_STORAGE_BUCKET` | Server-only | Optional | Unset (falls back to public bucket) | Set explicitly in production to avoid drift. |
| `AUTH_TRUST_PROXY` | Server-only | **YES behind proxy (P1)** | Defaults `"false"` | Set `"true"` behind Cloud Run/Vercel/LB. |
| `AUTH_TRUSTED_PROXY_HOPS` | Server-only | **YES behind proxy (P1)** | Defaults `"1"` | Match exact trusted proxy hop count. |
| `AUTH_RATE_LIMIT_FAIL_CLOSED` | Server-only | Policy decision | Defaults `"false"` | Recommend `"true"` in production once Firestore Admin is verified. |
| `AUTH_SESSION_MAX_AGE_SEC` | Server-only | Optional | Defaults `432000` (5 days) | Bounded to `[300, 1209600]`. |
| `SUPER_ADMIN_BOOTSTRAP_UIDS` / `SUPER_ADMIN_BOOTSTRAP_EMAIL` | Server-only | **YES (initial bootstrap only)** | **UNSET** | Set for one-time bootstrap, then clear/unset post-bootstrap. |
| `ACCOUNT_DELETION_REAUTH_MAX_AGE_SEC` | Server-only | Optional | Defaults `300` (5 min) | Bounded to `[30, 3600]`. |
| `APP_URL` | Server | Yes | `http://localhost:3000` in `.env.example` | Set to production HTTPS origin. |
| `ORIV_DOCKER_WORKER` | Server | Optional | `.env.example` uses `"false"` | *Note:* `server/compiler/build-queue.ts:241` checks `=== '1'` (not `'true'`). |

---

## 4. Security Risk Register Summary

| ID | Risk | Severity | Affected Component | Mitigation |
|---|---|---|---|---|
| **B-04** | Direct Client SDK delete/update bypasses Phase 04/05 server lifecycle, dependency blocks, and VFS cleanup | **Critical** | `firestore.rules:262–282, 504–521` | Lock `projects` delete and archived updates; restrict `workspaces` status mutations; migrate remaining client writes to server APIs. |
| **H-01** | Hardcoded admin email in `firestore.rules` bypasses `roleAssignments` audit & revocation | **High** | `firestore.rules:42–43` | Remove hardcoded email after bootstrapping `SUPER_ADMIN` in `roleAssignments`. |
| **H-02** | Any authenticated user can read/post `comments` on non-public project IDs | **High** | `firestore.rules:422–431` | Require `exists(.../communityProjects/$(projectId))` on both `read` and `create`. |
| **H-03** | `storage.rules` dual-database fallback (`(default)`) & missing project status check | **High** | `storage.rules:19–26, 40–91` | Pin `storage.rules` to the single active database ID; optionally require `status == 'ACTIVE'` for writes. |
| **H-04** | `AUTH_TRUST_PROXY=false` collapses all proxied users into one IP rate-limit bucket | **High** | `.env.example:55`, `server/auth/rate-limiter.ts` | Set `AUTH_TRUST_PROXY="true"` and correct `AUTH_TRUSTED_PROXY_HOPS` in production. |
| **H-05** | User account deletion leaves orphaned `workspaces`, `projectRevisions`, VFS metadata, and Storage blobs | **High** | `server/users/deletion.service.ts` | Extend account deletion orchestrator before enabling self-service deletion at scale. |
| **M-01** | Open public read on `community/{projectId}/thumbnails/{fileName}` | **Medium** | `storage.rules:84` | Intentional for public thumbnails; document acceptance. |
| **M-02** | `authRateLimits` documents never auto-expire (numeric `expiresAtMs`, no Firestore TTL `Timestamp`) | **Medium** | `server/auth/rate-limiter.ts:212` | Add Firestore `Timestamp` `expiresAt` field + TTL policy or scheduled purge. |
| **M-03** | V4 signed download URLs require `iam.serviceAccounts.signBlob` and GCS bucket CORS | **Medium** | `server/filesystem/storage-adapter.ts:106` | Grant `roles/iam.serviceAccountTokenCreator` and configure bucket CORS. |
| **M-04** | `FIREBASE_SETUP.md` and `firestore.rules` header comment out of date (list 11 collections) | **Low** | `FIREBASE_SETUP.md`, `firestore.rules:4` | Update documentation after deployment readiness changes are approved. |

---

## 5. Manual Approval Checklist (Pre-Deployment Gate)

Production deployment **MUST NOT** proceed until every item below is explicitly reviewed and signed off by the engineering lead:

- [x] **Blocker B-01 (Local COMPLETE):** `firebase.json` and `.firebaserc` created and verified to target database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` and bucket `analytical-portfolio-xqmt3.firebasestorage.app` with no implicit `"default"` target.
- [ ] **Blocker B-02 (Operator Action Required — BLOCKED):** Blaze-enabled Firebase/GCP project verified; production service account created with least-privilege IAM roles (`datastore.user`, bucket-scoped `storage.objectAdmin`, `firebaseauth.admin`, and self-scoped `iam.serviceAccountTokenCreator` if signed URLs enabled); `FIREBASE_ADMIN_*` secrets loaded into production secret manager; verified via `validateFirebaseAdminReadiness()`.
- [x] **Blocker B-03 (Local COMPLETE):** Redundant single-field+`__name__` indexes (#1 on `users`, #6 on `roleAssignments`) removed from `firestore.indexes.json` (23 valid composite indexes remain).
- [x] **Blocker B-04 (Local COMPLETE):** Direct client writes/deletes on `projects`, `workspaces`, and `users` delete locked (`if false`) in `firestore.rules`; `services/projects.service.ts` migrated to Phase 04 server APIs.
- [x] **High Risks H-01 – H-05 (Local COMPLETE):** Hardcoded admin email removed + `POST /api/admin/bootstrap` added; `comments` scoped to public community projects or project owner/admin; `storage.rules` pinned strictly to named DB with active-project write guard and strict VFS ID regexes; `validateAuthProxyConfig()` added; Phase 03–05 account deletion cascade integrated.
- [ ] **Live Emulator Rules Verification (Operator Action Required):** Run Firebase Firestore & Storage Rules Emulator on a JDK 17+ workstation/CI to verify `firestore.rules` and `storage.rules` live.
- [ ] **Production Proxy & Bootstrap Env Vars:** Configure `AUTH_TRUST_PROXY="true"`, accurate `AUTH_TRUSTED_PROXY_HOPS`, `AUTH_RATE_LIMIT_FAIL_CLOSED="true"`, and temporary `SUPER_ADMIN_BOOTSTRAP_EMAIL`/`SUPER_ADMIN_BOOTSTRAP_UIDS` (unset immediately after Stage 6).
- [ ] **Backup Verified:** Current live Firestore database exported to GCS backup bucket and current live `firestore.rules`, `firestore.indexes.json`, and `storage.rules` archived locally (see `FIREBASE_ROLLBACK_PLAN.md`).
- [ ] **Explicit Deployment Approval:** Engineering Lead / Project Owner written approval recorded to begin `FIREBASE_DEPLOYMENT_PLAN.md`.
