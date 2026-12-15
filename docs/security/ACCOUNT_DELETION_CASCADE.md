# ORI V STUDIO — Account Deletion Cascade Architecture (Phases 01–05)

**Orchestrator:** `server/users/deletion.service.ts` (`orchestrateAccountDeletion`)  
**API Endpoint:** `POST /api/account/deletion` (`server/users/route-handlers.ts`)  
**Firestore Adapter:** `server/users/firestore-adapter.ts` (`FirestoreUsersDataStore`)  
**VFS Integration:** `server/filesystem/deletion.service.ts` (`cleanupProjectFilesystem`)

---

## 1. Safety & Authorization Gates (Pre-Execution)

1. **Authorization:** Self-deletion requires recent Firebase Auth reauthentication (`auth_time` within `ACCOUNT_DELETION_REAUTH_MAX_AGE_SEC`, default 300s). Admin-initiated deletion requires `ADMIN` or `SUPER_ADMIN` role (`ADMIN` cannot delete `ADMIN` or `SUPER_ADMIN`).
2. **Explicit Confirmation:** Requires `"DELETE_MY_ACCOUNT"` / `"DELETE <email>"` (self) or `"DELETE_USER:<uid>"` / `"DELETE <target-email>"` (admin).
3. **Last `SUPER_ADMIN` Protection:** Blocks deletion with `409 LAST_SUPER_ADMIN_PROTECTED` if no other active `SUPER_ADMIN` exists.
4. **Shared Dependency Preflight (`BLOCKED` / `409`):** Before mutating any user data, preflight inspects:
   - Owned `classrooms` with other enrolled `classroomMembers` (`userId != targetUid`).
   - Owned `workspaces` containing `projects` owned by another user (`ownerUid/ownerId != targetUid`).
   - Owned `projects` referenced by another student's `submissions` (`studentId != targetUid`) or another user's `communityProjects` (`ownerId != targetUid`).
   - If any external dependency is detected, the job persists in status `BLOCKED` with exact `blockedResources` and deletes **nothing**.

---

## 2. Checkpointed Execution Order

Before deleting any metadata, `preflight_checks` snapshots `job.ownedProjectIds` (union of `projects` where `ownerId == uid` and `ownerUid == uid`) so mid-flight retries never lose track of VFS targets.

| Order | Checkpoint Step | Action |
|---:|---|---|
| 1 | `preflight_checks` | Verify classrooms, workspaces, and project external dependencies; snapshot `ownedProjectIds` |
| 2 | `mark_pending_deletion` | Atomically set `users/{uid}.accountStatus = 'PENDING_DELETION'` & log `ACCOUNT_DELETION_REQUESTED` |
| 3 | `revoke_sessions` | Disable Firebase Auth account and revoke all refresh tokens |
| 4 | `cleanup_project_filesystems` | Run checkpointed `cleanupProjectFilesystem()` per owned project (deletes `projectFiles`, `projectDirectories`, and unreferenced VFS Storage objects; **preserves** any Storage object with global `countFilesByStorageKey(key) > 0`), plus sweep any residual owner-scoped VFS metadata |
| 5 | `cleanup_project_revisions` | Delete `projectRevisions` where `ownerUid == uid` |
| 6 | `cleanup_projects` | Delete `projects` where `ownerId == uid` or `ownerUid == uid` |
| 7 | `cleanup_project_versions` | Delete legacy `projectVersions` where `ownerId == uid` |
| 8 | `cleanup_workspaces` | Delete `workspaces` where `ownerUid == uid` (after projects are deleted) |
| 9 | `cleanup_builds` | Delete `builds` where `userId == uid` |
| 10 | `cleanup_community_projects` | Delete `communityProjects` where `ownerId == uid` |
| 11 | `cleanup_comments` | Delete `comments` where `authorId == uid` |
| 12 | `cleanup_submissions` | Delete `submissions` where `studentId == uid` |
| 13 | `cleanup_classroom_memberships` | Delete target's `classroomMembers` (never touches foreign classrooms) |
| 14 | `cleanup_owned_empty_classrooms` | Delete owned empty classrooms and their `assignments` |
| 15 | `cleanup_notifications` | Delete `notifications` where `userId == uid` |
| 16 | `cleanup_usage_records` | Delete `usageRecords/{uid}` |
| 17 | `cleanup_role_assignment` | Delete `roleAssignments/{uid}` |
| 18 | `cleanup_user_profile` | Delete `users/{uid}` |
| 19 | `delete_firebase_auth_user` | Delete Firebase Authentication user record |
| 20 | `verify_no_orphans` | Verify zero remaining user-owned documents across Phases 01–05 AND zero unpreserved orphaned VFS Storage blobs |

---

## 3. Shared Storage Reference Protection

When another user's forked or copied project still references a VFS Storage object key (`projects/{projectId}/vfs/{fileId}/{revisionId}`):
- `cleanupProjectFilesystem()` queries `vfsStore.countFilesByStorageKey(storageKey)` globally after deleting the target project's `projectFiles` metadata.
- If `remainingRefs > 0`, the Storage object is **preserved** (never deleted) and recorded in `job.storageCleanup.preservedStorageKeys`.
- Unreferenced Storage objects are deleted and recorded in `job.storageCleanup.deletedStorageKeys`.
- `verify_no_orphans` distinguishes intentionally preserved cross-project Storage blobs (`countFilesByStorageKey(key) > 0`) from genuinely orphaned blobs (`countFilesByStorageKey(key) === 0`).

---

## 4. Preserved Immutable Audit Trails

The following audit and job collections are intentionally **preserved** (and explicitly recorded in `job.preservedSharedResources`) for security compliance, idempotency, and post-incident traceability:
- `userActivity`
- `userDeletionJobs`
- `workspaceDeletionJobs`
- `projectActivity`
- `projectDeletionJobs`
- `filesystemOperations`
- `filesystemDeletionJobs`

---

## 5. Failure Recovery & Idempotency

- Any failure during any step (including transient Storage or Firestore errors during `cleanup_project_filesystems`) records `status: 'PARTIAL_FAILURE'`, persists `completedSteps`, `failedSteps`, `ownedProjectIds`, and `storageCleanup.vfsDeletionJobIds`, and logs `ACCOUNT_DELETION_FAILED`.
- Retrying `POST /api/account/deletion` with `{ retryJobId }` skips all already-completed checkpoints and resumes the failed step (passing the prior `vfsDeletionJobId` into `cleanupProjectFilesystem` so VFS retries also resume cleanly).
- Re-submitting after `COMPLETED` returns `{ job, idempotentReplay: true }` without mutating state.
