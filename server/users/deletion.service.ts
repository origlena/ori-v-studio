import { randomUUID } from 'node:crypto';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import { cleanupProjectFilesystem } from '@/server/filesystem/deletion.service';
import type { VfsContext } from '@/server/filesystem/types';
import type {
  AccountDeletionJob,
  DeletionBlockedResource,
  DeletionStepName,
  SystemRole,
  UsersAuthProvider,
  UsersDataStore,
} from './types';
import { recordUserActivity } from './activity.service';
import { isAdminSystemRole, resolveAuthoritativeSystemRole } from './role.service';

const DEFAULT_REAUTH_MAX_AGE_SEC = 5 * 60; // 5 minutes

export interface DeletionActor {
  uid: string;
  email: string | null;
  systemRole: SystemRole;
  authTime?: number;
}

export interface RequestAccountDeletionInput {
  actor: DeletionActor;
  targetUid?: string;
  confirmation: string;
  reason: string;
  retryJobId?: string;
  nowMs?: number;
  reauthMaxAgeSec?: number;
  vfsContext?: VfsContext | null;
}

export type AccountDeletionOutcome =
  | {
      ok: true;
      job: AccountDeletionJob;
      idempotentReplay: boolean;
    }
  | {
      ok: false;
      status: 400 | 401 | 403 | 404 | 409;
      code: string;
      error: string;
      job?: AccountDeletionJob;
    };

function resolveReauthMaxAgeSeconds(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 30) {
    return Math.floor(override);
  }
  const fromEnv = Number.parseInt(process.env.ACCOUNT_DELETION_REAUTH_MAX_AGE_SEC ?? '', 10);
  if (Number.isFinite(fromEnv) && fromEnv >= 30 && fromEnv <= 3600) {
    return fromEnv;
  }
  return DEFAULT_REAUTH_MAX_AGE_SEC;
}

function isConfirmationValid(
  confirmation: string,
  initiatedBy: 'SELF' | 'ADMIN',
  targetEmail: string | null,
  targetUid: string
): boolean {
  const normalized = confirmation.trim();
  if (initiatedBy === 'SELF') {
    if (normalized === 'DELETE_MY_ACCOUNT') return true;
    if (targetEmail && normalized.toLowerCase() === `delete ${targetEmail.toLowerCase()}`) {
      return true;
    }
    return false;
  }
  return (
    normalized === `DELETE_USER:${targetUid}` ||
    (Boolean(targetEmail) && normalized.toLowerCase() === `delete ${targetEmail!.toLowerCase()}`)
  );
}

function addUniqueStrings(target: string[], additions: string[]): string[] {
  const merged = new Set(target);
  for (const item of additions) {
    merged.add(item);
  }
  return Array.from(merged);
}

/**
 * Explicit, idempotent, checkpoint-tracked account deletion orchestrator
 * integrated across Phases 01-05 (Users, Workspaces, Projects, Revisions, and VFS/Storage).
 *
 * Deletion Safety Invariants:
 * 1. User-initiated deletions require recent Firebase Auth reauthentication (`auth_time`).
 * 2. Both self and admin deletions require an explicit confirmation token.
 * 3. Protects SUPER_ADMIN accounts and prevents deleting the last SUPER_ADMIN.
 * 4. Inspects shared classrooms, workspaces with foreign-owned projects, and projects
 *    referenced by foreign submissions/community listings; pauses in `BLOCKED` status
 *    instead of destroying shared resources.
 * 5. Cleans up VFS directories, files, and unreferenced Firebase Storage objects per
 *    owned project BEFORE deleting project & workspace metadata, preserving any Storage
 *    blobs still referenced by forked/copied projects owned by other users.
 * 6. Preserves immutable audit trails (`userActivity`, `userDeletionJobs`,
 *    `workspaceDeletionJobs`, `projectActivity`, `projectDeletionJobs`,
 *    `filesystemOperations`, `filesystemDeletionJobs`).
 * 7. Any mid-flight step failure records `PARTIAL_FAILURE` with completed checkpoints so
 *    retries resume cleanly and idempotently without re-running completed work.
 */
export async function orchestrateAccountDeletion(
  store: UsersDataStore,
  authProvider: UsersAuthProvider,
  input: RequestAccountDeletionInput
): Promise<AccountDeletionOutcome> {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const targetUid = input.targetUid?.trim() || input.actor.uid;
  const initiatedBy: 'SELF' | 'ADMIN' = targetUid === input.actor.uid ? 'SELF' : 'ADMIN';

  // Authorization check for admin-initiated deletion of another user
  if (initiatedBy === 'ADMIN' && !isAdminSystemRole(input.actor.systemRole)) {
    return {
      ok: false,
      status: 403,
      code: 'ADMIN_ACCESS_REQUIRED',
      error: 'Forbidden: only administrators can initiate deletion for another account.',
    };
  }

  // Recent authentication requirement for user-initiated deletion
  if (initiatedBy === 'SELF') {
    const maxAgeSec = resolveReauthMaxAgeSeconds(input.reauthMaxAgeSec);
    const nowSec = Math.floor(nowMs / 1000);
    if (typeof input.actor.authTime !== 'number' || nowSec - input.actor.authTime > maxAgeSec) {
      return {
        ok: false,
        status: 401,
        code: 'REAUTHENTICATION_REQUIRED',
        error: `Recent authentication within the last ${maxAgeSec} seconds is required before deleting your account.`,
      };
    }
  }

  // Check for existing job (idempotency & retry support)
  let existingJob: AccountDeletionJob | null = null;
  if (input.retryJobId) {
    existingJob = await store.getDeletionJob(input.retryJobId);
    if (!existingJob) {
      return {
        ok: false,
        status: 404,
        code: 'DELETION_JOB_NOT_FOUND',
        error: 'Specified deletion job was not found.',
      };
    }
    if (existingJob.targetUid !== targetUid) {
      return {
        ok: false,
        status: 403,
        code: 'DELETION_JOB_MISMATCH',
        error: 'Forbidden: retry job does not belong to the target account.',
      };
    }
  } else {
    existingJob = await store.getLatestDeletionJobForUser(targetUid);
  }

  if (existingJob && existingJob.status === 'COMPLETED') {
    return {
      ok: true,
      job: existingJob,
      idempotentReplay: true,
    };
  }

  const targetProfile = await store.getUserProfile(targetUid);
  if (!targetProfile && !existingJob) {
    return {
      ok: false,
      status: 404,
      code: 'USER_NOT_FOUND',
      error: 'Target user account was not found.',
    };
  }

  const targetEmail = targetProfile?.email ?? (initiatedBy === 'SELF' ? input.actor.email : null);
  if (!isConfirmationValid(input.confirmation, initiatedBy, targetEmail, targetUid)) {
    return {
      ok: false,
      status: 400,
      code: 'CONFIRMATION_MISMATCH',
      error:
        initiatedBy === 'SELF'
          ? 'Explicit confirmation required: pass "DELETE_MY_ACCOUNT" or "DELETE <your-email>".'
          : `Explicit confirmation required: pass "DELETE_USER:${targetUid}" or "DELETE <target-email>".`,
    };
  }

  const targetRole = await resolveAuthoritativeSystemRole(store, targetUid, targetProfile);

  // Protect SUPER_ADMIN and ADMIN accounts from lower-privilege admins
  if (initiatedBy === 'ADMIN') {
    if (targetRole === 'SUPER_ADMIN' && input.actor.systemRole !== 'SUPER_ADMIN') {
      return {
        ok: false,
        status: 403,
        code: 'SUPER_ADMIN_PROTECTED',
        error: 'Forbidden: only a SUPER_ADMIN can delete a SUPER_ADMIN account.',
      };
    }
    if (targetRole === 'ADMIN' && input.actor.systemRole !== 'SUPER_ADMIN') {
      return {
        ok: false,
        status: 403,
        code: 'INSUFFICIENT_ROLE_PRIVILEGE',
        error: 'Forbidden: only a SUPER_ADMIN can delete an ADMIN account.',
      };
    }
  }

  // Last SUPER_ADMIN protection (even if self-initiated!)
  if (targetRole === 'SUPER_ADMIN') {
    const remainingSuperAdmins = await store.countSuperAdmins(targetUid);
    if (remainingSuperAdmins === 0) {
      return {
        ok: false,
        status: 409,
        code: 'LAST_SUPER_ADMIN_PROTECTED',
        error: 'Conflict: cannot delete the last remaining SUPER_ADMIN account.',
      };
    }
  }

  // Create or resume job state
  const job: AccountDeletionJob = existingJob
    ? {
        ...existingJob,
        status: 'IN_PROGRESS',
        attempts: existingJob.attempts + 1,
        blockedResources: [],
        storageCleanup: existingJob.storageCleanup ?? {
          deletedStorageKeys: [],
          preservedStorageKeys: [],
          orphanedStorageKeys: [],
          vfsDeletionJobIds: {},
        },
        ownedProjectIds: existingJob.ownedProjectIds ?? [],
        updatedAt: nowIso,
      }
    : {
        jobId: `del_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        targetUid,
        requestedByUid: input.actor.uid,
        requestedByRole: input.actor.systemRole,
        initiatedBy,
        status: 'IN_PROGRESS',
        reason: input.reason || 'Account deletion requested',
        attempts: 1,
        completedSteps: [],
        failedSteps: [],
        blockedResources: [],
        preservedSharedResources: [
          {
            collection: FIRESTORE_COLLECTIONS.USER_ACTIVITY,
            resourceId: `targetUid:${targetUid}`,
            reason: 'Immutable user security audit trail preserved for compliance.',
          },
          {
            collection: FIRESTORE_COLLECTIONS.USER_DELETION_JOBS,
            resourceId: `targetUid:${targetUid}`,
            reason: 'Account deletion orchestration record preserved for idempotency & audit.',
          },
          {
            collection: FIRESTORE_COLLECTIONS.WORKSPACE_DELETION_JOBS,
            resourceId: `ownerUid:${targetUid}`,
            reason: 'Workspace deletion audit trail preserved for compliance.',
          },
          {
            collection: FIRESTORE_COLLECTIONS.PROJECT_ACTIVITY,
            resourceId: `ownerUid:${targetUid}`,
            reason: 'Immutable project audit trail preserved for compliance.',
          },
          {
            collection: FIRESTORE_COLLECTIONS.PROJECT_DELETION_JOBS,
            resourceId: `ownerUid:${targetUid}`,
            reason: 'Project deletion orchestration record preserved for audit.',
          },
          {
            collection: FIRESTORE_COLLECTIONS.FILESYSTEM_OPERATIONS,
            resourceId: `ownerUid:${targetUid}`,
            reason: 'Filesystem operation audit trail preserved for compliance.',
          },
          {
            collection: FIRESTORE_COLLECTIONS.FILESYSTEM_DELETION_JOBS,
            resourceId: `ownerUid:${targetUid}`,
            reason: 'Filesystem deletion audit trail preserved for idempotency & storage traceability.',
          },
        ],
        deletedCounts: {},
        ownedProjectIds: [],
        storageCleanup: {
          deletedStorageKeys: [],
          preservedStorageKeys: [],
          orphanedStorageKeys: [],
          vfsDeletionJobIds: {},
        },
        orphanCheck: {
          verified: false,
          remainingReferences: [],
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

  const hasCompleted = (step: DeletionStepName) => job.completedSteps.includes(step);
  const markCompleted = (step: DeletionStepName) => {
    if (!job.completedSteps.includes(step)) {
      job.completedSteps.push(step);
    }
    job.failedSteps = job.failedSteps.filter((entry) => entry.step !== step);
  };

  // STEP 1: Preflight shared-resource ownership safety check (Classrooms + Workspaces + Projects)
  const [classroomCheck, workspaceProjectDeps] = await Promise.all([
    store.inspectSharedClassroomsOwnedByUser(targetUid),
    store.inspectWorkspaceAndProjectDependencies
      ? store.inspectWorkspaceAndProjectDependencies(targetUid)
      : Promise.resolve({ blocked: [] as DeletionBlockedResource[] }),
  ]);

  const allBlocked: DeletionBlockedResource[] = [
    ...classroomCheck.blocked,
    ...workspaceProjectDeps.blocked,
  ];

  if (allBlocked.length > 0) {
    job.status = 'BLOCKED';
    job.blockedResources = allBlocked;
    job.updatedAt = new Date(nowMs).toISOString();
    await store.saveDeletionJob(job);

    await recordUserActivity(store, {
      eventType: 'ACCOUNT_DELETION_BLOCKED',
      actorUid: input.actor.uid,
      targetUid,
      actorRole: input.actor.systemRole,
      metadata: {
        jobId: job.jobId,
        blockedCount: allBlocked.length,
        firstBlockedResource: allBlocked[0]?.resourceId ?? null,
      },
    });

    return {
      ok: false,
      status: 409,
      code: 'DELETION_BLOCKED_BY_SHARED_RESOURCES',
      error:
        'Account deletion paused: target user owns shared classrooms, workspaces, or projects with active external dependencies. Resolve or transfer ownership before retrying.',
      job,
    };
  }

  // Snapshot owned project IDs before any metadata deletion so retries never lose VFS targets
  if (!job.ownedProjectIds || job.ownedProjectIds.length === 0) {
    const discoveredProjectIds = store.listOwnedProjectIds
      ? await store.listOwnedProjectIds(targetUid)
      : [];
    job.ownedProjectIds = Array.from(new Set(discoveredProjectIds));
  }

  markCompleted('preflight_checks');
  await store.saveDeletionJob(job);

  // STEP 2: Mark account as PENDING_DELETION and log request
  if (!hasCompleted('mark_pending_deletion')) {
    if (targetProfile && targetProfile.accountStatus !== 'PENDING_DELETION') {
      await store.updateAccountStatusTransactional({
        targetUid,
        newStatus: 'PENDING_DELETION',
        actorUid: input.actor.uid,
        reason: job.reason,
      });
    }
    await recordUserActivity(store, {
      eventType: 'ACCOUNT_DELETION_REQUESTED',
      actorUid: input.actor.uid,
      targetUid,
      actorRole: input.actor.systemRole,
      metadata: {
        jobId: job.jobId,
        initiatedBy,
        reason: job.reason,
      },
    });
    markCompleted('mark_pending_deletion');
    await store.saveDeletionJob(job);
  }

  const vfsContext = input.vfsContext ?? null;

  // Ordered, retry-safe execution steps (Phases 01-05 integrated cascade)
  const steps: Array<{ name: DeletionStepName; run: () => Promise<void> }> = [
    {
      name: 'revoke_sessions',
      run: async () => {
        await authProvider.setUserDisabled(targetUid, true);
        await authProvider.revokeRefreshTokens(targetUid);
      },
    },
    {
      name: 'cleanup_project_filesystems',
      run: async () => {
        const storageSummary = job.storageCleanup ?? {
          deletedStorageKeys: [],
          preservedStorageKeys: [],
          orphanedStorageKeys: [],
          vfsDeletionJobIds: {},
        };
        job.storageCleanup = storageSummary;

        if (vfsContext) {
          const projectIds = job.ownedProjectIds ?? [];
          for (const projectId of projectIds) {
            const previousVfsJobId = storageSummary.vfsDeletionJobIds[projectId];
            const vfsOutcome = await cleanupProjectFilesystem(
              vfsContext.vfsStore,
              vfsContext.storage,
              {
                projectId,
                ownerUid: targetUid,
                requestedByUid: input.actor.uid,
                retryJobId: previousVfsJobId,
              }
            );

            if (!vfsOutcome.ok) {
              throw new Error(
                `VFS cleanup failed for project ${projectId}: ${vfsOutcome.error}`
              );
            }

            storageSummary.vfsDeletionJobIds[projectId] = vfsOutcome.job.jobId;
            if (!vfsOutcome.idempotentReplay) {
              job.deletedCounts.projectFiles =
                (job.deletedCounts.projectFiles ?? 0) + vfsOutcome.job.deletedFileIds.length;
              job.deletedCounts.projectDirectories =
                (job.deletedCounts.projectDirectories ?? 0) +
                vfsOutcome.job.deletedDirectoryIds.length;
            }

            storageSummary.deletedStorageKeys = addUniqueStrings(
              storageSummary.deletedStorageKeys,
              vfsOutcome.job.deletedStorageKeys
            );
            storageSummary.preservedStorageKeys = addUniqueStrings(
              storageSummary.preservedStorageKeys,
              vfsOutcome.job.preservedStorageKeys
            );

            // Exclude intentionally preserved cross-project shared keys from orphan tracking
            const preservedSet = new Set(storageSummary.preservedStorageKeys);
            const trueOrphans: string[] = [];
            for (const key of vfsOutcome.job.orphanedStorageKeys) {
              if (preservedSet.has(key)) continue;
              const globalRefs = await vfsContext.vfsStore.countFilesByStorageKey(key);
              if (globalRefs > 0) {
                storageSummary.preservedStorageKeys = addUniqueStrings(
                  storageSummary.preservedStorageKeys,
                  [key]
                );
              } else {
                trueOrphans.push(key);
              }
            }
            storageSummary.orphanedStorageKeys = addUniqueStrings(
              storageSummary.orphanedStorageKeys,
              trueOrphans
            );

            if (vfsOutcome.job.status !== 'COMPLETED') {
              const lastFail = vfsOutcome.job.failedSteps[vfsOutcome.job.failedSteps.length - 1];
              throw new Error(
                `VFS cleanup for project ${projectId} ended in ${vfsOutcome.job.status}: ${lastFail?.message ?? 'unknown VFS error'}`
              );
            }
          }
        }

        // Sweep any remaining owner-scoped VFS metadata documents in the primary UsersDataStore
        const sweptFiles = await store.deleteOwnedDocumentsByField(
          FIRESTORE_COLLECTIONS.PROJECT_FILES,
          'ownerUid',
          targetUid
        );
        const sweptDirs = await store.deleteOwnedDocumentsByField(
          FIRESTORE_COLLECTIONS.PROJECT_DIRECTORIES,
          'ownerUid',
          targetUid
        );
        job.deletedCounts.projectFiles = (job.deletedCounts.projectFiles ?? 0) + sweptFiles;
        job.deletedCounts.projectDirectories =
          (job.deletedCounts.projectDirectories ?? 0) + sweptDirs;
      },
    },
    {
      name: 'cleanup_project_revisions',
      run: async () => {
        job.deletedCounts.projectRevisions =
          (job.deletedCounts.projectRevisions ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.PROJECT_REVISIONS,
            'ownerUid',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_projects',
      run: async () => {
        const deletedEditorSessions = await store.deleteOwnedDocumentsByField(
          FIRESTORE_COLLECTIONS.EDITOR_SESSIONS,
          'ownerUid',
          targetUid
        );
        job.deletedCounts.editorSessions =
          (job.deletedCounts.editorSessions ?? 0) + deletedEditorSessions;

        const deletedByOwnerId = await store.deleteOwnedDocumentsByField(
          FIRESTORE_COLLECTIONS.PROJECTS,
          'ownerId',
          targetUid
        );
        const deletedByOwnerUid = await store.deleteOwnedDocumentsByField(
          FIRESTORE_COLLECTIONS.PROJECTS,
          'ownerUid',
          targetUid
        );
        job.deletedCounts.projects =
          (job.deletedCounts.projects ?? 0) + deletedByOwnerId + deletedByOwnerUid;
      },
    },
    {
      name: 'cleanup_project_versions',
      run: async () => {
        job.deletedCounts.projectVersions =
          (job.deletedCounts.projectVersions ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.PROJECT_VERSIONS,
            'ownerId',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_workspaces',
      run: async () => {
        job.deletedCounts.workspaces =
          (job.deletedCounts.workspaces ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.WORKSPACES,
            'ownerUid',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_builds',
      run: async () => {
        job.deletedCounts.builds =
          (job.deletedCounts.builds ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.BUILDS,
            'userId',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_community_projects',
      run: async () => {
        job.deletedCounts.communityProjects =
          (job.deletedCounts.communityProjects ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS,
            'ownerId',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_comments',
      run: async () => {
        job.deletedCounts.comments =
          (job.deletedCounts.comments ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.COMMENTS,
            'authorId',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_submissions',
      run: async () => {
        job.deletedCounts.submissions =
          (job.deletedCounts.submissions ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.SUBMISSIONS,
            'studentId',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_classroom_memberships',
      run: async () => {
        // Deletes only target UID's membership records; never touches classrooms owned by others
        job.deletedCounts.classroomMembers =
          (job.deletedCounts.classroomMembers ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS,
            'userId',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_owned_empty_classrooms',
      run: async () => {
        let deletedClassrooms = 0;
        let deletedAssignments = 0;
        for (const classroomId of classroomCheck.emptyOwnedClassroomIds) {
          deletedAssignments += await store.deleteAssignmentsForClassroom(classroomId);
          const removed = await store.deleteDocumentById(
            FIRESTORE_COLLECTIONS.CLASSROOMS,
            classroomId
          );
          if (removed) deletedClassrooms += 1;
        }
        job.deletedCounts.classrooms = (job.deletedCounts.classrooms ?? 0) + deletedClassrooms;
        job.deletedCounts.assignments = (job.deletedCounts.assignments ?? 0) + deletedAssignments;
      },
    },
    {
      name: 'cleanup_notifications',
      run: async () => {
        job.deletedCounts.notifications =
          (job.deletedCounts.notifications ?? 0) +
          (await store.deleteOwnedDocumentsByField(
            FIRESTORE_COLLECTIONS.NOTIFICATIONS,
            'userId',
            targetUid
          ));
      },
    },
    {
      name: 'cleanup_usage_records',
      run: async () => {
        const deleted = await store.deleteDocumentById(
          FIRESTORE_COLLECTIONS.USAGE_RECORDS,
          targetUid
        );
        job.deletedCounts.usageRecords =
          (job.deletedCounts.usageRecords ?? 0) + (deleted ? 1 : 0);
      },
    },
    {
      name: 'cleanup_role_assignment',
      run: async () => {
        const deleted = await store.deleteDocumentById(
          FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS,
          targetUid
        );
        job.deletedCounts.roleAssignments =
          (job.deletedCounts.roleAssignments ?? 0) + (deleted ? 1 : 0);
      },
    },
    {
      name: 'cleanup_user_profile',
      run: async () => {
        const deleted = await store.deleteDocumentById(FIRESTORE_COLLECTIONS.USERS, targetUid);
        job.deletedCounts.users = (job.deletedCounts.users ?? 0) + (deleted ? 1 : 0);
      },
    },
    {
      name: 'delete_firebase_auth_user',
      run: async () => {
        await authProvider.deleteUser(targetUid);
      },
    },
    {
      name: 'verify_no_orphans',
      run: async () => {
        const remaining = await store.findRemainingUserOwnedReferences(targetUid);

        // Verify VFS store & Storage have zero unpreserved orphans for owned projects
        if (vfsContext && job.ownedProjectIds && job.ownedProjectIds.length > 0) {
          for (const projectId of job.ownedProjectIds) {
            const [remainingFiles, remainingDirs, storageKeys] = await Promise.all([
              vfsContext.vfsStore.listFilesByProject(projectId),
              vfsContext.vfsStore.listDirectoriesByProject(projectId),
              vfsContext.storage.listProjectObjectKeys(projectId),
            ]);

            for (const f of remainingFiles) {
              remaining.push({
                collection: FIRESTORE_COLLECTIONS.PROJECT_FILES,
                resourceId: f.fileId,
              });
            }
            for (const d of remainingDirs) {
              remaining.push({
                collection: FIRESTORE_COLLECTIONS.PROJECT_DIRECTORIES,
                resourceId: d.directoryId,
              });
            }
            for (const key of storageKeys) {
              const globalRefs = await vfsContext.vfsStore.countFilesByStorageKey(key);
              if (globalRefs === 0) {
                remaining.push({
                  collection: 'storage:vfs',
                  resourceId: key,
                });
              }
            }
          }
        }

        job.orphanCheck = {
          verified: remaining.length === 0,
          remainingReferences: remaining,
        };
        if (remaining.length > 0) {
          throw new Error(
            `Orphan verification detected ${remaining.length} remaining user-owned record(s).`
          );
        }
      },
    },
  ];

  for (const step of steps) {
    if (hasCompleted(step.name)) {
      continue;
    }

    try {
      await step.run();
      markCompleted(step.name);
      job.updatedAt = new Date().toISOString();
      await store.saveDeletionJob(job);
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : `Step ${step.name} failed unexpectedly.`;
      job.status = 'PARTIAL_FAILURE';
      job.failedSteps = [
        ...job.failedSteps.filter((entry) => entry.step !== step.name),
        {
          step: step.name,
          message: errorMessage.slice(0, 240),
          failedAt: new Date().toISOString(),
        },
      ];
      job.updatedAt = new Date().toISOString();
      await store.saveDeletionJob(job);

      await recordUserActivity(store, {
        eventType: 'ACCOUNT_DELETION_FAILED',
        actorUid: input.actor.uid,
        targetUid,
        actorRole: input.actor.systemRole,
        metadata: {
          jobId: job.jobId,
          failedStep: step.name,
          attempts: job.attempts,
        },
      });

      return {
        ok: true,
        job,
        idempotentReplay: false,
      };
    }
  }

  job.status = 'COMPLETED';
  job.completedAt = new Date().toISOString();
  job.updatedAt = job.completedAt;
  await store.saveDeletionJob(job);

  await recordUserActivity(store, {
    eventType: 'ACCOUNT_DELETION_COMPLETED',
    actorUid: input.actor.uid,
    targetUid,
    actorRole: input.actor.systemRole,
    metadata: {
      jobId: job.jobId,
      initiatedBy,
      attempts: job.attempts,
      orphanVerified: job.orphanCheck.verified,
    },
  });

  return {
    ok: true,
    job,
    idempotentReplay: false,
  };
}
