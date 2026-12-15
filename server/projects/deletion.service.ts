import { randomUUID } from 'node:crypto';
import type { VfsContext } from '@/server/filesystem/types';
import { cleanupProjectFilesystem } from '@/server/filesystem/deletion.service';
import type {
  ProjectActor,
  ProjectDeletionJob,
  ProjectDeletionStepName,
  ProjectRevisionDeletionPolicy,
  ProjectsDataStore,
} from './types';
import { authorizeProjectAction, ensureActiveProjectActor } from './permissions.service';
import { recordActivitySafe } from './project.service';

export type ProjectDeletionOutcome =
  | {
      ok: true;
      job: ProjectDeletionJob;
      idempotentReplay: boolean;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      job?: ProjectDeletionJob;
    };

/**
 * Module H — Safe, Dependency-Checked, Checkpointed, Idempotent Project Deletion Orchestrator.
 *
 * Safety invariants:
 * 1. Strictly OWNER-only (`authorizeProjectAction(..., 'DELETE')`).
 * 2. Scans dependent shared/foreign resources (`submissions`, `communityProjects`) BEFORE
 *    any destructive write; pauses in `BLOCKED` (`409 PROJECT_DELETION_BLOCKED`) whenever
 *    shared/foreign references exist, never deleting unrelated user resources.
 * 3. Persists step checkpoints in `projectDeletionJobs` so mid-flight failures record
 *    `PARTIAL_FAILURE` (`202`) and retries via `retryJobId` resume safely without repeating
 *    completed steps.
 * 4. Applies explicit revision cleanup/retention policy (`DELETE_REVISIONS` or
 *    `RETAIN_AUDIT_SUMMARY`) scoped strictly to `projectId` and `ownerUid`.
 * 5. Does NOT implement Phase 05 file-system engine deletion.
 * 6. Replaying `DELETE` on an already-completed job returns `200` with `idempotentReplay: true`.
 */
export async function orchestrateProjectDeletion(
  store: ProjectsDataStore,
  actor: ProjectActor,
  input: {
    projectId: string;
    reason?: string;
    retryJobId?: string;
    revisionPolicy?: ProjectRevisionDeletionPolicy;
    nowMs?: number;
    vfsContext?: VfsContext | null;
  }
): Promise<ProjectDeletionOutcome> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return activeCheck;
  }

  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  const revisionPolicy: ProjectRevisionDeletionPolicy =
    input.revisionPolicy ?? 'DELETE_REVISIONS';

  let existingJob: ProjectDeletionJob | null = null;
  if (input.retryJobId) {
    existingJob = await store.getProjectDeletionJob(input.retryJobId);
    if (!existingJob) {
      return {
        ok: false,
        status: 404,
        code: 'DELETION_JOB_NOT_FOUND',
        error: 'Specified project deletion job was not found.',
      };
    }
    if (existingJob.projectId !== input.projectId) {
      return {
        ok: false,
        status: 403,
        code: 'DELETION_JOB_MISMATCH',
        error: 'Forbidden: retry job does not match the requested project.',
      };
    }
    if (existingJob.ownerUid !== actor.uid) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_ACCESS_DENIED',
        error: 'Forbidden: only the project owner can retry this deletion job.',
      };
    }
  } else {
    existingJob = await store.getLatestDeletionJobForProject(input.projectId);
  }

  if (existingJob && existingJob.status === 'COMPLETED') {
    if (existingJob.ownerUid !== actor.uid) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_ACCESS_DENIED',
        error: 'Forbidden: you do not have access to this project.',
      };
    }
    return {
      ok: true,
      job: existingJob,
      idempotentReplay: true,
    };
  }

  const project = await store.getProjectById(input.projectId);
  if (!project) {
    if (existingJob && existingJob.ownerUid === actor.uid) {
      // Project doc already deleted during a previous partial attempt; finish remaining checkpoints
    } else {
      return {
        ok: false,
        status: 404,
        code: 'PROJECT_NOT_FOUND',
        error: 'Project not found.',
      };
    }
  } else {
    const authz = authorizeProjectAction(actor, project, 'DELETE');
    if (!authz.allowed) {
      return {
        ok: false,
        status: 403,
        code: authz.code ?? 'PROJECT_ACCESS_DENIED',
        error: authz.error ?? 'Forbidden: only the project owner can delete this project.',
      };
    }
  }

  const ownerUid = project?.ownerUid ?? existingJob!.ownerUid;
  const effectivePolicy = existingJob?.revisionPolicy ?? revisionPolicy;

  const job: ProjectDeletionJob = existingJob
    ? {
        ...existingJob,
        status: 'IN_PROGRESS',
        attempts: existingJob.attempts + 1,
        blockedDependencies: [],
        updatedAt: nowIso,
      }
    : {
        jobId: `pdel_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        projectId: input.projectId,
        ownerUid,
        requestedByUid: actor.uid,
        status: 'IN_PROGRESS',
        revisionPolicy: effectivePolicy,
        reason: input.reason?.trim() || 'Owner-requested project deletion',
        attempts: 1,
        completedSteps: [],
        failedSteps: [],
        blockedDependencies: [],
        deletedRevisionsCount: 0,
        retainedRevisionsCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

  const hasCompleted = (step: ProjectDeletionStepName) => job.completedSteps.includes(step);
  const markCompleted = (step: ProjectDeletionStepName) => {
    if (!job.completedSteps.includes(step)) {
      job.completedSteps.push(step);
    }
    job.failedSteps = job.failedSteps.filter((entry) => entry.step !== step);
  };

  // STEP 1: Dependency check (shared/foreign resources are never blindly deleted)
  if (!hasCompleted('preflight_dependency_check')) {
    const dependencies = await store.findProjectDeletionDependencies(
      input.projectId,
      ownerUid
    );

    if (dependencies.length > 0) {
      job.status = 'BLOCKED';
      job.blockedDependencies = dependencies;
      job.updatedAt = new Date().toISOString();
      await store.saveProjectDeletionJob(job);
      await recordActivitySafe(store, {
        projectId: input.projectId,
        ownerUid,
        actor,
        eventType: 'PROJECT_DELETION_BLOCKED',
        metadata: {
          jobId: job.jobId,
          dependencyCount: dependencies.length,
        },
      });

      return {
        ok: false,
        status: 409,
        code: 'PROJECT_DELETION_BLOCKED',
        error:
          'Project deletion blocked: shared or external resources still reference this project and have been preserved.',
        job,
      };
    }

    markCompleted('preflight_dependency_check');
    await store.saveProjectDeletionJob(job);
  }

  const steps: Array<{ name: ProjectDeletionStepName; run: () => Promise<void> }> = [
    {
      name: 'mark_pending_deletion',
      run: async () => {
        const current = await store.getProjectById(input.projectId);
        if (current && current.status !== 'PENDING_DELETION') {
          await store.markProjectPendingDeletionTransactional({
            projectId: input.projectId,
            actorUid: actor.uid,
          });
        }
      },
    },
    ...(input.vfsContext
      ? [
          {
            name: 'cleanup_project_filesystem' as ProjectDeletionStepName,
            run: async () => {
              const vfsCtx = input.vfsContext!;
              const vfsRes = await cleanupProjectFilesystem(
                vfsCtx.vfsStore,
                vfsCtx.storage,
                {
                  projectId: input.projectId,
                  ownerUid,
                  requestedByUid: actor.uid,
                  retryJobId: job.vfsDeletionJobId ?? undefined,
                }
              );
              if (!vfsRes.ok) {
                throw new Error(vfsRes.error);
              }
              job.vfsDeletionJobId = vfsRes.job.jobId;
              job.deletedVfsFilesCount = vfsRes.job.deletedFileIds.length;
              job.deletedVfsDirectoriesCount = vfsRes.job.deletedDirectoryIds.length;
              if (vfsRes.job.status !== 'COMPLETED') {
                throw new Error(
                  `VFS cleanup hit ${vfsRes.job.status}; retry job ${job.jobId} to finish cleanup.`
                );
              }
            },
          },
        ]
      : []),
    {
      name: 'apply_revision_policy',
      run: async () => {
        const outcome = await store.applyRevisionDeletionPolicy({
          projectId: input.projectId,
          ownerUid,
          policy: effectivePolicy,
        });
        job.deletedRevisionsCount += outcome.deletedCount;
        job.retainedRevisionsCount = outcome.retainedCount;
      },
    },
    {
      name: 'delete_project_document',
      run: async () => {
        await store.deleteProjectDocument(input.projectId);
      },
    },
    {
      name: 'verify_project_removed',
      run: async () => {
        const leftover = await store.getProjectById(input.projectId);
        if (leftover) {
          throw new Error('Project document still exists after deletion step.');
        }
        if (effectivePolicy === 'DELETE_REVISIONS') {
          const remainingRevisions = await store.countRevisionsForProject(input.projectId);
          if (remainingRevisions > 0) {
            throw new Error(
              `Expected 0 remaining revisions after DELETE_REVISIONS policy, found ${remainingRevisions}.`
            );
          }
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
      await store.saveProjectDeletionJob(job);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : `Step ${step.name} failed unexpectedly.`;
      job.status = 'PARTIAL_FAILURE';
      job.failedSteps = [
        ...job.failedSteps.filter((entry) => entry.step !== step.name),
        {
          step: step.name,
          message: message.slice(0, 240),
          failedAt: new Date().toISOString(),
        },
      ];
      job.updatedAt = new Date().toISOString();
      await store.saveProjectDeletionJob(job);
      await recordActivitySafe(store, {
        projectId: input.projectId,
        ownerUid,
        actor,
        eventType: 'PROJECT_DELETION_FAILED',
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
  await store.saveProjectDeletionJob(job);

  await recordActivitySafe(store, {
    projectId: input.projectId,
    ownerUid,
    actor,
    eventType: 'PROJECT_DELETED',
    metadata: {
      jobId: job.jobId,
      revisionPolicy: effectivePolicy,
      deletedRevisionsCount: job.deletedRevisionsCount,
      retainedRevisionsCount: job.retainedRevisionsCount,
    },
  });

  return {
    ok: true,
    job,
    idempotentReplay: false,
  };
}
