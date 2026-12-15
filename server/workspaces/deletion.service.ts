import { randomUUID } from 'node:crypto';
import type {
  WorkspaceActor,
  WorkspaceDeletionJob,
  WorkspaceDeletionStepName,
  WorkspacesDataStore,
} from './types';
import { authorizeWorkspaceAction } from './permissions.service';

export type WorkspaceDeletionOutcome =
  | {
      ok: true;
      job: WorkspaceDeletionJob;
      idempotentReplay: boolean;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      job?: WorkspaceDeletionJob;
    };

/**
 * Safe, dependency-checked, checkpointed, idempotent workspace deletion orchestrator.
 *
 * Safety invariants:
 * 1. Strictly OWNER-only (`authorizeWorkspaceAction(..., 'DELETE')`).
 * 2. Scans `projects` referencing `workspaceId` BEFORE any destructive write:
 *    - If ANY project references this workspace (especially projects owned by another user),
 *      deletion pauses in `BLOCKED` status (`409 WORKSPACE_DELETION_BLOCKED`) and lists
 *      exact `blockedDependencies`. Never blinds-deletes projects or cross-user resources!
 * 3. Persists step checkpoints (`preflight_dependency_check`, `mark_pending_deletion`,
 *    `delete_workspace_document`, `verify_workspace_removed`) in `workspaceDeletionJobs`.
 * 4. Mid-flight failures record `PARTIAL_FAILURE` with failed step details so retries via
 *    `retryJobId` or repeated `DELETE` calls resume safely without repeating completed work.
 * 5. Replaying `DELETE` on an already-completed deletion job returns `200` with
 *    `idempotentReplay: true`.
 */
export async function orchestrateWorkspaceDeletion(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  input: {
    workspaceId: string;
    reason?: string;
    retryJobId?: string;
    nowMs?: number;
  }
): Promise<WorkspaceDeletionOutcome> {
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();

  // Check for existing job (supports idempotency and retry recovery)
  let existingJob: WorkspaceDeletionJob | null = null;
  if (input.retryJobId) {
    existingJob = await store.getWorkspaceDeletionJob(input.retryJobId);
    if (!existingJob) {
      return {
        ok: false,
        status: 404,
        code: 'DELETION_JOB_NOT_FOUND',
        error: 'Specified workspace deletion job was not found.',
      };
    }
    if (existingJob.workspaceId !== input.workspaceId) {
      return {
        ok: false,
        status: 403,
        code: 'DELETION_JOB_MISMATCH',
        error: 'Forbidden: retry job does not match the requested workspace.',
      };
    }
    if (existingJob.ownerUid !== actor.uid) {
      return {
        ok: false,
        status: 403,
        code: 'WORKSPACE_ACCESS_DENIED',
        error: 'Forbidden: only the workspace owner can retry this deletion job.',
      };
    }
  } else {
    existingJob = await store.getLatestDeletionJobForWorkspace(input.workspaceId);
  }

  // Idempotent replay when previously completed by the same owner
  if (existingJob && existingJob.status === 'COMPLETED') {
    if (existingJob.ownerUid !== actor.uid) {
      return {
        ok: false,
        status: 403,
        code: 'WORKSPACE_ACCESS_DENIED',
        error: 'Forbidden: you do not have access to this workspace.',
      };
    }
    return {
      ok: true,
      job: existingJob,
      idempotentReplay: true,
    };
  }

  const workspace = await store.getWorkspaceById(input.workspaceId);
  if (!workspace) {
    if (existingJob && existingJob.ownerUid === actor.uid) {
      // Workspace document was already removed during an earlier attempt; finish verification
    } else {
      return {
        ok: false,
        status: 404,
        code: 'WORKSPACE_NOT_FOUND',
        error: 'Workspace not found.',
      };
    }
  } else {
    const authz = authorizeWorkspaceAction(actor, workspace, 'DELETE');
    if (!authz.allowed) {
      return {
        ok: false,
        status: 403,
        code: authz.code ?? 'INSUFFICIENT_WORKSPACE_PERMISSION',
        error: authz.error ?? 'Forbidden: only the workspace owner can delete this workspace.',
      };
    }
  }

  const ownerUid = workspace?.ownerUid ?? existingJob!.ownerUid;
  const job: WorkspaceDeletionJob = existingJob
    ? {
        ...existingJob,
        status: 'IN_PROGRESS',
        attempts: existingJob.attempts + 1,
        blockedDependencies: [],
        updatedAt: nowIso,
      }
    : {
        jobId: `wsdel_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        workspaceId: input.workspaceId,
        ownerUid,
        requestedByUid: actor.uid,
        status: 'IN_PROGRESS',
        reason: input.reason?.trim() || 'Owner-requested workspace deletion',
        attempts: 1,
        completedSteps: [],
        failedSteps: [],
        blockedDependencies: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

  const hasCompleted = (step: WorkspaceDeletionStepName) => job.completedSteps.includes(step);
  const markCompleted = (step: WorkspaceDeletionStepName) => {
    if (!job.completedSteps.includes(step)) {
      job.completedSteps.push(step);
    }
    job.failedSteps = job.failedSteps.filter((entry) => entry.step !== step);
  };

  // STEP 1: Dependency check (always re-evaluated until preflight passes)
  if (!hasCompleted('preflight_dependency_check')) {
    const dependencies = await store.findWorkspaceProjectDependencies(
      input.workspaceId,
      ownerUid
    );

    if (dependencies.length > 0) {
      const hasOtherUserResources = dependencies.some((dep) => dep.belongsToAnotherUser);
      job.status = 'BLOCKED';
      job.blockedDependencies = dependencies;
      job.updatedAt = new Date().toISOString();
      await store.saveWorkspaceDeletionJob(job);

      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_DELETION_BLOCKED',
        error: hasOtherUserResources
          ? 'Workspace deletion blocked: one or more dependent resources belong to other users and cannot be removed.'
          : 'Workspace deletion blocked: active projects still reference this workspace. Reassign or remove dependent projects before retrying.',
        job,
      };
    }

    markCompleted('preflight_dependency_check');
    await store.saveWorkspaceDeletionJob(job);
  }

  const steps: Array<{ name: WorkspaceDeletionStepName; run: () => Promise<void> }> = [
    {
      name: 'mark_pending_deletion',
      run: async () => {
        const current = await store.getWorkspaceById(input.workspaceId);
        if (current && current.workspaceStatus !== 'PENDING_DELETION') {
          await store.markWorkspacePendingDeletionTransactional({
            workspaceId: input.workspaceId,
            actorUid: actor.uid,
          });
        }
      },
    },
    {
      name: 'delete_workspace_document',
      run: async () => {
        await store.deleteWorkspaceDocument(input.workspaceId);
      },
    },
    {
      name: 'verify_workspace_removed',
      run: async () => {
        const leftover = await store.getWorkspaceById(input.workspaceId);
        if (leftover) {
          throw new Error('Workspace document still exists after deletion step.');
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
      await store.saveWorkspaceDeletionJob(job);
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
      await store.saveWorkspaceDeletionJob(job);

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
  await store.saveWorkspaceDeletionJob(job);

  return {
    ok: true,
    job,
    idempotentReplay: false,
  };
}
