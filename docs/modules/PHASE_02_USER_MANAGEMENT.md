# ORI V STUDIO — Phase 02: User Management System

**Module Version:** 2.0.0  
**Phase Status:** Complete (Implementation & Automated Verification; Production Rules Pending Explicit Approval)  
**Database Engine:** Cloud Firestore (`ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`)  
**Authentication Boundary:** Phase 01 Unified Authentication Guard (`server/auth/auth-guard.ts`)

---

## 1. Architecture Overview

Phase 02 implements a complete, server-authoritative User Management System built directly on top of Phase 01's authentication, CSRF, and distributed rate-limiting layer.

```
Client / Studio UI
  │  (Bearer Firebase ID Token OR HttpOnly Session Cookie + Same-Origin CSRF)
  ▼
Next.js App Router API Routes
  ├── GET / PATCH  /api/profile
  ├── GET          /api/admin/users
  ├── GET / PATCH  /api/admin/users/[uid]
  ├── GET / POST   /api/account/deletion
  └── GET          /api/account/activity
  │
  ▼
server/auth/auth-guard.ts  (requireAuth: IP/UID rate limit, Origin CSRF, Firebase token/cookie verification)
  │
  ▼
server/users/route-handlers.ts  (Zod validation, admin RBAC guard, Cache-Control: no-store)
  │
  ├── server/users/profile.service.ts   (auto-provision, normalization, immutable field guard, optimistic concurrency)
  ├── server/users/role.service.ts      (SUPER_ADMIN / ADMIN / USER RBAC, bootstrap, last-SUPER_ADMIN protection)
  ├── server/users/admin.service.ts     (paginated user queries, detail + activity summary, suspend/reactivate)
  ├── server/users/deletion.service.ts  (reauth check, shared-classroom blocker, idempotent multi-step cleanup, orphan check)
  └── server/users/activity.service.ts  (immutable audit writer, sensitive metadata sanitizer, cursor pagination)
  │
  ▼
server/users/firestore-adapter.ts  (Firestore transactions, batched deletes, Firebase Admin Auth lifecycle)
```

---

## 2. User Profile Schema

Stored in Firestore collection `users/{uid}`. Backwards-compatible legacy aliases (`name`, `avatarUrl`, `accountRole`, `role`, `organization`, `plan`) are maintained alongside Phase 02 canonical fields so existing Studio views continue operating seamlessly.

| Field | Type | Mutability | Description |
| :--- | :--- | :--- | :--- |
| `uid` | `string` | Immutable | Authoritative Firebase Auth UID (always sourced from verified token). |
| `displayName` | `string` (2–80 chars) | User-updatable | Normalized display name (`name` kept in sync). |
| `email` | `string` | Immutable (Auth) | Authoritative email mirrored from Firebase Authentication. |
| `photoURL` | `string \| null` (HTTPS, ≤512) | User-updatable | Profile image URL (`avatarUrl` kept in sync when non-null). |
| `bio` | `string` (≤240 chars) | User-updatable | Normalized multiline biography. |
| `accountStatus` | `'ACTIVE' \| 'SUSPENDED' \| 'PENDING_DELETION' \| 'DELETED'` | Server/Admin only | Lifecycle state governing API and profile access. |
| `systemRole` | `'SUPER_ADMIN' \| 'ADMIN' \| 'USER'` | Server/Super Admin only | Authoritative RBAC system role mirrored from `roleAssignments/{uid}`. |
| `preferences` | `UserPreferences` | User-updatable | `{ theme, locale, editorFontSize, compactConsole, emailDigest }`. |
| `profileVersion` | `integer` (≥1) | Server-managed | Monotonic optimistic-concurrency counter incremented on every transactional mutation. |
| `createdAt` | `ISO 8601 string` | Immutable | Creation timestamp. |
| `updatedAt` | `ISO 8601 string` | Server-managed | Last modification timestamp. |
| `suspendedAt` / `suspendedBy` / `suspendedReason` | `string \| null` | Server/Admin only | Populated when suspended; cleared on reactivation. |

**Optimistic Concurrency Control:** Callers may pass `expectedProfileVersion` in `PATCH /api/profile`. Inside a Firestore transaction, if `current.profileVersion !== expectedProfileVersion`, the server rejects the write with `409 Conflict` (`PROFILE_VERSION_CONFLICT`) and returns `currentVersion`.

---

## 3. Role Architecture & Initial `SUPER_ADMIN` Bootstrap

### System Roles
1. **`USER`** (default): Standard workspace member. Can manage only their own profile, view their own activity, and initiate their own account deletion.
2. **`ADMIN`**: Operational administrator. Can list users, inspect user details and activity summaries, suspend/reactivate `USER` accounts, and initiate deletion for `USER` accounts. Cannot assign/revoke `ADMIN` or `SUPER_ADMIN` roles and cannot modify or delete `ADMIN`/`SUPER_ADMIN` accounts.
3. **`SUPER_ADMIN`**: Platform owner. Full administrative control, including promoting/demoting `ADMIN` and `SUPER_ADMIN` accounts.

### Role Safety Invariants
- **Authoritative Storage:** Roles live in `roleAssignments/{uid}` (and are mirrored transactionally to `users/{uid}.systemRole` and `accountRole`). Client writes to `roleAssignments` and to `users.systemRole` are denied in `firestore.rules`.
- **No Self-Escalation / Self-Lockout:** `actor.uid === targetUid` is always rejected (`403 SELF_ROLE_CHANGE_FORBIDDEN`).
- **Last `SUPER_ADMIN` Protection:** Inside a Firestore transaction, demoting, suspending, or deleting a `SUPER_ADMIN` verifies at least one other `SUPER_ADMIN` exists in `roleAssignments`; otherwise it fails with `409 LAST_SUPER_ADMIN_PROTECTED`.
- **Explicit Controlled Bootstrap:** `bootstrapInitialSuperAdmin()` in `server/users/role.service.ts` fails closed unless:
  1. Zero `SUPER_ADMIN` records exist in `roleAssignments`, AND
  2. The target identity matches `SUPER_ADMIN_BOOTSTRAP_UIDS` (comma-separated UID allowlist) OR matches `SUPER_ADMIN_BOOTSTRAP_EMAIL` with `emailVerified === true`.
  - Bootstrap writes `bootstrap: true` to `roleAssignments/{uid}` and logs an immutable `SUPER_ADMIN_BOOTSTRAPPED` audit entry.

---

## 4. Authorization Model

Every Phase 02 endpoint follows a strict defense-in-depth sequence:
1. **CSRF & Origin Protection:** Mutating requests (`POST`, `PATCH`, `DELETE`) verify same-origin headers via `isSameOriginMutation()` in `requireAuth`.
2. **Distributed Rate Limiting:** IP-based bucket (pre-auth) and UID-based bucket (post-auth) via `server/auth/rate-limiter.ts`.
3. **Cryptographic Authentication:** Firebase ID token (`Authorization: Bearer`) or `HttpOnly` session cookie verified by Firebase Admin SDK.
4. **Server-Side RBAC & Account Status Check:** Administrative routes resolve the actor's authoritative role from `roleAssignments` / `users` and verify `accountStatus === 'ACTIVE'`.
5. **Input Validation:** Strict Zod schemas (`.strict()` on mutation payloads) reject unknown or immutable fields before any database write.
6. **Firestore Rules Defense-in-Depth:** Even if a client attempts direct Firestore access, `firestore.rules` blocks writes to `roleAssignments`, `userActivity`, `userDeletionJobs`, and immutable `users` fields.

---

## 5. Administrative & User API Documentation

All responses set `Cache-Control: no-store`.

### `GET /api/profile`
- **Auth:** Authenticated user (`USER`, `ADMIN`, `SUPER_ADMIN`).
- **Behavior:** Returns the caller's profile. Auto-initializes a canonical `users/{uid}` document from verified Firebase Auth claims on first access and records `PROFILE_CREATED`.
- **Response (`200`):** `{ profile: UserProfileDocument, created: boolean }`.

### `PATCH /api/profile`
- **Auth:** Authenticated `ACTIVE` user + CSRF.
- **Body:** `{ displayName?, photoURL?, bio?, role?, organization?, preferences?, expectedProfileVersion? }` (legacy aliases `name`, `avatarUrl` accepted).
- **Errors:** `400 IMMUTABLE_FIELD_MODIFICATION`, `400 INVALID_PROFILE_PAYLOAD`, `403 ACCOUNT_SUSPENDED`, `403 ACCOUNT_LOCKED`, `409 PROFILE_VERSION_CONFLICT`.
- **Response (`200`):** `{ updated: true, uid, profileVersion, changedFields, profile }`.

### `GET /api/admin/users`
- **Auth:** Active `ADMIN` or `SUPER_ADMIN`.
- **Query Params:** `limit` (1–50, default 20), `cursor` (last UID from previous page), `status` (`ACTIVE|SUSPENDED|PENDING_DELETION|DELETED`), `role` (`SUPER_ADMIN|ADMIN|USER`), `search` (substring match on UID/displayName/email).
- **Response (`200`):** `{ users: AdminUserSummary[], pagination: { nextCursor, hasMore, count, limit } }`.

### `GET /api/admin/users/[uid]`
- **Auth:** Active `ADMIN` or `SUPER_ADMIN`.
- **Response (`200`):** `{ user, activitySummary, latestDeletionJob }`.

### `PATCH /api/admin/users/[uid]`
- **Auth:** Active `ADMIN` or `SUPER_ADMIN` + CSRF.
- **Body (Discriminated Union):**
  - `{ action: "ASSIGN_ROLE", role: "SUPER_ADMIN"|"ADMIN"|"USER", reason: string }` (`SUPER_ADMIN` only)
  - `{ action: "SUSPEND", reason: string }` (disables Firebase Auth user + revokes refresh tokens)
  - `{ action: "REACTIVATE", reason: string }` (re-enables Firebase Auth user)
- **Errors:** `403 SELF_ROLE_CHANGE_FORBIDDEN`, `403 INSUFFICIENT_ROLE_PRIVILEGE`, `403 SUPER_ADMIN_PROTECTED`, `409 LAST_SUPER_ADMIN_PROTECTED`.

### `GET /api/account/deletion`
- **Auth:** Authenticated user (own status) or Admin (`?targetUid=<uid>` / `?jobId=<jobId>`).
- **Response (`200`):** `{ job: AccountDeletionJob | null }`.

### `POST /api/account/deletion`
- **Auth:** Authenticated user (self) or Admin (`targetUid` specified) + CSRF.
- **Body:** `{ confirmation: string, reason?: string, targetUid?: string, retryJobId?: string }`.
  - Self confirmation: `"DELETE_MY_ACCOUNT"` or `"DELETE <your-email>"`.
  - Admin confirmation: `"DELETE_USER:<targetUid>"` or `"DELETE <target-email>"`.
- **Reauthentication:** Self-initiated deletions verify `nowSec - auth_time <= ACCOUNT_DELETION_REAUTH_MAX_AGE_SEC` (default `300` seconds); stale sessions return `401 REAUTHENTICATION_REQUIRED`.
- **Responses:** `200` (`COMPLETED` or idempotent replay), `202` (`PARTIAL_FAILURE` with checkpoint details for retry), `409` (`DELETION_BLOCKED_BY_SHARED_RESOURCES` or `LAST_SUPER_ADMIN_PROTECTED`).

### `GET /api/account/activity`
- **Auth:** Authenticated user (own feed) or Admin (`?targetUid=<uid>`).
- **Query Params:** `limit` (1–50, default 20), `cursor`, `eventType`, `targetUid`.
- **Response (`200`):** `{ targetUid, activities: UserActivityRecord[], pagination }`.

---

## 6. Account Deletion Lifecycle & Data Ownership Matrix

Account deletion is orchestrated through persistent checkpointed jobs in `userDeletionJobs/{jobId}`.

### Lifecycle Steps
1. `preflight_checks`: Inspects `classrooms` owned by `targetUid`. If any classroom has other enrolled members in `classroomMembers`, deletion pauses in `BLOCKED` (`409 DELETION_BLOCKED_BY_SHARED_RESOURCES`) and lists exact `blockedResources` so shared classroom state is never destroyed.
2. `mark_pending_deletion`: Transactionally marks `users/{uid}.accountStatus = 'PENDING_DELETION'` and logs `ACCOUNT_DELETION_REQUESTED`.
3. `revoke_sessions`: Calls `setUserDisabled(uid, true)` and `revokeRefreshTokens(uid)` via Firebase Admin Auth.
4. Owner-scoped collection cleanup:
   - **Deleted (strictly target-owned):** `projects` (`ownerId`), `projectVersions` (`ownerId`), `builds` (`userId`), `communityProjects` (`ownerId`), `comments` (`authorId`), `submissions` (`studentId`), `classroomMembers` (`userId`), empty owned `classrooms` + their `assignments`, `notifications` (`userId`), `usageRecords/{uid}`, `roleAssignments/{uid}`, `users/{uid}`.
   - **Preserved (shared / compliance):** Classrooms owned by other instructors (and peer memberships/projects), immutable `userActivity` audit logs, and `userDeletionJobs` orchestration records.
5. `delete_firebase_auth_user`: Deletes the Firebase Auth account (treats `auth/user-not-found` idempotently).
6. `verify_no_orphans`: Scans all user-owned collections to confirm zero remaining references (`orphanCheck.verified === true`).

### Retry & Partial Failure Semantics
- Each completed step is persisted to `job.completedSteps`.
- If any step throws, the job transitions to `PARTIAL_FAILURE` with the failed step recorded in `job.failedSteps`, logs `ACCOUNT_DELETION_FAILED`, and returns HTTP `202`.
- Retrying with `retryJobId` (or repeating the request for the same user) resumes strictly from the first uncompleted step.
- Replaying a `COMPLETED` job returns `200` with `idempotentReplay: true`.

---

## 7. Activity Logging Architecture

- Stored in `userActivity/{activityId}`.
- **Events Recorded:** `PROFILE_CREATED`, `PROFILE_UPDATED`, `ROLE_CHANGED`, `SUPER_ADMIN_BOOTSTRAPPED`, `ACCOUNT_SUSPENDED`, `ACCOUNT_REACTIVATED`, `ACCOUNT_DELETION_REQUESTED`, `ACCOUNT_DELETION_BLOCKED`, `ACCOUNT_DELETION_FAILED`, `ACCOUNT_DELETION_COMPLETED`, `SECURITY_SETTING_CHANGED`.
- **Immutability:** `firestore.rules` enforces `allow create, update, delete: if false;` on `/userActivity/{activityId}`. Only trusted server code appends entries; no update or delete API exists.
- **Sensitive Data Exclusion:** `sanitizeActivityMetadata()` strips keys matching `/password|passwd|pwd|token|cookie|secret|private[_-]?key|authorization|api[_-]?key|credential|session/i` and values matching PEM private keys, Bearer tokens, or `ori_v_session=` cookies.

---

## 8. Firestore Collections & Composite Indexes

Updated in `lib/firebase/collections.ts`, `firebase-blueprint.json`, `firestore.rules`, and `firestore.indexes.json`:
- `users/{uid}` — Extended with `displayName`, `photoURL`, `bio`, `systemRole`, `accountStatus`, `preferences`, `profileVersion`, `suspendedAt/By/Reason`.
- `roleAssignments/{uid}` — Server-authoritative RBAC ledger (client writes denied).
- `userActivity/{activityId}` — Immutable security & lifecycle audit log (client writes denied).
- `userDeletionJobs/{jobId}` — Checkpointed deletion orchestration state (client writes denied).

Composite indexes defined in `firestore.indexes.json`:
- `users`: `(accountStatus ASC, createdAt DESC)`, `(systemRole ASC, createdAt DESC)`, `(accountStatus ASC, systemRole ASC, createdAt DESC)`
- `userActivity`: `(targetUid ASC, createdAt DESC)`, `(targetUid ASC, eventType ASC, createdAt DESC)`
- `userDeletionJobs`: `(targetUid ASC, updatedAt DESC)`
- `roleAssignments`: `(role ASC, updatedAt DESC)`

---

## 9. Security Decisions

- **No Client-Trusted Roles or Status:** All authorization decisions resolve roles from server Firestore state (`roleAssignments`), never from client request bodies or unverified JWT fields.
- **Strict Input Filtering:** `.strict()` Zod schemas plus explicit immutable field checks prevent mass assignment attacks on `PATCH /api/profile`.
- **Reauthentication & Explicit Confirmation:** Account deletion enforces fresh `auth_time` and explicit confirmation phrases to mitigate stolen-session account destruction.
- **Shared-Resource Non-Destruction:** Active shared classrooms block instructor deletion until ownership transfer rather than cascading deletion into students' coursework.

---

## 10. Migration & Deployment Instructions

1. **Backwards Compatibility for Existing `users` Documents:** Existing Phase 00/01 `users/{uid}` documents without `profileVersion`, `accountStatus`, `systemRole`, or `preferences` are automatically hydrated with safe defaults (`profileVersion: 1`, `accountStatus: 'ACTIVE'`, `systemRole` mapped from `accountRole`, `DEFAULT_USER_PREFERENCES`) on read and normalized on first transactional update.
2. **Deploy Firestore Rules & Indexes (Requires Explicit Approval):**
   - `firestore.rules` and `firestore.indexes.json` have been updated locally and **not yet deployed** to production.
   - After approval, deploy rules via the Firebase rules deployment step and apply `firestore.indexes.json` to database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`.
3. **Bootstrap Initial `SUPER_ADMIN`:** Configure `SUPER_ADMIN_BOOTSTRAP_UIDS` or `SUPER_ADMIN_BOOTSTRAP_EMAIL` in server environment variables and invoke `bootstrapInitialSuperAdmin()` once for the verified platform owner account.

---

## 11. Environment Variables

Declared in `.env.example`:
- `SUPER_ADMIN_BOOTSTRAP_UIDS` — Optional comma-separated Firebase UIDs permitted for one-time initial `SUPER_ADMIN` bootstrap when zero `SUPER_ADMIN` assignments exist.
- `SUPER_ADMIN_BOOTSTRAP_EMAIL` — Optional verified email permitted for one-time initial `SUPER_ADMIN` bootstrap.
- `ACCOUNT_DELETION_REAUTH_MAX_AGE_SEC` — Maximum age in seconds of Firebase Auth `auth_time` for user-initiated deletion (default `300`, range `30–3600`).
- Existing Phase 01 variables: `FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, `FIREBASE_ADMIN_PRIVATE_KEY`, `TRUSTED_PROXY_COUNT`.

---

## 12. Testing Instructions

Run the Phase 02 User Management test suite alongside Phase 01 and core regression suites:

```bash
npx --yes tsx --test \
  features/users/user-management.test.ts \
  server/auth/auth-system.test.ts \
  lib/stability-audit.test.ts \
  lib/firebase/firebase-architecture.test.ts \
  lib/validation.test.ts \
  lib/workspace-logic.test.ts \
  features/hardware/hardware-engine.test.ts
```

Run static checks:
```bash
npx tsc --noEmit
npm run lint
npm run build
```

---

## 13. Known Limitations

- **Starter Tier / Missing Service Account Credentials:** In environments without `FIREBASE_ADMIN_*` credentials configured, server-side Firestore/Auth mutations (`FirestoreUsersDataStore`, `FirebaseAdminUsersAuthProvider`) fail closed with `503 ADMIN_SERVICE_ACCOUNT_REQUIRED`. Full live Firestore transactional execution, Firebase Auth account disable/delete, and refresh-token revocation require configured Firebase Admin service account credentials in production.
- **Automated Test Environment:** `features/users/user-management.test.ts` exercises the full service, RBAC, optimistic concurrency, deletion orchestration, and HTTP route handler stack against an in-memory transactional `UsersDataStore` and `UsersAuthProvider` test double, supplemented by real runtime checks against production route exports, Zod schemas, `firestore.rules`, `firebase-blueprint.json`, and `firestore.indexes.json`.
- **Firestore Rules Not Yet Deployed:** Production Firestore rules and composite indexes await explicit operator approval before deployment.
