import { randomBytes } from 'node:crypto';
import type {
  ProjectDocument,
  ProjectsDataStore,
} from '@/server/projects/types';
import { extractProjectMetadataSnapshot } from '@/server/projects/validation';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
  VfsDirectoryDocument,
  VfsFileDocument,
} from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import {
  assertSafeVfsStorageKey,
  buildVirtualPathForDirectory,
  buildVirtualPathForFile,
  computeSha256Hex,
} from '@/server/filesystem/path-utils';
import {
  SNAPSHOT_SCHEMA_VERSION,
  type PersistenceActor,
  type PersistenceDataStore,
  type PersistencePaginatedResponse,
  type ProjectSnapshotDocument,
  type SnapshotDirectoryManifestEntry,
  type SnapshotFileManifestEntry,
  type SnapshotStatus,
  type SnapshotTrigger,
} from './types';
import {
  computeSnapshotIntegrityChecksum,
  createDefaultRetentionPolicy,
  createSnapshotRequestSchema,
  findImmutablePersistenceFields,
  generateSnapshotId,
  listSnapshotsQuerySchema,
  updateSnapshotProtectionSchema,
  verifySnapshotIntegrity,
} from './validation';
import {
  acquirePersistenceJobLease,
  completePersistenceJob,
  enqueuePersistenceJob,
  failOrRetryPersistenceJob,
  recordJobCheckpoint,
} from './job-queue.service';

export type CreateSnapshotOutcome =
  | {
      ok: true;
      snapshot: ProjectSnapshotDocument;
      idempotentReplay: boolean;
      jobId: string | null;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 500;
      code: string;
      error: string;
      snapshot?: ProjectSnapshotDocument;
      currentVersion?: number;
    };

export type GetSnapshotOutcome =
  | {
      ok: true;
      snapshot: ProjectSnapshotDocument;
      integrityValid: boolean;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      code: string;
      error: string;
    };

export type ListSnapshotsOutcome =
  | {
      ok: true;
      page: PersistencePaginatedResponse<ProjectSnapshotDocument>;
      limit: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
    };

function buildDirectoryManifest(
  directories: VfsDirectoryDocument[]
): SnapshotDirectoryManifestEntry[] {
  const dirsById = new Map(directories.map((d) => [d.directoryId, d]));
  return [...directories]
    .sort((a, b) => a.directoryId.localeCompare(b.directoryId))
    .map((dir) => ({
      directoryId: dir.directoryId,
      parentDirectoryId: dir.parentDirectoryId,
      name: dir.name,
      normalizedName: dir.normalizedName,
      path: buildVirtualPathForDirectory(dir.directoryId, dirsById),
      version: dir.version,
    }));
}

function buildFileManifest(
  files: VfsFileDocument[],
  directories: VfsDirectoryDocument[]
): SnapshotFileManifestEntry[] {
  const dirsById = new Map(directories.map((d) => [d.directoryId, d]));
  return [...files]
    .sort((a, b) => a.fileId.localeCompare(b.fileId))
    .map((file) => ({
      fileId: file.fileId,
      directoryId: file.directoryId,
      name: file.name,
      normalizedName: file.normalizedName,
      path: buildVirtualPathForFile(file.name, file.directoryId, dirsById),
      extension: file.extension,
      category: file.category,
      mimeType: file.mimeType,
      isBinary: file.isBinary,
      size: file.size,
      storageKey: file.storageKey,
      contentHash: file.contentHash,
      contentEncoding: file.contentEncoding,
      contentRevisionId: file.contentRevisionId,
      version: file.version,
    }));
}

function buildProjectConfigSnapshot(project: ProjectDocument) {
  return {
    board: project.board,
    framework: project.framework,
    language: project.language,
    projectType: project.projectType,
    visibility: project.visibility,
    workspaceId: project.workspaceId ?? null,
    mainFile: project.mainFile ?? null,
    libraries: Array.isArray(project.libraries) ? [...project.libraries] : [],
    circuitNodes: Array.isArray(project.circuitNodes) ? [...project.circuitNodes] : [],
    wires: Array.isArray(project.wires) ? [...project.wires] : [],
  };
}

function computeFileStateFingerprint(
  files: VfsFileDocument[],
  directories: VfsDirectoryDocument[]
): string {
  const fileSig = [...files]
    .sort((a, b) => a.fileId.localeCompare(b.fileId))
    .map((f) => `${f.fileId}:${f.version}:${f.contentRevisionId}:${f.storageKey}:${f.contentHash}`);
  const dirSig = [...directories]
    .sort((a, b) => a.directoryId.localeCompare(b.directoryId))
    .map((d) => `${d.directoryId}:${d.version}:${d.parentDirectoryId ?? 'root'}:${d.name}`);
  return computeSha256Hex(JSON.stringify({ fileSig, dirSig }));
}

export interface CreateSnapshotOptions {
  triggerOverride?: SnapshotTrigger;
  protectedOverride?: boolean;
  retentionTagOverride?: string | null;
  labelOverride?: string;
  notesOverride?: string;
  idempotencyKeyOverride?: string;
  nowMs?: number;
  workerId?: string;
  /** Optional hook used in tests to simulate concurrent mutation during staged verification */
  beforeConsistencyCheckHook?: () => Promise<void>;
}

/**
 * Module B — Immutable Project Snapshot Engine.
 *
 * Uses staged creation (`PENDING` -> `CREATING` -> `COMPLETE` | `FAILED`) with a
 * consistent boundary check:
 * 1. Captures initial project version + VFS directory & file fingerprint.
 * 2. Reuses Phase 05 immutable `contentRevisionId` / `storageKey` references
 *    (zero redundant blob copying).
 * 3. Verifies EVERY referenced file's Storage key confinement, existence, and
 *    SHA-256 content hash against Firebase Storage.
 * 4. Re-reads project version & VFS fingerprint to verify no incompatible
 *    concurrent write occurred mid-snapshot.
 * 5. Computes canonical SHA-256 `integrityChecksum` and commits `COMPLETE`.
 *
 * Partial or drifted snapshots NEVER become `COMPLETE`.
 */
export async function createProjectSnapshot(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  rawBody: unknown,
  options?: CreateSnapshotOptions
): Promise<CreateSnapshotOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const immutable = findImmutablePersistenceFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = createSnapshotRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SNAPSHOT_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid snapshot request payload.',
    };
  }

  const trigger: SnapshotTrigger = options?.triggerOverride ?? parsed.data.trigger;
  const idempotencyKey =
    options?.idempotencyKeyOverride ?? parsed.data.idempotencyKey ?? null;

  if (idempotencyKey) {
    const existing = await persistenceStore.findSnapshotByIdempotencyKey(
      projectId,
      idempotencyKey
    );
    if (existing) {
      if (existing.status === 'COMPLETE') {
        return {
          ok: true,
          snapshot: existing,
          idempotentReplay: true,
          jobId: existing.jobId,
        };
      }
      if (existing.status === 'PENDING' || existing.status === 'CREATING') {
        return {
          ok: false,
          status: 409,
          code: 'SNAPSHOT_IN_PROGRESS',
          error: 'A snapshot with this idempotencyKey is currently being created.',
          snapshot: existing,
        };
      }
    }
  }

  const initialProject = access.project;
  if (
    parsed.data.expectedVersion !== undefined &&
    parsed.data.expectedVersion !== initialProject.version
  ) {
    return {
      ok: false,
      status: 409,
      code: 'PROJECT_VERSION_CONFLICT',
      error: `Version conflict: expected project v${parsed.data.expectedVersion}, current is v${initialProject.version}.`,
      currentVersion: initialProject.version,
    };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const workerId = options?.workerId ?? `snapshot-worker-${randomBytes(4).toString('hex')}`;

  // Enqueue durable SNAPSHOT job & acquire lease
  const { job } = await enqueuePersistenceJob(persistenceStore, {
    projectId,
    ownerUid: initialProject.ownerUid,
    requestedByUid: actor.uid,
    jobType: 'SNAPSHOT',
    idempotencyKey: idempotencyKey ? `snapjob:${idempotencyKey}` : null,
    payload: {
      trigger,
      projectVersion: initialProject.version,
      label: options?.labelOverride ?? parsed.data.label ?? null,
    },
    nowMs,
  });

  const leaseRes = await acquirePersistenceJobLease(persistenceStore, {
    jobId: job.jobId,
    workerId,
    nowMs,
  });
  if (!leaseRes.ok) {
    return {
      ok: false,
      status: 409,
      code: 'SNAPSHOT_JOB_LEASE_UNAVAILABLE',
      error: leaseRes.message,
    };
  }
  const leaseToken = leaseRes.leaseToken;

  const retentionPolicy =
    (await persistenceStore.getRetentionPolicy(projectId)) ??
    createDefaultRetentionPolicy(projectId, initialProject.ownerUid, nowIso);

  const isProtected =
    options?.protectedOverride ??
    (trigger === 'PRE_RESTORE'
      ? retentionPolicy.protectPreRestoreSnapshots
      : parsed.data.protected);

  const expiresAt = isProtected
    ? null
    : new Date(nowMs + retentionPolicy.retentionDays * 24 * 60 * 60 * 1000).toISOString();

  const snapshotId = generateSnapshotId();
  const label =
    options?.labelOverride ??
    parsed.data.label ??
    `${trigger === 'PRE_RESTORE' ? 'Pre-Restore' : trigger === 'SCHEDULED' ? 'Scheduled' : 'Snapshot'} v${initialProject.version}`;
  const notes = options?.notesOverride ?? parsed.data.notes ?? '';

  // Stage 1: Create PENDING snapshot stub
  const pendingSnapshot: ProjectSnapshotDocument = {
    snapshotId,
    projectId,
    ownerUid: initialProject.ownerUid,
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    projectVersion: initialProject.version,
    trigger,
    label,
    notes,
    metadata: extractProjectMetadataSnapshot(initialProject),
    projectConfig: buildProjectConfigSnapshot(initialProject),
    directories: [],
    files: [],
    fileCount: 0,
    directoryCount: 0,
    totalBytes: 0,
    authorUid: actor.uid,
    status: 'PENDING',
    integrityChecksum: '',
    protected: isProtected,
    retentionTag: options?.retentionTagOverride ?? parsed.data.retentionTag ?? null,
    expiresAt,
    idempotencyKey,
    jobId: job.jobId,
    failureReason: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
  };

  await persistenceStore.createSnapshot(pendingSnapshot);

  // Stage 2: Transition to CREATING
  const creatingTransition = await persistenceStore.updateSnapshotTransactional({
    snapshotId,
    expectedStatuses: ['PENDING'],
    patch: {
      status: 'CREATING',
      updatedAt: new Date(nowMs).toISOString(),
    },
  });
  if (!creatingTransition.ok) {
    await failOrRetryPersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      code: 'SNAPSHOT_TRANSITION_FAILED',
      message: creatingTransition.message,
      step: 'transition_creating',
      retryable: false,
      nowMs,
    });
    return {
      ok: false,
      status: 409,
      code: 'SNAPSHOT_TRANSITION_FAILED',
      error: creatingTransition.message,
    };
  }

  try {
    // Stage 3: Read VFS state & capture boundary fingerprint
    const [initialDirs, initialFiles] = await Promise.all([
      vfsStore.listDirectoriesByProject(projectId),
      vfsStore.listFilesByProject(projectId),
    ]);
    const initialFingerprint = computeFileStateFingerprint(initialFiles, initialDirs);

    await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step: 'captured_vfs_boundary',
      detail: {
        directoryCount: initialDirs.length,
        fileCount: initialFiles.length,
        projectVersion: initialProject.version,
      },
      nowMs,
    });

    // Stage 4: Verify every file content reference, storage key confinement, existence, and SHA-256 hash
    for (const file of initialFiles) {
      assertSafeVfsStorageKey(file.storageKey, projectId);

      const stored = await storage.getObject({
        projectId,
        storageKey: file.storageKey,
      });
      if (!stored) {
        throw new SnapshotVerificationError(
          'SNAPSHOT_MISSING_STORAGE_OBJECT',
          `Referenced file content object "${file.storageKey}" for file "${file.name}" (${file.fileId}) is missing in Storage.`
        );
      }

      const actualHash = computeSha256Hex(stored.content);
      if (actualHash !== file.contentHash) {
        throw new SnapshotVerificationError(
          'SNAPSHOT_CONTENT_HASH_MISMATCH',
          `SHA-256 integrity mismatch for file "${file.name}" (${file.fileId}): expected ${file.contentHash}, got ${actualHash}.`
        );
      }
    }

    await recordJobCheckpoint(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      step: 'verified_storage_objects',
      detail: { verifiedFiles: initialFiles.length },
      nowMs,
    });

    if (options?.beforeConsistencyCheckHook) {
      await options.beforeConsistencyCheckHook();
    }

    // Stage 5: Consistency boundary check — re-read project version and VFS fingerprint
    const [recheckProject, recheckDirs, recheckFiles] = await Promise.all([
      projectsStore.getProjectById(projectId),
      vfsStore.listDirectoriesByProject(projectId),
      vfsStore.listFilesByProject(projectId),
    ]);

    if (!recheckProject || recheckProject.status === 'DELETED') {
      throw new SnapshotVerificationError(
        'PROJECT_NOT_FOUND',
        'Project was deleted while snapshot was being created.'
      );
    }

    const recheckFingerprint = computeFileStateFingerprint(recheckFiles, recheckDirs);
    if (
      recheckProject.version !== initialProject.version ||
      recheckFingerprint !== initialFingerprint
    ) {
      throw new SnapshotVerificationError(
        'SNAPSHOT_CONSISTENCY_DRIFT',
        `Concurrent project mutation detected during snapshot capture (started v${initialProject.version}, observed v${recheckProject.version}). Aborted to prevent an inconsistent snapshot.`
      );
    }

    const directoriesManifest = buildDirectoryManifest(initialDirs);
    const filesManifest = buildFileManifest(initialFiles, initialDirs);
    const totalBytes = filesManifest.reduce((sum, f) => sum + f.size, 0);

    const integrityChecksum = computeSnapshotIntegrityChecksum({
      snapshotId,
      projectId,
      ownerUid: initialProject.ownerUid,
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      projectVersion: initialProject.version,
      metadata: pendingSnapshot.metadata,
      projectConfig: pendingSnapshot.projectConfig,
      directories: directoriesManifest,
      files: filesManifest,
    });

    const completedAt = new Date(options?.nowMs ?? Date.now()).toISOString();

    // Stage 6: Final immutable commit -> COMPLETE
    const commitRes = await persistenceStore.updateSnapshotTransactional({
      snapshotId,
      expectedStatuses: ['CREATING'],
      patch: {
        status: 'COMPLETE',
        directories: directoriesManifest,
        files: filesManifest,
        directoryCount: directoriesManifest.length,
        fileCount: filesManifest.length,
        totalBytes,
        integrityChecksum,
        updatedAt: completedAt,
        completedAt,
      },
    });

    if (!commitRes.ok) {
      throw new SnapshotVerificationError(
        'SNAPSHOT_COMMIT_FAILED',
        commitRes.message
      );
    }

    await completePersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      result: {
        snapshotId,
        integrityChecksum,
        fileCount: filesManifest.length,
        directoryCount: directoriesManifest.length,
        totalBytes,
      },
      nowMs: options?.nowMs,
    });

    await projectsStore.recordProjectActivity({
      activityId: `pact_${randomBytes(8).toString('hex')}`,
      projectId,
      ownerUid: initialProject.ownerUid,
      actorUid: actor.uid,
      actorRole: actor.systemRole,
      eventType: 'PROJECT_SNAPSHOT_CREATED',
      metadata: {
        snapshotId,
        trigger,
        projectVersion: initialProject.version,
        fileCount: filesManifest.length,
        directoryCount: directoriesManifest.length,
        protected: isProtected,
      },
      createdAt: completedAt,
    });

    return {
      ok: true,
      snapshot: commitRes.snapshot,
      idempotentReplay: false,
      jobId: job.jobId,
    };
  } catch (err) {
    const code =
      err instanceof SnapshotVerificationError ? err.code : 'SNAPSHOT_CREATION_FAILED';
    const message =
      err instanceof Error ? err.message : 'Snapshot creation failed unexpectedly.';
    const failedAt = new Date(options?.nowMs ?? Date.now()).toISOString();

    const failedUpdate = await persistenceStore.updateSnapshotTransactional({
      snapshotId,
      expectedStatuses: ['PENDING', 'CREATING'],
      patch: {
        status: 'FAILED',
        failureReason: message.slice(0, 300),
        updatedAt: failedAt,
      },
    });

    await failOrRetryPersistenceJob(persistenceStore, {
      jobId: job.jobId,
      workerId,
      leaseToken,
      code,
      message,
      step: 'verify_and_commit',
      retryable: code === 'SNAPSHOT_CONSISTENCY_DRIFT',
      nowMs: options?.nowMs,
    });

    return {
      ok: false,
      status: code === 'SNAPSHOT_CONSISTENCY_DRIFT' ? 409 : 409,
      code,
      error: message,
      snapshot: failedUpdate.ok ? failedUpdate.snapshot : undefined,
    };
  }
}

class SnapshotVerificationError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function getProjectSnapshot(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string,
  snapshotId: string
): Promise<GetSnapshotOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const snapshot = await persistenceStore.getSnapshotById(snapshotId);
  if (!snapshot || snapshot.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'SNAPSHOT_NOT_FOUND',
      error: 'Snapshot not found in this project.',
    };
  }

  const integrityValid =
    snapshot.status === 'COMPLETE' ? verifySnapshotIntegrity(snapshot) : false;

  return {
    ok: true,
    snapshot,
    integrityValid,
  };
}

export async function listProjectSnapshots(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string,
  rawQuery: Record<string, unknown>
): Promise<ListSnapshotsOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = listSnapshotsQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_QUERY',
      error: parsed.error.issues[0]?.message ?? 'Invalid snapshot list query.',
    };
  }

  const page = await persistenceStore.listSnapshotsByProject({
    projectId,
    limit: parsed.data.limit,
    cursor: parsed.data.cursor,
    status: parsed.data.status,
    includeFailed: parsed.data.includeFailed,
  });

  return {
    ok: true,
    page,
    limit: parsed.data.limit,
  };
}

export async function updateSnapshotProtection(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string,
  snapshotId: string,
  rawBody: unknown
): Promise<
  | { ok: true; snapshot: ProjectSnapshotDocument }
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string }
> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const parsed = updateSnapshotProtectionSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PROTECTION_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid snapshot protection payload.',
    };
  }

  const existing = await persistenceStore.getSnapshotById(snapshotId);
  if (!existing || existing.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'SNAPSHOT_NOT_FOUND',
      error: 'Snapshot not found in this project.',
    };
  }

  if (existing.status !== 'COMPLETE') {
    return {
      ok: false,
      status: 409,
      code: 'SNAPSHOT_NOT_COMPLETE',
      error: `Only COMPLETE snapshots can update protection metadata (current status: ${existing.status}).`,
    };
  }

  const nowIso = new Date().toISOString();
  const policy =
    (await persistenceStore.getRetentionPolicy(projectId)) ??
    createDefaultRetentionPolicy(projectId, existing.ownerUid, nowIso);

  const expiresAt = parsed.data.protected
    ? null
    : new Date(
        Date.parse(existing.createdAt) + policy.retentionDays * 24 * 60 * 60 * 1000
      ).toISOString();

  // Note: Updating `protected` / `retentionTag` / `expiresAt` NEVER mutates immutable manifest fields or `integrityChecksum`.
  const res = await persistenceStore.updateSnapshotTransactional({
    snapshotId,
    expectedStatuses: ['COMPLETE'],
    patch: {
      protected: parsed.data.protected,
      ...(parsed.data.retentionTag !== undefined
        ? { retentionTag: parsed.data.retentionTag }
        : {}),
      expiresAt,
      updatedAt: nowIso,
    },
  });

  if (!res.ok) {
    return {
      ok: false,
      status: 409,
      code: 'SNAPSHOT_UPDATE_CONFLICT',
      error: res.message,
    };
  }

  return { ok: true, snapshot: res.snapshot };
}

export function isSnapshotTerminalStatus(status: SnapshotStatus): boolean {
  return status === 'COMPLETE' || status === 'FAILED' || status === 'CORRUPTED';
}
