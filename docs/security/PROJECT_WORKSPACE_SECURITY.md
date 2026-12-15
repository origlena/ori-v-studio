# ORI V STUDIO — Project, Workspace, Comments & Storage Security Model

**Status:** Enforced Locally in Remediation Sprint 01 (Pending Operator Production Rollout)

---

## 1. Server-Authoritative Write Architecture (B-04)

Direct client-side Firestore mutations on `/projects/{projectId}`, `/workspaces/{workspaceId}`, and `/users/{userId}` deletes have been **completely disabled** in `firestore.rules`:

| Collection | Client `get` | Client `list` | Client `create` | Client `update` | Client `delete` | Authoritative Write Path |
|---|---|---|---|---|---|---|
| `projects` | Public, Unlisted, Owner, Admin | Public, Owner, Admin | **DENIED (`false`)** | **DENIED (`false`)** | **DENIED (`false`)** | `POST/PATCH/DELETE /api/projects/*` |
| `workspaces` | Owner, Admin | Owner, Admin | **DENIED (`false`)** | **DENIED (`false`)** | **DENIED (`false`)** | `POST/PATCH/DELETE /api/workspaces/*` |
| `users` | Self, Admin | Admin | Self (`validUserCreate`) or Admin | Self (`validUserSelfUpdate`) or Admin | **DENIED (`false`)** | `POST /api/account/deletion` |
| `roleAssignments` | Self, Admin | Admin | **DENIED (`false`)** | **DENIED (`false`)** | **DENIED (`false`)** | `POST /api/admin/bootstrap`, `PATCH /api/admin/users/[uid]` |
| `projectRevisions`, `projectActivity`, `projectDeletionJobs`, `workspaceDeletionJobs`, `projectDirectories`, `projectFiles`, `filesystemOperations`, `filesystemDeletionJobs` | Owner, Admin | Owner, Admin | **DENIED (`false`)** | **DENIED (`false`)** | **DENIED (`false`)** | Phases 03–05 Server APIs |

### Invariants Enforced by Server-Only Writes
1. **No VFS/Revision Orphan Bypass:** Clients cannot directly call `deleteDoc` on `/projects/{id}` and strand `projectRevisions`, `projectDirectories`, `projectFiles`, or VFS Storage objects. All project deletions execute through `orchestrateProjectDeletion()`.
2. **No Lifecycle Tampering:** Clients cannot directly flip `status` or `workspaceStatus` to `ARCHIVED`, `PENDING_DELETION`, or `DELETED`, nor edit archived/pending-deletion projects.
3. **No Ownership or Workspace Spoofing:** Clients cannot reassign `ownerId`, `ownerUid`, or link a project to another user's `workspaceId`. Server routes verify workspace existence, ownership, and `ACTIVE` status transactionally.
4. **Optimistic Concurrency & Audit Parity:** All project/workspace mutations maintain monotonic `version` checks and immutable audit trails.

### Client Call-Site Migration Summary
- **`services/projects.service.ts`:** Migrated `persistNewProject`, `persistUpdatedProject`, and `removeProject` from `firestoreCreateProject`/`firestoreUpdateProject`/`firestoreDeleteProject` to authenticated `fetch()` calls against `/api/projects` and `/api/projects/[id]` carrying `Authorization: Bearer <Firebase ID Token>` and `X-Requested-With: ori-v-studio`.
- **Demo Mode:** Unchanged (`localStorage` fallback for unauthenticated/demo sessions).
- **`workspaces`:** Zero direct client SDK writes existed; all workspace mutations already routed through `/api/workspaces/*`.

---

## 2. Admin RBAC & Removal of Hardcoded Email Bypass (H-01)

- **Removed:** Hardcoded `request.auth.token.email == 'origlena0299@gmail.com'` in `firestore.rules`.
- **Enforced:** `isAdmin()` requires `isActiveAccount()` (`accountStatus == 'ACTIVE'` or legacy absent) AND server-authoritative `roleAssignments/{uid}.role in ['ADMIN', 'SUPER_ADMIN']` (or synced immutable `users/{uid}` admin fields).
- **Single-Use Bootstrap Endpoint:** `POST /api/admin/bootstrap`
  - Requires authenticated Firebase user with `emailVerified === true` + CSRF protection.
  - Succeeds **strictly once** when zero active `SUPER_ADMIN`s exist in `roleAssignments` AND caller matches server-only `SUPER_ADMIN_BOOTSTRAP_UIDS` or verified `SUPER_ADMIN_BOOTSTRAP_EMAIL`.
  - Records `SUPER_ADMIN_BOOTSTRAPPED` audit entry and protects the last remaining `SUPER_ADMIN` from demotion, suspension, or deletion.

---

## 3. Comments Authorization Model (H-02)

`match /comments/{commentId}` no longer permits blanket `allow read: if isAuthenticated()` or unverified `projectId` creation:
- **`get` / `list`:** Allowed ONLY when `isPublicCommunityProject(resource.data.projectId)` (`communityProjects/{projectId}.visibility == 'public'`), OR caller is project owner (`isProjectOwnerDoc`), comment author, or active admin.
- **`create`:** Allowed ONLY for active accounts with `validCommentFields(commentId)`, `authorId == request.auth.uid`, AND target `projectId` is a public community project, owned by the caller, or caller is admin.
- **`update`:** Restricted to comment author editing `body` only (`affectedKeys().hasOnly(['body'])`); `commentId`, `projectId`, `authorId`, `authorName`, and `createdAt` are immutable.
- **`delete`:** Allowed for comment author, project owner (moderation), or active admin.

---

## 4. Storage Rules & Single Named Database Pinning (H-03)

- `isProjectOwner(projectId)` in `storage.rules` is pinned exclusively to `/databases/ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf/documents/projects/$(projectId)` — the `(default)` database fallback has been removed.
- Legacy client-writable paths (`assets`, `exports`, `firmware`, `community/thumbnails`) require `isActiveProjectOwner(projectId)` (`status == 'ACTIVE'` or absent on legacy docs).
- VFS path `/projects/{projectId}/vfs/{fileId}/{revisionId}` requires `isProjectOwner(projectId)`, `fileId.matches('^file_[a-f0-9]{16}$')`, and `revisionId.matches('^crev_[a-f0-9]{16}$')` on `read`, and strictly denies all client writes and deletes (`allow write, delete: if false;`).

---

## 5. Reverse Proxy & Distributed Rate Limiting (H-04)

- Development default remains `AUTH_TRUST_PROXY="false"`, ignoring all spoofable forwarding headers (`X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`).
- In production behind a reverse proxy/load balancer, set `AUTH_TRUST_PROXY="true"`, `AUTH_TRUSTED_PROXY_HOPS` matching the exact trusted proxy layer count (1 for single Cloud Run/Vercel/LB hop, 2 for CDN + LB), and `AUTH_RATE_LIMIT_FAIL_CLOSED="true"`.
- `validateAuthProxyConfig()` validates bounds and flags production misconfigurations before deployment.
