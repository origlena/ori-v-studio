# ORI V STUDIO — Phase 03: Workspace Management System

**Module Version:** 3.0.0  
**Phase Status:** Complete (Implementation & Automated Verification; Production Rules & Indexes Pending Explicit Approval)  
**Database Engine:** Cloud Firestore (`ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`)  
**Authentication & RBAC Dependencies:** Phase 01 (`server/auth/auth-guard.ts`, `server/auth/rate-limiter.ts`), Phase 02 (`server/users/role.service.ts`)

---

## 1. Architecture Overview

Phase 03 introduces server-authoritative Workspace Management and Layout Persistence while preserving all existing client Studio layout behavior (`stores/useWorkspaceStore.ts`, `lib/workspace-logic.ts`).

```
Client / Studio IDE
  │  (Firebase Bearer ID Token OR HttpOnly Session Cookie + Same-Origin CSRF)
  ▼
Next.js App Router API Routes
  ├── GET / POST           /api/workspaces
  ├── GET / PATCH / DELETE /api/workspaces/[workspaceId]
  ├── GET / PATCH          /api/workspaces/[workspaceId]/layout
  └── POST                 /api/workspaces/[workspaceId]/restore
  │
  ▼
server/auth/auth-guard.ts  (requireAuth: IP/UID rate limit, Origin CSRF, Firebase Auth verification)
  │
  ▼
server/workspaces/route-handlers.ts  (WorkspaceActor resolution via Phase 02 RBAC, Cache-Control: no-store)
  │
  ├── server/workspaces/permissions.service.ts  (OWNER / EDIT / READ capability matrix & isolation)
  ├── server/workspaces/workspace.service.ts    (CRUD lifecycle, archive/restore, settings, optimistic concurrency)
  ├── server/workspaces/layout.service.ts       (versioned layout save/restore, clampPanelSize reuse, 16 KiB & script guard)
  └── server/workspaces/deletion.service.ts     (project dependency blocker, checkpointed retryable deletion)
  │
  ▼
server/workspaces/firestore-adapter.ts  (Firestore transactions across `workspaces` & `workspaceDeletionJobs`)
```

---

## 2. Workspace Schema (`workspaces/{workspaceId}`)

| Field | Type | Mutability | Description |
| :--- | :--- | :--- | :--- |
| `workspaceId` | `string` (`ws_<hex16>`) | Server-generated, immutable | Unique workspace identifier. |
| `ownerUid` | `string` | Server-assigned, immutable | Authoritative owner Firebase UID (always derived from verified token). |
| `name` | `string` (2–80 chars) | Editable (`OWNER` / `EDIT`) | Normalized workspace display title. |
| `description` | `string` (≤300 chars) | Editable (`OWNER` / `EDIT`) | Normalized multiline workspace description. |
| `workspaceStatus` | `'ACTIVE' \| 'ARCHIVED' \| 'PENDING_DELETION' \| 'DELETED'` | Lifecycle (`OWNER` only) | Current lifecycle state. |
| `settings` | `WorkspaceSettings` | Editable (`OWNER` / `EDIT`) | Validated board, grid, validation, and editor preferences (`schemaVersion: 1`). |
| `layout` | `WorkspaceLayout` | Editable (`OWNER` / `EDIT`) | Versioned panel visibility, clamped panel sizes, panel order, editor split/tabs, and viewport zoom/pan (`layoutVersion >= 1`). |
| `version` | `integer` (≥1) | Server-managed | Monotonic optimistic-concurrency version counter incremented on transactional writes. |
| `archivedAt` / `archivedBy` | `string \| null` | Server-managed | Audit metadata set on archival and cleared on restore. |
| `createdAt` / `updatedAt` | `Timestamp` (ISO in API) | Server-managed | Authoritative server timestamps. |

---

## 3. Ownership Model

- **Server-Assigned Ownership:** `ownerUid` is strictly populated from `auth.user.uid` during `POST /api/workspaces`. Supplying `ownerUid` or `ownerId` in any request payload is rejected with `400 IMMUTABLE_FIELD_MODIFICATION`.
- **Cross-User Isolation:** Knowing another user's `workspaceId` never grants read, edit, layout, restore, or delete access. Unauthorized callers receive `403 WORKSPACE_ACCESS_DENIED` with zero workspace metadata leaked.
- **Inactive Account Guard:** Accounts whose Phase 02 `accountStatus` is not `ACTIVE` (e.g., `SUSPENDED`, `PENDING_DELETION`) are blocked with `403 ACCOUNT_INACTIVE`.

---

## 4. Permission Model

Server-side capability enforcement in `server/workspaces/permissions.service.ts`:

| Permission | Read Workspace & Layout | Edit Metadata, Settings & Layout | Archive / Restore / Delete |
| :--- | :---: | :---: | :---: |
| **`OWNER`** (workspace owner) | Yes | Yes | Yes |
| **`EDIT`** (server-resolved edit tier) | Yes | Yes | No (`403`) |
| **`READ`** (Phase 02 `ADMIN` / `SUPER_ADMIN` support inspection) | Yes | No (`403`) | No (`403`) |
| *Unrelated authenticated user* | No (`403`) | No (`403`) | No (`403`) |

> **Workspace Sharing Scope Note:** Multi-user workspace sharing and collaborator invitation management are **not implemented in Phase 03** because the current ORI V STUDIO architecture models personal workspaces and classroom cohorts separately. No placeholder or fake sharing endpoints were added. The `OWNER` / `EDIT` / `READ` server capability matrix is cleanly enforced without exposing unbacked collaboration features.

---

## 5. API Contracts

All endpoints apply Phase 01 `requireAuth`, distributed IP/UID rate limiting, `Cache-Control: no-store`, and same-origin CSRF protection on mutations (`POST`, `PATCH`, `DELETE`).

### `POST /api/workspaces`
- Creates a workspace with server-generated `workspaceId` (`ws_*`), defaults, and optional validated `settings`/`layout`.
- **Response (`201`):** `{ workspace, permission: 'OWNER' }`.

### `GET /api/workspaces`
- Lists workspaces owned by the authenticated caller.
- **Query Params:** `limit` (1–50, default 20), `cursor` (last `workspaceId`), `status` (`ACTIVE|ARCHIVED`), `includeArchived` (`true|false`, default `false`), `search`.
- **Response (`200`):** `{ workspaces: WorkspaceSummary[], pagination: { nextCursor, hasMore, count, limit } }`.

### `GET /api/workspaces/[workspaceId]`
- Retrieves a workspace document with transparent schema migration applied to `settings` and `layout`.
- **Response (`200`):** `{ workspace, permission }`.

### `PATCH /api/workspaces/[workspaceId]`
- Updates `name`, `description`, `settings`, or transitions `workspaceStatus` (`ACTIVE` <-> `ARCHIVED`, owner-only).
- Supports optional `expectedVersion` for optimistic concurrency (`409 WORKSPACE_VERSION_CONFLICT`).
- Rejects updates to archived workspaces until restored (`409 WORKSPACE_ARCHIVED`).
- **Response (`200`):** `{ updated: true, workspace, changedFields, permission }`.

### `POST /api/workspaces/[workspaceId]/restore`
- Restores an `ARCHIVED` workspace back to `ACTIVE` (`OWNER` only). Idempotent when already `ACTIVE` (`alreadyActive: true`).
- **Response (`200`):** `{ restored: true, alreadyActive, workspace }`.

### `GET /api/workspaces/[workspaceId]/layout`
- Retrieves the versioned server-persisted Studio layout state.
- **Response (`200`):** `{ workspaceId, layout, permission }`.

### `PATCH /api/workspaces/[workspaceId]/layout`
- Atomically saves panel visibility, panel sizes (clamped via `clampPanelSize` from `lib/workspace-logic.ts`), unique `panelOrder`, editor split/tabs, and viewport `zoom`/`panX`/`panY`/`showGrid`.
- Supports optional `expectedLayoutVersion` (`409 LAYOUT_VERSION_CONFLICT` with `currentLayoutVersion`).
- Enforces 16 KiB payload ceiling (`413 LAYOUT_PAYLOAD_TOO_LARGE`) and blocks executable/script content (`400 UNSAFE_LAYOUT_CONTENT`).
- **Response (`200`):** `{ saved: true, workspaceId, layout, workspaceVersion, permission }`.

### `DELETE /api/workspaces/[workspaceId]`
- Owner-only permanent deletion backed by `workspaceDeletionJobs`.
- Optional JSON body: `{ reason?: string, retryJobId?: string }`.
- **Responses:** `200` (`COMPLETED` or `idempotentReplay: true`), `202` (`PARTIAL_FAILURE` with checkpoint details for retry), `409` (`WORKSPACE_DELETION_BLOCKED` when dependent projects exist).

---

## 6. Layout Persistence & Concurrency Strategy

- **Geometry Reuse:** Server layout normalization reuses `clampPanelSize` from `lib/workspace-logic.ts` with identical Studio bounds (`leftSidebarWidth: 200–360`, `rightEditorWidth: 280–680`, `consoleHeight: 130–380`, `zoom: 0.4–2.2`, `pan: ±10,000`).
- **Two-Level Optimistic Concurrency:**
  - General workspace metadata/settings mutations increment `workspace.version` inside a Firestore transaction and validate `expectedVersion`.
  - Layout mutations increment both `layout.layoutVersion` and `workspace.version` inside a Firestore transaction and validate `expectedLayoutVersion`, preventing silent lost updates when multiple tabs edit the same workspace concurrently.
- **Payload Safety:** Every layout write enforces `.strict()` Zod validation, a 16 KiB byte ceiling, and recursive rejection of `<script>`, `javascript:`, `data:text/html`, inline `on*=` event handlers, `eval(`, and `new Function(`.

---

## 7. Deletion Lifecycle & Dependency Protection

Workspace deletion runs through `server/workspaces/deletion.service.ts` with persistent checkpoints in `workspaceDeletionJobs/{jobId}`:
1. **`preflight_dependency_check`:** Queries `projects` where `workspaceId == <id>`. If any project references the workspace—especially any project owned by another user (`belongsToAnotherUser: true`)—deletion halts in `BLOCKED` (`409 WORKSPACE_DELETION_BLOCKED`) and lists exact `blockedDependencies`. Projects are **never** blindly deleted.
2. **`mark_pending_deletion`:** Marks `workspaceStatus = 'PENDING_DELETION'` inside a Firestore transaction so concurrent edits stop immediately.
3. **`delete_workspace_document`:** Removes `workspaces/{workspaceId}`.
4. **`verify_workspace_removed`:** Confirms the workspace document is gone.

If a transient failure occurs on any step, the job transitions to `PARTIAL_FAILURE` with `completedSteps` and `failedSteps` persisted, returning HTTP `202`. Retrying with `retryJobId` resumes safely from the failed step. Replaying a `COMPLETED` deletion returns `200` with `idempotentReplay: true`.

---

## 8. Firestore Collections, Indexes & Security Rules

Updated locally in `lib/firebase/collections.ts`, `firebase-blueprint.json`, `firestore.rules`, and `firestore.indexes.json` (**NOT deployed to production**):
- `workspaces/{workspaceId}` — Owner/admin `get`/`list`, owner-validated `create`/`update` with strict field allowlists (`affectedKeys().hasOnly(...)`) and immutable `ownerUid`/`workspaceId`/`createdAt`, and `allow delete: if false;` (forcing deletion through the server dependency-checked API).
- `workspaceDeletionJobs/{jobId}` — Owner/admin read-only; `allow create, update, delete: if false;` (server-only).
- Composite indexes added to `firestore.indexes.json`:
  - `workspaces`: `(ownerUid ASC, updatedAt DESC, __name__ DESC)` and `(ownerUid ASC, workspaceStatus ASC, updatedAt DESC, __name__ DESC)`
  - `workspaceDeletionJobs`: `(workspaceId ASC, createdAt DESC)`
  - `projects`: `(workspaceId ASC, ownerId ASC)`

---

## 9. Migration & Deployment Instructions

1. **Backward-Compatible Settings & Layout Migration:** Any workspace document missing newer settings/layout properties is automatically hydrated with canonical defaults (`schemaVersion: 1`) on read and normalized on first transactional write.
2. **Production Deployment (ON HOLD Pending Explicit Approval):**
   - `firestore.rules` and `firestore.indexes.json` were prepared and lint-checked locally and have **not** been deployed to production.
   - After explicit operator approval, deploy updated `firestore.rules` and composite indexes to database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`.

---

## 10. Testing Instructions

Run Phase 03 tests together with Phase 02, Phase 01, and core regression suites:

```bash
npx --yes tsx --test \
  features/workspaces/workspace-management.test.ts \
  features/users/user-management.test.ts \
  server/auth/auth-system.test.ts \
  lib/stability-audit.test.ts \
  lib/firebase/firebase-architecture.test.ts \
  lib/validation.test.ts \
  lib/workspace-logic.test.ts \
  features/hardware/hardware-engine.test.ts
```

Run static verification:
```bash
npx tsc --noEmit
npm run lint
npm run build
```

---

## 11. Known Limitations

- **Starter Tier / Service Account Credentials:** Live server-side Firestore persistence (`FirestoreWorkspacesDataStore`) requires configured `FIREBASE_ADMIN_*` credentials in production; when absent, `/api/workspaces/*` endpoints fail closed with `503 ADMIN_SERVICE_ACCOUNT_REQUIRED`.
- **Automated Test Doubles vs. Live Firestore:** `features/workspaces/workspace-management.test.ts` verifies the full lifecycle, ownership, settings, layout concurrency, permission matrix, and deletion recovery stack using an in-memory transactional `WorkspacesDataStore` test double, paired with real runtime checks against production Next.js route exports, Zod schemas, `firestore.rules`, `firebase-blueprint.json`, and `firestore.indexes.json`.
- **Workspace Sharing Out of Scope:** Multi-user workspace collaboration/invitations are not implemented in Phase 03.
- **Production Rules & Indexes On Hold:** Local `firestore.rules` and `firestore.indexes.json` await explicit approval before production deployment.
