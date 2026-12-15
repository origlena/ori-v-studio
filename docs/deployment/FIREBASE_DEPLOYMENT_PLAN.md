# ORI V STUDIO — Firebase Production Deployment Plan

**Status:** Proposal Only — **DO NOT EXECUTE** without explicit written approval and completion of the Pre-Deployment Blocker Gates in `FIREBASE_READINESS_REPORT.md`.  
**Target Firebase Project:** `analytical-portfolio-xqmt3`  
**Target Named Firestore Database:** `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`  
**Target Storage Bucket:** `analytical-portfolio-xqmt3.firebasestorage.app`

---

## 1. Deployment Ordering Dependencies

Firebase resources have strict dependency ordering. Deploying out of order will cause production errors (`FAILED_PRECONDITION` missing-index failures, `503` Admin failures, or `PERMISSION_DENIED` lockouts):

```
[Stage 0: Pre-Deployment Backups & Blocker Fixes]
        │
        ▼
[Stage 1: GCP IAM, Storage Bucket CORS & Production Env Secrets]
        │
        ▼
[Stage 2: Firestore Composite Indexes] ──► WAIT until ALL 23+ indexes reach state = READY
        │
        ▼
[Stage 3: Firebase Storage Security Rules (storage.rules)]
        │
        ▼
[Stage 4: Cloud Firestore Security Rules (firestore.rules)]
        │
        ▼
[Stage 5: Application Server Rollout (Next.js Backend + Env Vars)]
        │
        ▼
[Stage 6: One-Time SUPER_ADMIN Bootstrap & Hardcoded Bypass Removal]
        │
        ▼
[Stage 7: Post-Deployment Verification & Smoke Tests]
```

**Why this order is mandatory:**
1. **Backups before any mutation** guarantee instant, lossless rollback.
2. **Composite indexes MUST be `READY` before routing traffic** to Phase 02–05 API routes (`userActivity`, `workspaces`, `projectRevisions`, `projectActivity`, `projectFiles`, `projectDirectories`, `filesystemOperations`, `*DeletionJobs`), otherwise Firestore throws `9 FAILED_PRECONDITION`.
3. **`storage.rules` deploys before/with `firestore.rules`** so VFS objects (`projects/{projectId}/vfs/{fileId}/{revisionId}`) are immediately protected against client writes before any VFS API endpoints accept traffic.
4. **Application server rollout follows rules + indexes** so the first live request hitting Phase 02–05 endpoints sees valid indexes, active Storage rules, and valid Admin credentials.
5. **`SUPER_ADMIN` bootstrap runs once** after the backend is live, after which the temporary bootstrap env vars and hardcoded email in `firestore.rules` are removed.

---

## 2. Required Credentials & Permissions

### 2.1 Operator CLI Credentials (Human / CI Deployer)
- Authenticated Google account with **Firebase Admin** (`roles/firebase.admin`) or **Owner** on project `analytical-portfolio-xqmt3` (or equivalent split roles: `roles/datastore.indexAdmin`, `roles/firebaserules.admin`, `roles/storage.admin`).
- Tools required on the deployment workstation/runner:
  - `firebase-tools` (`npx firebase-tools@latest`)
  - `gcloud` CLI (for Firestore managed exports, GCS CORS, and IAM verification)

### 2.2 Runtime Service Account Credentials (Backend Server)
Create or designate a dedicated service account (e.g., `oriv-studio-backend@analytical-portfolio-xqmt3.iam.gserviceaccount.com`) with **minimum required IAM roles**:

| IAM Role | Purpose |
|---|---|
| `roles/datastore.user` | Server-side Firestore Admin read/write/transactions (Phases 01–05 & `authRateLimits`) |
| `roles/storage.objectAdmin` | VFS Storage object put/get/list/delete on `projects/{projectId}/vfs/*` |
| `roles/firebaseauth.admin` | Session cookie minting (`createSessionCookie`), revocation checks, `revokeRefreshTokens`, user disable/delete |
| `roles/iam.serviceAccountTokenCreator` | V4 signed URL signing (`iam.serviceAccounts.signBlob`) for VFS file downloads (`server/filesystem/storage-adapter.ts:106`) |

> **Security Requirement:** Store `FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, and `FIREBASE_ADMIN_PRIVATE_KEY` exclusively in your production secret manager (never commit to Git, never prefix with `NEXT_PUBLIC_`).

---

## 3. Step-by-Step Deployment Sequence

### Stage 0 — Pre-Deployment Backups & Verification Gate (Mandatory)

1. **Archive current live Firebase state** (see `FIREBASE_ROLLBACK_PLAN.md` Section 2 for exact commands):
   - Export current live Firestore database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` to a versioned Cloud Storage backup bucket (`gs://<backup-bucket>/firestore-pre-phase05-<YYYYMMDD-HHMM>/`).
   - Save a timestamped copy of currently deployed live `firestore.rules`, `firestore.indexes.json`, and `storage.rules` from Firebase Console / REST API.
2. **Confirm Remediation Sprint 01 local fixes are present on the release commit:**
   - **B-01 (`COMPLETE`):** `firebase.json` pins `database: "ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf"` and `storage[0].bucket: "analytical-portfolio-xqmt3.firebasestorage.app"`; `.firebaserc` defines `"production": "analytical-portfolio-xqmt3"` with no implicit `"default"` target.
   - **B-03 (`COMPLETE`):** `firestore.indexes.json` contains exactly 23 valid composite indexes (redundant single-field+`__name__` indexes removed).
   - **B-04 & H-01–H-05 (`COMPLETE`):** `firestore.rules` locks `projects`, `workspaces`, and `users` delete to server APIs, removes hardcoded admin email, and scopes `comments`; `storage.rules` pins strictly to the named DB; `services/projects.service.ts` routes mutations to `/api/projects/*`; `POST /api/admin/bootstrap` and Phase 03–05 account deletion cascade are live in code.
3. **Run pre-deploy static, unit, and emulator validation (on a workstation/CI with JDK 17+):**
   ```bash
   npx eslint firestore.rules storage.rules
   npx tsc --noEmit
   npx tsx --test server/security/firebase-remediation-sprint01.test.ts
   npm run build
   # Run live Rules Emulator verification (requires JDK 17+)
   npx firebase emulators:exec --only firestore,storage --project demo-oriv-local \
     "npx tsx --test server/security/firebase-remediation-sprint01.test.ts"
   ```
   Confirm `0` errors before continuing.

---

### Stage 1 — Provision Cloud Services, Storage Bucket CORS & Production Secrets

1. **Verify Blaze billing & initialized services** in Firebase Console:
   - Firebase Authentication enabled (Email/Password + Google OAuth; production domain added to **Authorized domains**).
   - Cloud Firestore named database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` active.
   - Cloud Storage bucket `analytical-portfolio-xqmt3.firebasestorage.app` active.
2. **Configure GCS Bucket CORS** (required if browser clients fetch V4 signed VFS download URLs directly):
   ```bash
   # Save cors.json with your exact production APP_URL origin(s)
   gcloud storage buckets update gs://analytical-portfolio-xqmt3.firebasestorage.app \
     --cors-file=cors.json
   ```
   Example `cors.json`:
   ```json
   [
     {
       "origin": ["https://your-production-domain.example"],
       "method": ["GET", "HEAD"],
       "responseHeader": ["Content-Type", "Content-Disposition", "Content-Length"],
       "maxAgeSeconds": 3600
     }
   ]
   ```
3. **Configure Production Environment Variables (Secret Manager / Hosting Env):**
   - `APP_URL="https://<production-domain>"`
   - `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`, `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`, `NEXT_PUBLIC_FIREBASE_APP_ID`
   - `NEXT_PUBLIC_FIREBASE_FIRESTORE_DATABASE_ID="ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf"`
   - `NEXT_PUBLIC_FIREBASE_APPCHECK_SITE_KEY="<recaptcha-v3-site-key>"` *(recommended)*
   - `FIREBASE_ADMIN_PROJECT_ID="analytical-portfolio-xqmt3"`
   - `FIREBASE_ADMIN_CLIENT_EMAIL="<service-account-email>"`
   - `FIREBASE_ADMIN_PRIVATE_KEY="<pem-with-escaped-newlines>"`
   - `FIREBASE_ADMIN_STORAGE_BUCKET="analytical-portfolio-xqmt3.firebasestorage.app"`
   - `AUTH_TRUST_PROXY="true"` *(when behind Cloud Run / Vercel / Firebase App Hosting / Load Balancer)*
   - `AUTH_TRUSTED_PROXY_HOPS="1"` *(match actual reverse-proxy hop count)*
   - `AUTH_RATE_LIMIT_FAIL_CLOSED="true"` *(recommended for production)*
   - `SUPER_ADMIN_BOOTSTRAP_EMAIL="<verified-owner-email>"` *(temporary — unset after Stage 6)*

---

### Stage 2 — Deploy Firestore Composite Indexes (FIRST Firebase Artifact)

1. Authenticate CLI (explicit `--project production` required because `.firebaserc` intentionally omits `"default"`):
   ```bash
   npx firebase login
   ```
2. Deploy composite indexes **only**:
   ```bash
   npx firebase deploy --project production --only firestore:indexes
   ```
3. **Index Build Requirements & Wait Gate:**
   - Monitor index build status until **every** index (all 23 composite indexes) transitions from `CREATING` to `READY`:
     ```bash
     gcloud firestore indexes composite list \
       --project=analytical-portfolio-xqmt3 \
       --database=ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf
     ```
   - **Expected build time:**
     - Empty or small collections (<10,000 docs): **2–5 minutes**.
     - Medium collections (10k–500k docs): **10–45 minutes**.
     - Large collections (>500k docs): **1–3+ hours**.
   - **DO NOT proceed to Stage 5** until zero indexes remain in `CREATING` or `ERROR` state.

---

### Stage 3 — Deploy Firebase Storage Security Rules

1. Deploy `storage.rules` only:
   ```bash
   npx firebase deploy --project production --only storage
   ```
2. Verify in Firebase Console → **Storage → Rules** that the active release timestamp updated, pins strictly to `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` (no `(default)` fallback), enforces `isActiveProjectOwner` on legacy writable paths, and denies client `write, delete` on `projects/{projectId}/vfs/{fileId}/{revisionId}`.

---

### Stage 4 — Deploy Cloud Firestore Security Rules

> **CRITICAL ROLLOUT ORDER FOR B-04:** Because `firestore.rules` denies direct client SDK writes to `/projects` and `/workspaces`, deploy the updated Next.js application server (Stage 5) immediately after or in lockstep with Stage 4 so browser sessions use the migrated `services/projects.service.ts` (`/api/projects/*`) rather than legacy client Firestore SDK writes.

1. Run final syntax/lint verification on `firestore.rules`:
   ```bash
   npx eslint firestore.rules
   ```
2. Deploy `firestore.rules` targeting the named database configured in `firebase.json`:
   ```bash
   npx firebase deploy --project production --only firestore:rules
   ```
3. Verify in Firebase Console → **Firestore Database → `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf` → Rules** that the new ruleset release is active, contains no hardcoded email bypass, and zero unexpected `PERMISSION_DENIED` spikes occur.

---

### Stage 5 — Deploy Next.js Application Backend

1. Deploy the production build (`npm run build` / `npm run start`) with the Stage 1 environment variables attached.
2. Confirm `/api/auth/session` (`GET` with valid token) reports:
   - `adminStatus.hasServiceAccount === true`
   - `adminStatus.databaseId === "ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf"`
   - `adminStatus.storageBucket === "analytical-portfolio-xqmt3.firebasestorage.app"`
   - `X-RateLimit-Backend: firestore-distributed` (and NO `X-RateLimit-Degraded: true` header)

---

### Stage 6 — One-Time `SUPER_ADMIN` Bootstrap Verification

1. Sign in as the designated owner account (with verified email matching `SUPER_ADMIN_BOOTSTRAP_EMAIL` or UID in `SUPER_ADMIN_BOOTSTRAP_UIDS`) and invoke `POST /api/admin/bootstrap` with `Authorization: Bearer <idToken>` and `X-Requested-With: ori-v-studio`.
2. Verify `201 Created` and confirm in Firestore that:
   - `roleAssignments/{ownerUid}` exists with `role: "SUPER_ADMIN"`, `bootstrap: true`.
   - `users/{ownerUid}` has `systemRole: "SUPER_ADMIN"`.
   - `userActivity` recorded `SUPER_ADMIN_BOOTSTRAPPED`.
3. Verify invoking `POST /api/admin/bootstrap` a second time returns `409 SUPER_ADMIN_ALREADY_PROVISIONED`.
4. **Unset** `SUPER_ADMIN_BOOTSTRAP_EMAIL` and `SUPER_ADMIN_BOOTSTRAP_UIDS` from production environment variables and redeploy/restart the backend. *(Note: The hardcoded email bypass has already been removed from `firestore.rules` in Remediation Sprint 01.)*

---

### Stage 7 — Post-Deployment Verification & Smoke Tests

Execute the following non-destructive verification checks using a dedicated staging/test user account:

1. **Auth & Session Cookies:** Sign in -> `POST /api/auth/session` returns `session.mode === "session-cookie"` and `revocationSupported === true` -> `GET /api/auth/session` returns `200` -> `DELETE /api/auth/session` returns `revoked === true` and subsequent reuse of the old session cookie returns `401 SESSION_REVOKED`.
2. **Distributed Rate Limiter:** Inspect response headers on `/api/auth/session` -> confirm `X-RateLimit-Backend: firestore-distributed` and confirm `authRateLimits` receives hashed bucket documents (client read of `authRateLimits` returns `PERMISSION_DENIED`).
3. **User Profile & Activity (Phase 02):** `GET /api/profile` -> `PATCH /api/profile` -> `GET /api/account/activity` returns paginated `PROFILE_UPDATED` record (verifies `userActivity` composite index).
4. **Workspace Lifecycle (Phase 03):** Create -> List (`GET /api/workspaces` verifies `workspaces` composite index) -> Update layout with optimistic concurrency -> Archive -> Restore -> Delete test workspace. Confirm direct client SDK write to `/workspaces/{id}` returns `permission-denied`.
5. **Project Lifecycle & Revisions (Phase 04):** Create project -> Update -> Create revision -> List revisions -> Rollback -> Delete project. Confirm direct client SDK create/update/delete on `/projects/{id}` returns `permission-denied`.
6. **VFS Engine & Storage Security (Phase 05):**
   - Create directory -> Create text & binary file -> Read content (SHA-256 verified) -> Update content -> Copy/Move -> Delete file & directory.
   - Verify direct client SDK write attempt to `projects/{testProjectId}/vfs/file_0000000000000001/crev_0000000000000001` is **REJECTED** (`storage/unauthorized`).
   - Verify cross-user read attempt on another user's project, workspace, private project comments, VFS file, and Storage VFS object is **REJECTED**.
7. **Account Deletion Cascade (Phases 03–05):** Delete a dedicated disposable test account containing a workspace, project, revision, and VFS file -> confirm `COMPLETED` with `orphanCheck.verified === true` and zero remaining documents or unshared VFS Storage blobs.

---

## 4. Go / No-Go Sign-Off Table

| Gate | Owner | Status | Sign-Off |
|---|---|---|---|
| Local P0 Blockers B-01, B-03, B-04 & High Risks H-01–H-05 remediated | Backend Lead | **COMPLETE (Local)** | `________` |
| Live Firebase Rules Emulator verification (JDK 17+ runner) | Security / QA | **Pending (Operator)** | `________` |
| Pre-deployment Firestore export & rules snapshot verified | DevOps / SRE | **Pending (Operator)** | `________` |
| Blocker B-02: IAM roles, GCS CORS & `FIREBASE_ADMIN_*` secrets verified | Security / Infra | **BLOCKED (Operator)** | `________` |
| Final Go-Live Authorization | Project Owner | **Pending** | `________` |
