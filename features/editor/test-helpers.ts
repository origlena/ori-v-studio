import { NextRequest } from 'next/server';
import { ProjectTemplateId, ProjectVisibility, TargetBoard } from '@/types';
import type { AuthGuardDependencies, AuthenticatedUser } from '@/server/auth/auth-guard';
import type { RateLimitStore } from '@/server/auth/rate-limiter';
import type {
  ProjectActivityRecord,
  ProjectDeletionJob,
  ProjectDependencyBlock,
  ProjectDocument,
  ProjectMetadataSnapshot,
  ProjectPaginatedResponse,
  ProjectRevisionDeletionPolicy,
  ProjectRevisionRecord,
  ProjectsDataStore,
  ProjectStatus,
  ProjectSummary,
  ProjectUpdatePatch,
} from '@/server/projects/types';
import type { WorkspaceDocument } from '@/server/workspaces/types';
import type {
  VfsContentEncoding,
  VfsContentStorageAdapter,
  VfsDataStore,
  VfsDeletionJob,
  VfsDeletionTargetType,
  VfsDirectoryDocument,
  VfsFileCategory,
  VfsFileDocument,
  VfsFileSummary,
  VfsOperationRecord,
} from '@/server/filesystem/types';
import { assertSafeVfsStorageKey } from '@/server/filesystem/path-utils';
import { createDirectory } from '@/server/filesystem/directory.service';
import { createFile } from '@/server/filesystem/file.service';
import type {
  ConflictStatus,
  PersistenceDataStore,
  PersistenceJobDocument,
  PersistenceJobStatus,
  PersistenceJobType,
  PersistencePaginatedResponse,
  ProjectConflictDocument,
  ProjectSnapshotDocument,
  ProjectSyncStateDocument,
  SnapshotRetentionPolicyDocument,
  SnapshotScheduleDocument,
  SnapshotStatus,
} from '@/server/persistence/types';
import { computeRetryBackoffMs } from '@/server/persistence/job-queue.service';
import { EditorBufferManager } from '@/server/editor/buffer.service';
import { buildEditorSessionId } from '@/server/editor/firestore-adapter';
import type { EditorRouteDependencies } from '@/server/editor/route-handlers';
import type {
  EditorActor,
  EditorSessionDataStore,
  EditorSessionDocument,
} from '@/server/editor/types';

export class InMemoryProjectsStore implements ProjectsDataStore {
  projects = new Map<string, ProjectDocument>();
  workspaces = new Map<string, WorkspaceDocument>();
  revisions = new Map<string, ProjectRevisionRecord>();
  activities: ProjectActivityRecord[] = [];
  deletionJobs = new Map<string, ProjectDeletionJob>();

  async createProject(project: ProjectDocument): Promise<ProjectDocument> {
    this.projects.set(project.projectId, structuredClone(project));
    return structuredClone(project);
  }

  async getProjectById(projectId: string): Promise<ProjectDocument | null> {
    const p = this.projects.get(projectId);
    return p ? structuredClone(p) : null;
  }

  async findProjectByOperationKey(ownerUid: string, operationKey: string) {
    for (const p of this.projects.values()) {
      if (p.ownerUid === ownerUid && p.operationKey === operationKey) {
        return structuredClone(p);
      }
    }
    return null;
  }

  async listProjectsByOwner(input: {
    ownerUid: string;
    limit: number;
    status?: ProjectStatus;
  }): Promise<ProjectPaginatedResponse<ProjectSummary>> {
    const items = Array.from(this.projects.values())
      .filter((p) => p.ownerUid === input.ownerUid)
      .slice(0, input.limit);
    return { items, nextCursor: null, hasMore: false, count: items.length };
  }

  async updateProjectTransactional(input: {
    projectId: string;
    patch: ProjectUpdatePatch;
    expectedVersion?: number;
  }) {
    const existing = this.projects.get(input.projectId);
    if (!existing) {
      return { ok: false, code: 'NOT_FOUND', message: 'Project not found.' } as const;
    }
    if (
      typeof input.expectedVersion === 'number' &&
      existing.version !== input.expectedVersion
    ) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `Expected v${input.expectedVersion}, actual v${existing.version}.`,
        currentVersion: existing.version,
      } as const;
    }
    const updated: ProjectDocument = {
      ...existing,
      ...input.patch,
      updatedAt: new Date().toISOString(),
      version: existing.version + 1,
    };
    this.projects.set(input.projectId, updated);
    return {
      ok: true,
      project: structuredClone(updated),
      changedFields: Object.keys(input.patch),
    } as const;
  }

  async archiveProjectTransactional(input: { projectId: string; actorUid: string }) {
    const existing = this.projects.get(input.projectId);
    if (!existing) return { ok: false, code: 'NOT_FOUND', message: 'Not found' } as const;
    const alreadyArchived = existing.status === 'ARCHIVED';
    existing.status = 'ARCHIVED';
    existing.archivedAt = new Date().toISOString();
    existing.archivedBy = input.actorUid;
    existing.version += 1;
    return { ok: true, project: structuredClone(existing), alreadyArchived } as const;
  }

  async restoreProjectTransactional(input: { projectId: string }) {
    const existing = this.projects.get(input.projectId);
    if (!existing) return { ok: false, code: 'NOT_FOUND', message: 'Not found' } as const;
    const alreadyActive = existing.status === 'ACTIVE';
    existing.status = 'ACTIVE';
    existing.archivedAt = null;
    existing.archivedBy = null;
    existing.version += 1;
    return { ok: true, project: structuredClone(existing), alreadyActive } as const;
  }

  async markProjectPendingDeletionTransactional(input: { projectId: string }) {
    const existing = this.projects.get(input.projectId);
    if (!existing) return { ok: false, code: 'NOT_FOUND', message: 'Not found' } as const;
    existing.status = 'PENDING_DELETION';
    return { ok: true, project: structuredClone(existing) } as const;
  }

  async deleteProjectDocument(projectId: string): Promise<boolean> {
    return this.projects.delete(projectId);
  }

  async getWorkspaceById(workspaceId: string): Promise<WorkspaceDocument | null> {
    return this.workspaces.get(workspaceId) ?? null;
  }

  async createRevisionTransactional(input: {
    projectId: string;
    revisionId: string;
    authorUid: string;
    label: string;
    notes: string;
    retentionLimit: number;
    computeHash: (snapshot: ProjectMetadataSnapshot) => string;
  }) {
    const p = this.projects.get(input.projectId);
    if (!p) return { ok: false, code: 'NOT_FOUND', message: 'Not found' } as const;
    const snap: ProjectMetadataSnapshot = {
      name: p.name,
      description: p.description,
      projectType: p.projectType,
      language: p.language,
      framework: p.framework,
      board: p.board,
      visibility: p.visibility,
      workspaceId: p.workspaceId,
      tags: [...p.tags],
      mainFile: p.mainFile ?? null,
    };
    const rev: ProjectRevisionRecord = {
      revisionId: input.revisionId,
      projectId: p.projectId,
      ownerUid: p.ownerUid,
      authorUid: input.authorUid,
      revisionNumber: p.latestRevisionNumber + 1,
      projectVersionAtCapture: p.version,
      label: input.label,
      notes: input.notes,
      snapshot: snap,
      integrityHash: input.computeHash(snap),
      retentionStatus: 'ACTIVE',
      createdAt: '2026-12-14T10:30:00.000Z',
    };
    p.latestRevisionNumber = rev.revisionNumber;
    this.revisions.set(rev.revisionId, rev);
    return {
      ok: true as const,
      revision: rev,
      project: structuredClone(p),
      prunedRevisionIds: [],
    };
  }

  async getRevisionById(revisionId: string) {
    const rev = this.revisions.get(revisionId);
    return rev ? structuredClone(rev) : null;
  }

  async listRevisions(input: { projectId: string; limit: number }) {
    const items = Array.from(this.revisions.values())
      .filter((r) => r.projectId === input.projectId)
      .sort((a, b) => b.revisionNumber - a.revisionNumber)
      .slice(0, input.limit);
    return { items, nextCursor: null, hasMore: false, count: items.length };
  }

  async rollbackProjectTransactional() {
    return { ok: false, code: 'NOT_FOUND', message: 'Not implemented in helper' } as const;
  }

  async applyRevisionDeletionPolicy(_input: {
    projectId: string;
    ownerUid: string;
    policy: ProjectRevisionDeletionPolicy;
  }) {
    return { deletedCount: 0, retainedCount: 0 };
  }

  async countRevisionsForProject(projectId: string): Promise<number> {
    return Array.from(this.revisions.values()).filter((r) => r.projectId === projectId).length;
  }

  async recordProjectActivity(activity: ProjectActivityRecord): Promise<void> {
    this.activities.push(structuredClone(activity));
  }

  async listProjectActivity(input: { projectId: string; limit: number }) {
    return this.activities.filter((a) => a.projectId === input.projectId).slice(-input.limit);
  }

  async findProjectDeletionDependencies(): Promise<ProjectDependencyBlock[]> {
    return [];
  }

  async getProjectDeletionJob(jobId: string) {
    return this.deletionJobs.get(jobId) ?? null;
  }

  async getLatestDeletionJobForProject(projectId: string) {
    for (const j of this.deletionJobs.values()) {
      if (j.projectId === projectId) return structuredClone(j);
    }
    return null;
  }

  async saveProjectDeletionJob(job: ProjectDeletionJob): Promise<void> {
    this.deletionJobs.set(job.jobId, structuredClone(job));
  }
}

export class InMemoryVfsStore implements VfsDataStore {
  directories = new Map<string, VfsDirectoryDocument>();
  files = new Map<string, VfsFileDocument>();
  operations = new Map<string, VfsOperationRecord>();
  deletionJobs = new Map<string, VfsDeletionJob>();

  async createDirectory(directory: VfsDirectoryDocument): Promise<VfsDirectoryDocument> {
    this.directories.set(directory.directoryId, structuredClone(directory));
    return structuredClone(directory);
  }

  async getDirectoryById(directoryId: string): Promise<VfsDirectoryDocument | null> {
    const d = this.directories.get(directoryId);
    return d ? structuredClone(d) : null;
  }

  async listDirectoriesByProject(projectId: string): Promise<VfsDirectoryDocument[]> {
    return Array.from(this.directories.values())
      .filter((d) => d.projectId === projectId)
      .map((d) => structuredClone(d));
  }

  async listChildDirectories(
    projectId: string,
    parentDirectoryId: string | null
  ): Promise<VfsDirectoryDocument[]> {
    return Array.from(this.directories.values())
      .filter((d) => d.projectId === projectId && d.parentDirectoryId === parentDirectoryId)
      .map((d) => structuredClone(d));
  }

  async findSiblingDirectory(
    projectId: string,
    parentDirectoryId: string | null,
    normalizedName: string
  ): Promise<VfsDirectoryDocument | null> {
    for (const d of this.directories.values()) {
      if (
        d.projectId === projectId &&
        d.parentDirectoryId === parentDirectoryId &&
        d.normalizedName === normalizedName
      ) {
        return structuredClone(d);
      }
    }
    return null;
  }

  async updateDirectoryTransactional(input: {
    directoryId: string;
    patch: { name?: string; normalizedName?: string; parentDirectoryId?: string | null };
    expectedVersion?: number;
  }) {
    const existing = this.directories.get(input.directoryId);
    if (!existing) {
      return { ok: false, code: 'NOT_FOUND', message: 'Directory not found.' } as const;
    }
    if (
      input.expectedVersion !== undefined &&
      existing.version !== input.expectedVersion
    ) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `Version conflict: expected v${input.expectedVersion}, current is v${existing.version}.`,
        currentVersion: existing.version,
      } as const;
    }
    const updated: VfsDirectoryDocument = {
      ...existing,
      ...(input.patch.name !== undefined ? { name: input.patch.name } : {}),
      ...(input.patch.normalizedName !== undefined
        ? { normalizedName: input.patch.normalizedName }
        : {}),
      ...(input.patch.parentDirectoryId !== undefined
        ? { parentDirectoryId: input.patch.parentDirectoryId }
        : {}),
      updatedAt: new Date().toISOString(),
      version: existing.version + 1,
    };
    this.directories.set(input.directoryId, updated);
    return { ok: true, directory: structuredClone(updated) } as const;
  }

  async deleteDirectoryDocument(directoryId: string): Promise<boolean> {
    return this.directories.delete(directoryId);
  }

  async createFile(file: VfsFileDocument): Promise<VfsFileDocument> {
    this.files.set(file.fileId, structuredClone(file));
    return structuredClone(file);
  }

  async getFileById(fileId: string): Promise<VfsFileDocument | null> {
    const f = this.files.get(fileId);
    return f ? structuredClone(f) : null;
  }

  async listFilesByProject(projectId: string): Promise<VfsFileDocument[]> {
    return Array.from(this.files.values())
      .filter((f) => f.projectId === projectId)
      .map((f) => structuredClone(f));
  }

  async listFilesInDirectory(
    projectId: string,
    directoryId: string | null
  ): Promise<VfsFileDocument[]> {
    return Array.from(this.files.values())
      .filter((f) => f.projectId === projectId && f.directoryId === directoryId)
      .map((f) => structuredClone(f));
  }

  async findSiblingFile(
    projectId: string,
    directoryId: string | null,
    normalizedName: string
  ): Promise<VfsFileDocument | null> {
    for (const f of this.files.values()) {
      if (
        f.projectId === projectId &&
        f.directoryId === directoryId &&
        f.normalizedName === normalizedName
      ) {
        return structuredClone(f);
      }
    }
    return null;
  }

  async updateFileMetadataTransactional(input: {
    fileId: string;
    patch: {
      name?: string;
      normalizedName?: string;
      directoryId?: string | null;
      extension?: string;
      category?: VfsFileCategory;
      mimeType?: string;
      isBinary?: boolean;
      contentEncoding?: VfsContentEncoding;
    };
    expectedVersion?: number;
  }) {
    const existing = this.files.get(input.fileId);
    if (!existing) {
      return { ok: false, code: 'NOT_FOUND', message: 'File not found.' } as const;
    }
    if (
      input.expectedVersion !== undefined &&
      existing.version !== input.expectedVersion
    ) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `Version conflict: expected v${input.expectedVersion}, current is v${existing.version}.`,
        currentVersion: existing.version,
      } as const;
    }
    const updated: VfsFileDocument = {
      ...existing,
      ...input.patch,
      updatedAt: new Date().toISOString(),
      version: existing.version + 1,
    };
    this.files.set(input.fileId, updated);
    return { ok: true, file: structuredClone(updated) } as const;
  }

  async updateFileContentMetadataTransactional(input: {
    fileId: string;
    size: number;
    storageKey: string;
    contentHash: string;
    contentEncoding: VfsContentEncoding;
    contentRevisionId: string;
    mimeType?: string;
    isBinary?: boolean;
    expectedVersion?: number;
  }) {
    const existing = this.files.get(input.fileId);
    if (!existing) {
      return { ok: false, code: 'NOT_FOUND', message: 'File not found.' } as const;
    }
    if (
      input.expectedVersion !== undefined &&
      existing.version !== input.expectedVersion
    ) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `Version conflict: expected v${input.expectedVersion}, current is v${existing.version}.`,
        currentVersion: existing.version,
      } as const;
    }
    const previousStorageKey = existing.storageKey;
    const updated: VfsFileDocument = {
      ...existing,
      size: input.size,
      storageKey: input.storageKey,
      contentHash: input.contentHash,
      contentEncoding: input.contentEncoding,
      contentRevisionId: input.contentRevisionId,
      updatedAt: new Date().toISOString(),
      version: existing.version + 1,
    };
    this.files.set(input.fileId, updated);
    return { ok: true, file: structuredClone(updated), previousStorageKey } as const;
  }

  async deleteFileDocument(fileId: string): Promise<boolean> {
    return this.files.delete(fileId);
  }

  async countFilesByStorageKey(storageKey: string): Promise<number> {
    let count = 0;
    for (const f of this.files.values()) {
      if (f.storageKey === storageKey) count += 1;
    }
    return count;
  }

  async getProjectTotalBytes(projectId: string): Promise<number> {
    let total = 0;
    for (const f of this.files.values()) {
      if (f.projectId === projectId) total += f.size;
    }
    return total;
  }

  async getOperationById(operationId: string): Promise<VfsOperationRecord | null> {
    const op = this.operations.get(operationId);
    return op ? structuredClone(op) : null;
  }

  async findOperationByIdempotencyKey(
    projectId: string,
    ownerUid: string,
    idempotencyKey: string
  ): Promise<VfsOperationRecord | null> {
    for (const op of this.operations.values()) {
      if (
        op.projectId === projectId &&
        op.ownerUid === ownerUid &&
        op.idempotencyKey === idempotencyKey
      ) {
        return structuredClone(op);
      }
    }
    return null;
  }

  async saveOperation(operation: VfsOperationRecord): Promise<void> {
    this.operations.set(operation.operationId, structuredClone(operation));
  }

  async getDeletionJobById(jobId: string): Promise<VfsDeletionJob | null> {
    const j = this.deletionJobs.get(jobId);
    return j ? structuredClone(j) : null;
  }

  async getLatestDeletionJobForTarget(
    projectId: string,
    targetType: VfsDeletionTargetType,
    targetId: string
  ): Promise<VfsDeletionJob | null> {
    const matches = Array.from(this.deletionJobs.values())
      .filter(
        (j) =>
          j.projectId === projectId &&
          j.targetType === targetType &&
          j.targetId === targetId
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return matches[0] ? structuredClone(matches[0]) : null;
  }

  async saveDeletionJob(job: VfsDeletionJob): Promise<void> {
    this.deletionJobs.set(job.jobId, structuredClone(job));
  }
}

export class InMemoryVfsStorage implements VfsContentStorageAdapter {
  objects = new Map<string, { content: Buffer; mimeType: string }>();

  async putObject(input: {
    projectId: string;
    storageKey: string;
    content: Buffer;
    mimeType: string;
    contentHash: string;
  }) {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    this.objects.set(input.storageKey, {
      content: Buffer.from(input.content),
      mimeType: input.mimeType,
    });
    return { bytesWritten: input.content.byteLength, storageKey: input.storageKey };
  }

  async getObject(input: { projectId: string; storageKey: string }) {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    const entry = this.objects.get(input.storageKey);
    if (!entry) return null;
    return { content: Buffer.from(entry.content), mimeType: entry.mimeType };
  }

  async deleteObject(input: { projectId: string; storageKey: string }) {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    const deleted = this.objects.delete(input.storageKey);
    return { deleted };
  }

  async objectExists(input: { projectId: string; storageKey: string }): Promise<boolean> {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    return this.objects.has(input.storageKey);
  }

  async listProjectObjectKeys(projectId: string): Promise<string[]> {
    const prefix = `projects/${projectId}/vfs/`;
    return Array.from(this.objects.keys())
      .filter((k) => k.startsWith(prefix))
      .sort();
  }

  async getSignedDownloadUrl(input: { projectId: string; storageKey: string }) {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    return this.objects.has(input.storageKey)
      ? `https://storage.local.test/${input.storageKey}?expires=300`
      : null;
  }
}

export class InMemoryPersistenceStore implements PersistenceDataStore {
  snapshots = new Map<string, ProjectSnapshotDocument>();
  syncStates = new Map<string, ProjectSyncStateDocument>();
  conflicts = new Map<string, ProjectConflictDocument>();
  jobs = new Map<string, PersistenceJobDocument>();
  retentionPolicies = new Map<string, SnapshotRetentionPolicyDocument>();
  schedules = new Map<string, SnapshotScheduleDocument>();

  async createSnapshot(snapshot: ProjectSnapshotDocument): Promise<ProjectSnapshotDocument> {
    this.snapshots.set(snapshot.snapshotId, structuredClone(snapshot));
    return structuredClone(snapshot);
  }

  async getSnapshotById(snapshotId: string): Promise<ProjectSnapshotDocument | null> {
    const s = this.snapshots.get(snapshotId);
    return s ? structuredClone(s) : null;
  }

  async findSnapshotByIdempotencyKey(projectId: string, idempotencyKey: string) {
    for (const s of this.snapshots.values()) {
      if (s.projectId === projectId && s.idempotencyKey === idempotencyKey) {
        return structuredClone(s);
      }
    }
    return null;
  }

  async listSnapshotsByProject(input: {
    projectId: string;
    limit: number;
    cursor?: string;
    status?: SnapshotStatus;
    includeFailed?: boolean;
  }): Promise<PersistencePaginatedResponse<ProjectSnapshotDocument>> {
    let all = Array.from(this.snapshots.values())
      .filter((s) => s.projectId === input.projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    if (input.status) {
      all = all.filter((s) => s.status === input.status);
    } else if (!input.includeFailed) {
      all = all.filter((s) => s.status === 'COMPLETE');
    }

    let startIdx = 0;
    if (input.cursor) {
      const idx = all.findIndex((s) => s.snapshotId === input.cursor);
      startIdx = idx >= 0 ? idx + 1 : all.length;
    }
    const items = all.slice(startIdx, startIdx + input.limit).map((s) => structuredClone(s));
    const hasMore = startIdx + items.length < all.length;
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.snapshotId : null;
    return { items, nextCursor, hasMore, count: items.length };
  }

  async listAllSnapshotsByProject(projectId: string): Promise<ProjectSnapshotDocument[]> {
    return Array.from(this.snapshots.values())
      .filter((s) => s.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((s) => structuredClone(s));
  }

  async updateSnapshotTransactional(input: {
    snapshotId: string;
    expectedStatuses?: SnapshotStatus[];
    patch: Partial<
      Pick<
        ProjectSnapshotDocument,
        | 'status'
        | 'integrityChecksum'
        | 'protected'
        | 'retentionTag'
        | 'expiresAt'
        | 'failureReason'
        | 'updatedAt'
        | 'completedAt'
        | 'directories'
        | 'files'
        | 'fileCount'
        | 'directoryCount'
        | 'totalBytes'
      >
    >;
  }) {
    const existing = this.snapshots.get(input.snapshotId);
    if (!existing) {
      return { ok: false, code: 'NOT_FOUND', message: 'Snapshot not found.' } as const;
    }
    if (input.expectedStatuses && !input.expectedStatuses.includes(existing.status)) {
      return {
        ok: false,
        code: 'INVALID_TRANSITION',
        message: `Snapshot status is ${existing.status}.`,
      } as const;
    }
    const updated: ProjectSnapshotDocument = { ...existing, ...input.patch };
    this.snapshots.set(input.snapshotId, updated);
    return { ok: true, snapshot: structuredClone(updated) } as const;
  }

  async deleteSnapshotDocument(snapshotId: string): Promise<boolean> {
    return this.snapshots.delete(snapshotId);
  }

  async countActiveSnapshotsReferencingStorageKey(
    projectId: string,
    storageKey: string,
    excludeSnapshotIds: string[] = []
  ): Promise<number> {
    const exclude = new Set(excludeSnapshotIds);
    let count = 0;
    for (const s of this.snapshots.values()) {
      if (s.projectId !== projectId || exclude.has(s.snapshotId)) continue;
      if (s.status !== 'COMPLETE' && s.status !== 'PENDING' && s.status !== 'CREATING') continue;
      if (s.files.some((f) => f.storageKey === storageKey)) count += 1;
    }
    return count;
  }

  async getSyncState(projectId: string): Promise<ProjectSyncStateDocument | null> {
    const s = this.syncStates.get(projectId);
    return s ? structuredClone(s) : null;
  }

  async saveSyncState(state: ProjectSyncStateDocument): Promise<ProjectSyncStateDocument> {
    this.syncStates.set(state.projectId, structuredClone(state));
    return structuredClone(state);
  }

  async createConflict(conflict: ProjectConflictDocument): Promise<ProjectConflictDocument> {
    this.conflicts.set(conflict.conflictId, structuredClone(conflict));
    return structuredClone(conflict);
  }

  async getConflictById(conflictId: string): Promise<ProjectConflictDocument | null> {
    const c = this.conflicts.get(conflictId);
    return c ? structuredClone(c) : null;
  }

  async listConflictsByProject(input: {
    projectId: string;
    status?: ConflictStatus;
    limit: number;
    cursor?: string;
  }): Promise<PersistencePaginatedResponse<ProjectConflictDocument>> {
    let all = Array.from(this.conflicts.values())
      .filter((c) => c.projectId === input.projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (input.status) {
      all = all.filter((c) => c.status === input.status);
    }
    let startIdx = 0;
    if (input.cursor) {
      const idx = all.findIndex((c) => c.conflictId === input.cursor);
      startIdx = idx >= 0 ? idx + 1 : all.length;
    }
    const items = all.slice(startIdx, startIdx + input.limit).map((c) => structuredClone(c));
    const hasMore = startIdx + items.length < all.length;
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.conflictId : null;
    return { items, nextCursor, hasMore, count: items.length };
  }

  async updateConflict(conflict: ProjectConflictDocument): Promise<ProjectConflictDocument> {
    this.conflicts.set(conflict.conflictId, structuredClone(conflict));
    return structuredClone(conflict);
  }

  async createJob(job: PersistenceJobDocument): Promise<PersistenceJobDocument> {
    this.jobs.set(job.jobId, structuredClone(job));
    return structuredClone(job);
  }

  async getJobById(jobId: string): Promise<PersistenceJobDocument | null> {
    const j = this.jobs.get(jobId);
    return j ? structuredClone(j) : null;
  }

  async findJobByIdempotencyKey(
    projectId: string,
    jobType: PersistenceJobType,
    idempotencyKey: string
  ): Promise<PersistenceJobDocument | null> {
    for (const j of this.jobs.values()) {
      if (
        j.projectId === projectId &&
        j.jobType === jobType &&
        j.idempotencyKey === idempotencyKey
      ) {
        return structuredClone(j);
      }
    }
    return null;
  }

  async listJobsByProject(input: {
    projectId: string;
    jobType?: PersistenceJobType;
    status?: PersistenceJobStatus;
    limit: number;
  }): Promise<PersistenceJobDocument[]> {
    return Array.from(this.jobs.values())
      .filter((j) => {
        if (j.projectId !== input.projectId) return false;
        if (input.jobType && j.jobType !== input.jobType) return false;
        if (input.status && j.status !== input.status) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, input.limit)
      .map((j) => structuredClone(j));
  }

  async acquireJobLeaseTransactional(input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    leaseDurationMs: number;
    nowIso: string;
  }) {
    const job = this.jobs.get(input.jobId);
    if (!job) return { ok: false, code: 'NOT_FOUND', message: 'Job not found.' } as const;
    const nowMs = Date.parse(input.nowIso);

    if (job.status === 'COMPLETED' || job.status === 'FAILED' || job.status === 'CANCELLED') {
      return { ok: false, code: 'NOT_RUNNABLE', message: `Terminal state ${job.status}.` } as const;
    }
    if (job.status === 'RETRY_WAIT' && job.nextRetryAt && Date.parse(job.nextRetryAt) > nowMs) {
      return { ok: false, code: 'NOT_RUNNABLE', message: 'Waiting for retry window.' } as const;
    }

    let reclaimedExpiredLease = false;
    if (job.status === 'RUNNING') {
      const expiryMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : 0;
      if (expiryMs > nowMs) {
        return {
          ok: false,
          code: 'ALREADY_LEASED',
          message: `Already leased by ${job.leaseOwner}.`,
        } as const;
      }
      reclaimedExpiredLease = true;
    }

    if (job.attemptCount >= job.maxAttempts) {
      job.status = 'FAILED';
      job.leaseOwner = null;
      job.leaseToken = null;
      job.leaseExpiresAt = null;
      job.completedAt = input.nowIso;
      job.updatedAt = input.nowIso;
      return { ok: false, code: 'NOT_RUNNABLE', message: 'Max attempts reached.' } as const;
    }

    const leased: PersistenceJobDocument = {
      ...job,
      status: 'RUNNING',
      attemptCount: job.attemptCount + 1,
      leaseOwner: input.workerId,
      leaseToken: input.leaseToken,
      leaseAcquiredAt: input.nowIso,
      leaseExpiresAt: new Date(nowMs + input.leaseDurationMs).toISOString(),
      nextRetryAt: null,
      updatedAt: input.nowIso,
    };
    this.jobs.set(job.jobId, leased);
    return { ok: true, job: structuredClone(leased), reclaimedExpiredLease } as const;
  }

  async updateJobWithLeaseCheckTransactional(input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    nowIso: string;
    mutate: (job: PersistenceJobDocument) => PersistenceJobDocument;
  }) {
    const job = this.jobs.get(input.jobId);
    if (!job) return { ok: false, code: 'NOT_FOUND', message: 'Job not found.' } as const;
    if (job.status !== 'RUNNING') {
      return { ok: false, code: 'INVALID_STATE', message: `Job is ${job.status}.` } as const;
    }
    const nowMs = Date.parse(input.nowIso);
    const expiryMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : 0;
    if (
      job.leaseOwner !== input.workerId ||
      job.leaseToken !== input.leaseToken ||
      expiryMs <= nowMs
    ) {
      return { ok: false, code: 'LEASE_LOST', message: 'Worker lease lost.' } as const;
    }
    const next = input.mutate(structuredClone(job));
    this.jobs.set(job.jobId, next);
    return { ok: true, job: structuredClone(next) } as const;
  }

  async reclaimExpiredLeasesForProject(input: {
    projectId: string;
    nowIso: string;
  }): Promise<PersistenceJobDocument[]> {
    const nowMs = Date.parse(input.nowIso);
    const reclaimed: PersistenceJobDocument[] = [];
    for (const job of this.jobs.values()) {
      if (job.projectId !== input.projectId || job.status !== 'RUNNING') continue;
      const expiryMs = job.leaseExpiresAt ? Date.parse(job.leaseExpiresAt) : 0;
      if (expiryMs > nowMs) continue;
      const canRetry = job.attemptCount < job.maxAttempts;
      const err = {
        attempt: job.attemptCount,
        code: 'WORKER_LEASE_EXPIRED',
        message: `Lease expired for worker ${job.leaseOwner}.`,
        occurredAt: input.nowIso,
      };
      const updated: PersistenceJobDocument = {
        ...job,
        status: canRetry ? 'RETRY_WAIT' : 'FAILED',
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        nextRetryAt: canRetry
          ? new Date(nowMs + computeRetryBackoffMs(job.attemptCount)).toISOString()
          : null,
        lastError: err,
        errorHistory: [...job.errorHistory, err],
        updatedAt: input.nowIso,
        completedAt: canRetry ? null : input.nowIso,
      };
      this.jobs.set(job.jobId, updated);
      reclaimed.push(structuredClone(updated));
    }
    return reclaimed;
  }

  async saveJobUnchecked(job: PersistenceJobDocument): Promise<PersistenceJobDocument> {
    this.jobs.set(job.jobId, structuredClone(job));
    return structuredClone(job);
  }

  async getRetentionPolicy(projectId: string) {
    const p = this.retentionPolicies.get(projectId);
    return p ? structuredClone(p) : null;
  }

  async saveRetentionPolicy(policy: SnapshotRetentionPolicyDocument) {
    this.retentionPolicies.set(policy.projectId, structuredClone(policy));
    return structuredClone(policy);
  }

  async getSnapshotSchedule(projectId: string) {
    const s = this.schedules.get(projectId);
    return s ? structuredClone(s) : null;
  }

  async saveSnapshotSchedule(schedule: SnapshotScheduleDocument) {
    this.schedules.set(schedule.projectId, structuredClone(schedule));
    return structuredClone(schedule);
  }

  async listDueSchedules(nowIso: string, limit: number): Promise<SnapshotScheduleDocument[]> {
    const nowMs = Date.parse(nowIso);
    return Array.from(this.schedules.values())
      .filter((s) => s.status === 'ACTIVE' && Date.parse(s.nextRunAt) <= nowMs)
      .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt))
      .slice(0, limit)
      .map((s) => structuredClone(s));
  }
}

export class InMemoryEditorSessionStore implements EditorSessionDataStore {
  sessions = new Map<string, EditorSessionDocument>();

  async getSession(
    projectId: string,
    ownerUid: string
  ): Promise<EditorSessionDocument | null> {
    const id = buildEditorSessionId(projectId, ownerUid);
    const found = this.sessions.get(id);
    return found ? structuredClone(found) : null;
  }

  async upsertSessionTransactional(input: {
    session: EditorSessionDocument;
    expectedVersion?: number;
  }) {
    const existing = this.sessions.get(input.session.sessionId);

    if (
      input.expectedVersion !== undefined &&
      existing &&
      existing.version !== input.expectedVersion
    ) {
      return {
        ok: false as const,
        code: 'VERSION_CONFLICT' as const,
        message: `Session version conflict: expected v${input.expectedVersion}, server is v${existing.version}.`,
        currentVersion: existing.version,
      };
    }

    if (
      input.expectedVersion !== undefined &&
      !existing &&
      input.expectedVersion > 0
    ) {
      return {
        ok: false as const,
        code: 'VERSION_CONFLICT' as const,
        message: `Session does not exist yet (expected v${input.expectedVersion}).`,
        currentVersion: 0,
      };
    }

    const nextVersion = existing ? existing.version + 1 : 1;
    const saved: EditorSessionDocument = {
      ...structuredClone(input.session),
      version: nextVersion,
      createdAt: existing?.createdAt ?? input.session.createdAt,
    };
    this.sessions.set(saved.sessionId, saved);
    return { ok: true as const, session: structuredClone(saved) };
  }

  async deleteSessionsByProject(projectId: string): Promise<number> {
    let deleted = 0;
    for (const [key, sess] of Array.from(this.sessions.entries())) {
      if (sess.projectId === projectId) {
        this.sessions.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  async deleteSessionsByOwner(ownerUid: string): Promise<number> {
    let deleted = 0;
    for (const [key, sess] of Array.from(this.sessions.entries())) {
      if (sess.ownerUid === ownerUid) {
        this.sessions.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }
}

export const permissiveRateLimitStore: RateLimitStore = {
  mode: 'custom-store',
  async consume() {
    return {
      allowed: true,
      remaining: 999,
      retryAfterSeconds: 0,
      resetAtMs: Date.now() + 60_000,
    };
  },
};

export function makeActor(
  uid: string,
  systemRole: EditorActor['systemRole'] = 'USER',
  accountStatus: EditorActor['accountStatus'] = 'ACTIVE'
): EditorActor {
  return {
    uid,
    email: `${uid}@oriv.test`,
    name: uid,
    systemRole,
    accountStatus,
  };
}

type VerifiedTokenResult = Awaited<
  ReturnType<NonNullable<AuthGuardDependencies['verifyIdToken']>>
>;
type VerifiedDecodedToken = Extract<VerifiedTokenResult, { ok: true }>['decoded'];

function makeDecodedToken(actor: EditorActor): VerifiedDecodedToken {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    aud: 'analytical-portfolio-xqmt3',
    auth_time: nowSec - 60,
    exp: nowSec + 3600,
    firebase: { identities: {}, sign_in_provider: 'password' },
    iat: nowSec - 60,
    iss: 'https://securetoken.google.com/analytical-portfolio-xqmt3',
    sub: actor.uid,
    uid: actor.uid,
    email: actor.email ?? undefined,
    email_verified: true,
    name: actor.name ?? undefined,
  };
}

export function makeGuardDeps(actors: Map<string, EditorActor>): AuthGuardDependencies {
  return {
    rateLimiter: undefined,
    verifyIdToken: async (token: string) => {
      const actor = actors.get(token);
      if (!actor) {
        return {
          ok: false,
          code: 'INVALID_TOKEN',
          message: 'Unknown test token.',
        };
      }
      return { ok: true, decoded: makeDecodedToken(actor), revocationChecked: true };
    },
  };
}

export function makeNextReq(input: {
  url: string;
  method?: string;
  token?: string;
  body?: unknown;
  origin?: string;
}): NextRequest {
  const headers = new Headers();
  if (input.token) {
    headers.set('authorization', `Bearer ${input.token}`);
  }
  const method = input.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('origin', input.origin ?? 'http://localhost:3000');
    headers.set('host', 'localhost:3000');
  }
  if (input.body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  return new NextRequest(input.url, {
    method,
    headers,
    ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
  });
}

export function makeProjectDoc(projectId: string, ownerUid: string): ProjectDocument {
  const now = '2026-12-14T10:00:00.000Z';
  return {
    id: projectId,
    projectId,
    workspaceId: 'ws_editor0000000001',
    ownerUid,
    ownerId: ownerUid,
    ownerName: 'Alice Engineer',
    name: 'Studio Telemetry Workspace',
    description: 'Phase 07 code editor test project',
    projectType: 'iot-telemetry',
    language: 'cpp',
    framework: 'arduino',
    board: TargetBoard.ARDUINO_UNO,
    templateId: ProjectTemplateId.BLANK,
    visibility: ProjectVisibility.PRIVATE,
    status: 'ACTIVE',
    tags: ['editor', 'phase07'],
    mainFile: 'src/index.ts',
    provenance: null,
    operationKey: null,
    version: 1,
    latestRevisionNumber: 0,
    archivedAt: null,
    archivedBy: null,
    libraries: [],
    circuitNodes: [],
    wires: [],
    files: [],
    revisionCount: 0,
    isDemoData: false,
    createdAt: now,
    updatedAt: now,
  };
}

export interface SeededEditorEnvironment {
  projectsStore: InMemoryProjectsStore;
  vfsStore: InMemoryVfsStore;
  storage: InMemoryVfsStorage;
  persistenceStore: InMemoryPersistenceStore;
  sessionStore: InMemoryEditorSessionStore;
  bufferManager: EditorBufferManager;
  alice: EditorActor;
  bob: EditorActor;
  admin: EditorActor;
  projectId: string;
  srcDirId: string;
  files: {
    mathTs: VfsFileSummary;
    indexTs: VfsFileSummary;
    configJson: VfsFileSummary;
    stylesCss: VfsFileSummary;
    sketchIno: VfsFileSummary;
    mainPy: VfsFileSummary;
    readmeMd: VfsFileSummary;
    firmwareBin: VfsFileSummary;
  };
  routeDeps: EditorRouteDependencies;
}

export async function createSeededEditorEnvironment(): Promise<SeededEditorEnvironment> {
  const projectsStore = new InMemoryProjectsStore();
  const vfsStore = new InMemoryVfsStore();
  const storage = new InMemoryVfsStorage();
  const persistenceStore = new InMemoryPersistenceStore();
  const sessionStore = new InMemoryEditorSessionStore();
  const bufferManager = new EditorBufferManager();

  const alice = makeActor('uid-alice', 'USER');
  const bob = makeActor('uid-bob', 'USER');
  const admin = makeActor('uid-admin', 'ADMIN');

  const projectId = 'proj_editor00000001';
  await projectsStore.createProject(makeProjectDoc(projectId, alice.uid));

  const dirRes = await createDirectory(projectsStore, vfsStore, alice, projectId, {
    name: 'src',
    parentDirectoryId: null,
  });
  if (!dirRes.ok) throw new Error(dirRes.error);
  const srcDirId = dirRes.directory.directoryId;

  const mustCreateFile = async (input: {
    name: string;
    directoryId: string | null;
    content: string;
    contentEncoding?: 'utf-8' | 'base64';
    mimeType?: string;
    isBinary?: boolean;
  }): Promise<VfsFileSummary> => {
    const res = await createFile(projectsStore, vfsStore, storage, alice, projectId, input);
    if (!res.ok) throw new Error(`Seed file ${input.name} failed: ${res.error}`);
    return res.file;
  };

  const mathTs = await mustCreateFile({
    name: 'math.ts',
    directoryId: srcDirId,
    content: [
      '/** Adds two numbers accurately. */',
      'export function addValues(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
      'export interface TelemetryReading {',
      '  sensorId: string;',
      '  voltage: number;',
      '}',
      '',
    ].join('\n'),
  });

  const indexTs = await mustCreateFile({
    name: 'index.ts',
    directoryId: srcDirId,
    content: [
      "import { addValues, type TelemetryReading } from './math';",
      '',
      'export function computeTotalVoltage(reading: TelemetryReading, offset: number): number {',
      '  return addValues(reading.voltage, offset);',
      '}',
      '',
      'const sample: TelemetryReading = { sensorId: "A0", voltage: 3.3 };',
      'export const total = computeTotalVoltage(sample, 0.2);',
      '',
    ].join('\n'),
  });

  const configJson = await mustCreateFile({
    name: 'package.json',
    directoryId: null,
    content: '{"name":"ori-editor-demo","version":"1.0.0","scripts":{"build":"next build"}}',
  });

  const stylesCss = await mustCreateFile({
    name: 'styles.css',
    directoryId: null,
    content: [
      '.panel-header {',
      '  display: flex;',
      '  padding: 12px;',
      '}',
      '',
    ].join('\n'),
  });

  const sketchIno = await mustCreateFile({
    name: 'sketch.ino',
    directoryId: null,
    content: [
      'void setup() {',
      '  pinMode(13, OUTPUT);',
      '}',
      '',
      'void loop() {',
      '  digitalWrite(13, HIGH);',
      '}',
      '',
    ].join('\n'),
  });

  const mainPy = await mustCreateFile({
    name: 'analyzer.py',
    directoryId: null,
    content: [
      'class SensorReader:',
      '    def read_voltage(self):',
      '        return 3.3',
      '',
      'def normalize_value(val):',
      '    return val / 5.0',
      '',
    ].join('\n'),
  });

  const readmeMd = await mustCreateFile({
    name: 'README.md',
    directoryId: null,
    content: ['# Ori V Studio Project', '', '## Telemetry', '', 'Sample documentation.', ''].join(
      '\n'
    ),
  });

  const firmwareBin = await mustCreateFile({
    name: 'firmware.bin',
    directoryId: null,
    content: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x01, 0x02]).toString('base64'),
    contentEncoding: 'base64',
    mimeType: 'application/octet-stream',
    isBinary: true,
  });

  const tokens = new Map<string, EditorActor>([
    ['tok-alice', alice],
    ['tok-bob', bob],
    ['tok-admin', admin],
  ]);

  const routeDeps: EditorRouteDependencies = {
    getProjectsStore: () => projectsStore,
    getVfsContext: () => ({ vfsStore, storage }),
    getPersistenceStore: () => persistenceStore,
    getSessionStore: () => sessionStore,
    getBufferManager: () => bufferManager,
    getDeploymentEnv: () => ({
      ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance',
      ORIV_SERVER_REPLICAS: '1',
    }),
    guardDeps: makeGuardDeps(tokens),
    resolveActor: async (u: AuthenticatedUser) => {
      if (u.uid === bob.uid) return bob;
      if (u.uid === admin.uid) return admin;
      return alice;
    },
  };

  return {
    projectsStore,
    vfsStore,
    storage,
    persistenceStore,
    sessionStore,
    bufferManager,
    alice,
    bob,
    admin,
    projectId,
    srcDirId,
    files: {
      mathTs,
      indexTs,
      configJson,
      stylesCss,
      sketchIno,
      mainPy,
      readmeMd,
      firmwareBin,
    },
    routeDeps,
  };
}
