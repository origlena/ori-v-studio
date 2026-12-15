import type { ProjectsDataStore } from '@/server/projects/types';
import {
  type VfsActor,
  type VfsContentStorageAdapter,
  type VfsDataStore,
  type VfsDeletionJob,
  type VfsDeletionStepName,
  type VfsDeletionTargetType,
} from './types';
import { authorizeProjectVfsAccess } from './permissions.service';
import { collectSubtreeDirectoryIds } from './directory.service';
import {
  assertSafeVfsStorageKey,
  generateVfsDeletionJobId,
} from './path-utils';

export type VfsDeletionOutcome =
  | {
      ok: true;
      job: VfsDeletionJob;
      idempotentReplay: boolean;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      job?: VfsDeletionJob;
    };

/**
 * Compares storage object keys under `projects/{projectId}/vfs/` against active
 * Firestore `projectFiles` metadata and returns any unreferenced orphaned keys.
 */
export async function detectOrphanedStorageKeys(
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  projectId: string
): Promise<string[]> {
  const [activeFiles, storageKeys] = await Promise.all([
    vfsStore.listFilesByProject(projectId),
    storage.listProjectObjectKeys(projectId),
  ]);
  const referencedKeys = new Set(activeFiles.map((f) => f.storageKey));
  return storageKeys.filter((key) => !referencedKeys.has(key));
}

async function runCheckpointedVfsDeletionJob(input: {
  vfsStore: VfsDataStore;
  storage: VfsContentStorageAdapter;
  projectId: string;
  ownerUid: string;
  requestedByUid: string;
  targetType: VfsDeletionTargetType;
  targetId: string;
  recursive?: boolean;
  retryJobId?: string;
  isStorageKeyProtected?: (projectId: string, storageKey: string) => Promise<boolean>;
}): Promise<VfsDeletionOutcome> {
  const {
    vfsStore,
    storage,
    projectId,
    ownerUid,
    requestedByUid,
    targetType,
    targetId,
    recursive,
    retryJobId,
    isStorageKeyProtected,
  } = input;

  let existingJob: VfsDeletionJob | null = null;
  if (retryJobId) {
    existingJob = await vfsStore.getDeletionJobById(retryJobId);
    if (!existingJob) {
      return {
        ok: false,
        status: 404,
        code: 'DELETION_JOB_NOT_FOUND',
        error: 'Specified filesystem deletion job was not found.',
      };
    }
    if (
      existingJob.projectId !== projectId ||
      existingJob.targetType !== targetType ||
      existingJob.targetId !== targetId
    ) {
      return {
        ok: false,
        status: 403,
        code: 'DELETION_JOB_MISMATCH',
        error: 'Forbidden: retry job does not match the requested filesystem target.',
      };
    }
    if (existingJob.ownerUid !== requestedByUid) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_ACCESS_DENIED',
        error: 'Forbidden: only the project owner can retry this deletion job.',
      };
    }
  } else {
    existingJob = await vfsStore.getLatestDeletionJobForTarget(
      projectId,
      targetType,
      targetId
    );
  }

  if (existingJob && existingJob.status === 'COMPLETED') {
    return {
      ok: true,
      job: existingJob,
      idempotentReplay: true,
    };
  }

  // Pre-flight existence and non-empty checks (only when planning fresh)
  if (!existingJob) {
    if (targetType === 'FILE') {
      const file = await vfsStore.getFileById(targetId);
      if (!file || file.projectId !== projectId) {
        return {
          ok: false,
          status: 404,
          code: 'FILE_NOT_FOUND',
          error: 'File not found in this project.',
        };
      }
    } else if (targetType === 'DIRECTORY') {
      const dir = await vfsStore.getDirectoryById(targetId);
      if (!dir || dir.projectId !== projectId) {
        return {
          ok: false,
          status: 404,
          code: 'DIRECTORY_NOT_FOUND',
          error: 'Directory not found in this project.',
        };
      }
      const [childDirs, childFiles] = await Promise.all([
        vfsStore.listChildDirectories(projectId, targetId),
        vfsStore.listFilesInDirectory(projectId, targetId),
      ]);
      if ((childDirs.length > 0 || childFiles.length > 0) && !recursive) {
        return {
          ok: false,
          status: 409,
          code: 'DIRECTORY_NOT_EMPTY',
          error:
            'Directory is not empty. Pass recursive: true to safely delete all nested directories and files.',
        };
      }
    }
  }

  const nowIso = new Date().toISOString();
  const job: VfsDeletionJob = existingJob
    ? {
        ...existingJob,
        status: 'IN_PROGRESS',
        attempts: existingJob.attempts + 1,
        updatedAt: nowIso,
      }
    : {
        jobId: generateVfsDeletionJobId(),
        projectId,
        ownerUid,
        requestedByUid,
        targetType,
        targetId,
        status: 'IN_PROGRESS',
        attempts: 1,
        completedSteps: [],
        failedSteps: [],
        plannedDirectoryIds: [],
        plannedFileIds: [],
        plannedStorageKeys: [],
        deletedDirectoryIds: [],
        deletedFileIds: [],
        deletedStorageKeys: [],
        preservedStorageKeys: [],
        orphanedStorageKeys: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

  const hasCompleted = (step: VfsDeletionStepName) => job.completedSteps.includes(step);
  const markCompleted = (step: VfsDeletionStepName) => {
    if (!job.completedSteps.includes(step)) job.completedSteps.push(step);
    job.failedSteps = job.failedSteps.filter((entry) => entry.step !== step);
  };

  const steps: Array<{ name: VfsDeletionStepName; run: () => Promise<void> }> = [
    {
      name: 'plan_targets',
      run: async () => {
        if (targetType === 'FILE') {
          const file = await vfsStore.getFileById(targetId);
          if (file && file.projectId === projectId) {
            job.plannedFileIds = [file.fileId];
            job.plannedStorageKeys = [file.storageKey];
          }
        } else if (targetType === 'DIRECTORY') {
          const [allDirs, allFiles] = await Promise.all([
            vfsStore.listDirectoriesByProject(projectId),
            vfsStore.listFilesByProject(projectId),
          ]);
          const subtreeDirIds = collectSubtreeDirectoryIds(targetId, allDirs);
          const subtreeSet = new Set(subtreeDirIds);
          const filesInSubtree = allFiles.filter(
            (f) => f.directoryId !== null && subtreeSet.has(f.directoryId)
          );
          // Delete leaf directories first (reverse BFS order)
          job.plannedDirectoryIds = [...subtreeDirIds].reverse();
          job.plannedFileIds = filesInSubtree.map((f) => f.fileId);
          job.plannedStorageKeys = Array.from(
            new Set(filesInSubtree.map((f) => f.storageKey))
          );
        } else {
          // PROJECT_VFS cleanup
          const [allDirs, allFiles] = await Promise.all([
            vfsStore.listDirectoriesByProject(projectId),
            vfsStore.listFilesByProject(projectId),
          ]);
          job.plannedDirectoryIds = allDirs.map((d) => d.directoryId);
          job.plannedFileIds = allFiles.map((f) => f.fileId);
          job.plannedStorageKeys = Array.from(
            new Set(allFiles.map((f) => f.storageKey))
          );
        }
      },
    },
    {
      name: 'delete_metadata',
      run: async () => {
        for (const fileId of job.plannedFileIds) {
          if (job.deletedFileIds.includes(fileId)) continue;
          const file = await vfsStore.getFileById(fileId);
          if (file && file.projectId !== projectId) {
            throw new Error(`Refusing cross-project file metadata deletion for ${fileId}.`);
          }
          await vfsStore.deleteFileDocument(fileId);
          job.deletedFileIds.push(fileId);
        }

        for (const dirId of job.plannedDirectoryIds) {
          if (job.deletedDirectoryIds.includes(dirId)) continue;
          const dir = await vfsStore.getDirectoryById(dirId);
          if (dir && dir.projectId !== projectId) {
            throw new Error(`Refusing cross-project directory metadata deletion for ${dirId}.`);
          }
          await vfsStore.deleteDirectoryDocument(dirId);
          job.deletedDirectoryIds.push(dirId);
        }
      },
    },
    {
      name: 'cleanup_storage_objects',
      run: async () => {
        for (const storageKey of job.plannedStorageKeys) {
          if (
            job.deletedStorageKeys.includes(storageKey) ||
            job.preservedStorageKeys.includes(storageKey)
          ) {
            continue;
          }

          // Strict storage path confinement: never touch objects outside this project
          assertSafeVfsStorageKey(storageKey, projectId);

          // Shared storage object & active snapshot reference guard: NEVER delete if referenced!
          const [remainingRefs, protectedBySnapshot] = await Promise.all([
            vfsStore.countFilesByStorageKey(storageKey),
            isStorageKeyProtected
              ? isStorageKeyProtected(projectId, storageKey)
              : Promise.resolve(false),
          ]);
          if (remainingRefs > 0 || protectedBySnapshot) {
            job.preservedStorageKeys.push(storageKey);
            continue;
          }

          await storage.deleteObject({ projectId, storageKey });
          job.deletedStorageKeys.push(storageKey);
        }
      },
    },
    {
      name: 'detect_orphans',
      run: async () => {
        job.orphanedStorageKeys = await detectOrphanedStorageKeys(
          vfsStore,
          storage,
          projectId
        );
      },
    },
    {
      name: 'verify_cleanup',
      run: async () => {
        for (const fileId of job.plannedFileIds) {
          const remaining = await vfsStore.getFileById(fileId);
          if (remaining) {
            throw new Error(`File metadata ${fileId} still exists after deletion.`);
          }
        }
        for (const dirId of job.plannedDirectoryIds) {
          const remaining = await vfsStore.getDirectoryById(dirId);
          if (remaining) {
            throw new Error(`Directory metadata ${dirId} still exists after deletion.`);
          }
        }
      },
    },
  ];

  for (const step of steps) {
    if (hasCompleted(step.name)) continue;

    try {
      await step.run();
      markCompleted(step.name);
      job.updatedAt = new Date().toISOString();
      await vfsStore.saveDeletionJob(job);
    } catch (err) {
      job.status = 'PARTIAL_FAILURE';
      job.failedSteps = [
        ...job.failedSteps.filter((s) => s.step !== step.name),
        {
          step: step.name,
          message:
            (err instanceof Error ? err.message : `Step ${step.name} failed.`).slice(
              0,
              240
            ),
          failedAt: new Date().toISOString(),
        },
      ];
      job.updatedAt = new Date().toISOString();
      await vfsStore.saveDeletionJob(job);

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
  await vfsStore.saveDeletionJob(job);

  return {
    ok: true,
    job,
    idempotentReplay: false,
  };
}

/**
 * Module J — Safe, Checkpointed, Reference-Protected File & Recursive Directory Deletion.
 */
export async function orchestrateVfsDeletion(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: VfsActor,
  input: {
    projectId: string;
    targetType: 'FILE' | 'DIRECTORY';
    targetId: string;
    recursive?: boolean;
    retryJobId?: string;
    isStorageKeyProtected?: (projectId: string, storageKey: string) => Promise<boolean>;
  }
): Promise<VfsDeletionOutcome> {
  const access = await authorizeProjectVfsAccess(
    projectsStore,
    actor,
    input.projectId,
    'WRITE'
  );
  if (!access.ok) return access;

  return runCheckpointedVfsDeletionJob({
    vfsStore,
    storage,
    projectId: input.projectId,
    ownerUid: access.project.ownerUid,
    requestedByUid: actor.uid,
    targetType: input.targetType,
    targetId: input.targetId,
    recursive: input.recursive,
    retryJobId: input.retryJobId,
    isStorageKeyProtected: input.isStorageKeyProtected,
  });
}

/**
 * Module J helper called by Phase 04 `orchestrateProjectDeletion` so deleting a
 * project safely cleans up its VFS directories, file metadata, and unreferenced
 * storage objects without ever touching shared or cross-project objects.
 */
export async function cleanupProjectFilesystem(
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  input: {
    projectId: string;
    ownerUid: string;
    requestedByUid: string;
    retryJobId?: string;
    isStorageKeyProtected?: (projectId: string, storageKey: string) => Promise<boolean>;
  }
): Promise<VfsDeletionOutcome> {
  return runCheckpointedVfsDeletionJob({
    vfsStore,
    storage,
    projectId: input.projectId,
    ownerUid: input.ownerUid,
    requestedByUid: input.requestedByUid,
    targetType: 'PROJECT_VFS',
    targetId: input.projectId,
    recursive: true,
    retryJobId: input.retryJobId,
    isStorageKeyProtected: input.isStorageKeyProtected,
  });
}
