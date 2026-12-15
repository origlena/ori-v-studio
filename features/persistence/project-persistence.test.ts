import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { ProjectTemplateId, ProjectVisibility, TargetBoard } from '@/types';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import type { AuthGuardDependencies } from '@/server/auth/auth-guard';
import { AuthRateLimiter, type RateLimitStore } from '@/server/auth/rate-limiter';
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
  VfsOperationRecord,
} from '@/server/filesystem/types';
import {
  assertSafeVfsStorageKey,
  computeSha256Hex,
} from '@/server/filesystem/path-utils';
import { createDirectory } from '@/server/filesystem/directory.service';
import { createFile } from '@/server/filesystem/file.service';
import { readFileContent, updateFileContent } from '@/server/filesystem/content.service';
import { orchestrateVfsDeletion } from '@/server/filesystem/deletion.service';
import {
  DEFAULT_AUTOSAVE_POLICY,
  SNAPSHOT_SCHEMA_VERSION,
  type ConflictStatus,
  type PersistenceActor,
  type PersistenceDataStore,
  type PersistenceJobDocument,
  type PersistenceJobStatus,
  type PersistenceJobType,
  type PersistencePaginatedResponse,
  type ProjectConflictDocument,
  type ProjectSnapshotDocument,
  type ProjectSyncStateDocument,
  type SnapshotRetentionPolicyDocument,
  type SnapshotScheduleDocument,
  type SnapshotStatus,
} from '@/server/persistence/types';
import {
  computeSnapshotIntegrityChecksum,
  verifySnapshotIntegrity,
} from '@/server/persistence/validation';
import {
  acquirePersistenceJobLease,
  cancelPersistenceJob,
  completePersistenceJob,
  computeRetryBackoffMs,
  enqueuePersistenceJob,
  failOrRetryPersistenceJob,
  reclaimExpiredPersistenceJobs,
  recordJobCheckpoint,
  renewPersistenceJobLease,
} from '@/server/persistence/job-queue.service';
import { createProjectSnapshot } from '@/server/persistence/snapshot.service';
import { executeProjectAutosave } from '@/server/persistence/autosave.service';
import { restoreProjectFromSnapshot } from '@/server/persistence/restore.service';
import { executeProjectSync } from '@/server/persistence/sync.service';
import {
  executeRetentionCleanup,
  isStorageKeyProtectedBySnapshots,
  runDueScheduledSnapshots,
  verifySnapshotEndToEndIntegrity,
} from '@/server/persistence/retention.service';
import { runProjectFailureRecovery } from '@/server/persistence/recovery.service';
import {
  createProjectConflictResolveRouteHandlers,
  createProjectConflictsRouteHandlers,
  createProjectHistoryCompareRouteHandlers,
  createProjectHistoryRouteHandlers,
  createProjectPersistenceJobRouteHandlers,
  createProjectRetentionRouteHandlers,
  createProjectSaveRouteHandlers,
  createProjectSaveStatusRouteHandlers,
  createProjectSnapshotDetailRouteHandlers,
  createProjectSnapshotsRouteHandlers,
  createProjectSyncRouteHandlers,
  createUnifiedProjectRestoreRouteHandlers,
  type PersistenceRouteDependencies,
} from '@/server/persistence/route-handlers';

// ---------------------------------------------------------------------------
// Simulated Test Doubles (distinct from Emulator / Live Firebase runtime)
// ---------------------------------------------------------------------------

class InMemoryProjectsStore implements ProjectsDataStore {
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
    return { ok: true as const, revision: rev, project: structuredClone(p), prunedRevisionIds: [] };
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
    return { ok: false, code: 'NOT_FOUND', message: 'Not used in Phase 06 test' } as const;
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

class InMemoryVfsStore implements VfsDataStore {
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

class InMemoryVfsStorage implements VfsContentStorageAdapter {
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

class InMemoryPersistenceStore implements PersistenceDataStore {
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

const permissiveRateLimitStore: RateLimitStore = {
  mode: 'custom-store',
  async consume() {
    return {
      allowed: true,
      remaining: 499,
      retryAfterSeconds: 0,
      resetAtMs: Date.now() + 60_000,
    };
  },
};

type VerifiedTokenResult = Awaited<
  ReturnType<NonNullable<AuthGuardDependencies['verifyIdToken']>>
>;
type VerifiedDecodedToken = Extract<VerifiedTokenResult, { ok: true }>['decoded'];

function makeDecodedToken(actor: PersistenceActor): VerifiedDecodedToken {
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

function makeProject(projectId: string, ownerUid: string): ProjectDocument {
  const now = '2026-12-14T10:00:00.000Z';
  return {
    id: projectId,
    projectId,
    workspaceId: 'ws_demo000000000001',
    ownerUid,
    ownerId: ownerUid,
    ownerName: 'Ada Engineer',
    name: 'Rover Telemetry Firmware',
    description: 'Initial telemetry sketch',
    projectType: 'embedded-firmware',
    language: 'cpp',
    framework: 'arduino',
    board: TargetBoard.ARDUINO_UNO,
    templateId: ProjectTemplateId.BLANK,
    visibility: ProjectVisibility.PRIVATE,
    status: 'ACTIVE',
    tags: ['telemetry', 'uno'],
    mainFile: 'src/main.ino',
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

function makeActor(
  uid: string,
  systemRole: 'USER' | 'ADMIN' | 'SUPER_ADMIN' = 'USER'
): PersistenceActor {
  return {
    uid,
    email: `${uid}@oriv.test`,
    name: uid,
    systemRole,
    accountStatus: 'ACTIVE',
  };
}

function buildTestHarness() {
  const projectsStore = new InMemoryProjectsStore();
  const vfsStore = new InMemoryVfsStore();
  const storage = new InMemoryVfsStorage();
  const persistenceStore = new InMemoryPersistenceStore();
  const owner = makeActor('uid_owner');
  const otherUser = makeActor('uid_other');
  const admin = makeActor('uid_admin', 'ADMIN');

  const project = makeProject('proj_alpha000000001', owner.uid);
  projectsStore.projects.set(project.projectId, project);

  const authMap: Record<string, PersistenceActor> = {
    'tok-owner': owner,
    'tok-other': otherUser,
    'tok-admin': admin,
  };

  const guardDeps: AuthGuardDependencies = {
    verifyIdToken: async (token: string) => {
      const a = authMap[token];
      if (!a) return { ok: false, code: 'INVALID_TOKEN', message: 'Invalid token' };
      return {
        ok: true,
        decoded: makeDecodedToken(a),
        revocationChecked: true,
      };
    },
    verifySessionCookie: async () => ({
      ok: false,
      code: 'INVALID_TOKEN',
      message: 'No cookie',
    }),
    rateLimiter: new AuthRateLimiter({ store: permissiveRateLimitStore }),
  };

  const routeDeps: PersistenceRouteDependencies = {
    getProjectsStore: () => projectsStore,
    getVfsContext: () => ({ vfsStore, storage }),
    getPersistenceStore: () => persistenceStore,
    resolveActor: async (u) => {
      if (u.uid === admin.uid) return admin;
      if (u.uid === otherUser.uid) return otherUser;
      return owner;
    },
    guardDeps,
  };

  const makeReq = (
    url: string,
    method: 'GET' | 'POST' | 'PATCH',
    token: string,
    body?: unknown
  ) =>
    new NextRequest(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'x-requested-with': 'ori-v-studio',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  return {
    projectsStore,
    vfsStore,
    storage,
    persistenceStore,
    owner,
    otherUser,
    admin,
    project,
    routeDeps,
    makeReq,
  };
}

// ---------------------------------------------------------------------------
// 1. MODULE A — AUTOSAVE ENGINE & SAVE STATUS
// ---------------------------------------------------------------------------

test('Module A: Autosave succeeds, enforces idempotency, rejects stale version with conflict, blocks forged storage keys, and reports save status', async () => {
  const { projectsStore, vfsStore, storage, persistenceStore, owner, project, routeDeps, makeReq } =
    buildTestHarness();

  const dirRes = await createDirectory(projectsStore, vfsStore, owner, project.projectId, {
    name: 'src',
  });
  assert.equal(dirRes.ok, true);
  if (!dirRes.ok) return;

  const fileRes = await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'main.ino',
    directoryId: dirRes.directory.directoryId,
    content: 'void setup() {}\nvoid loop() {}\n',
  });
  assert.equal(fileRes.ok, true);
  if (!fileRes.ok) return;

  const saveRoutes = createProjectSaveRouteHandlers(routeDeps);
  const statusRoutes = createProjectSaveStatusRouteHandlers(routeDeps);

  // 1) Initial autosave with valid metadataPatch + fileRevisionRefs + directoryTreeRefs + idempotencyKey
  const save1Res = await saveRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/save`, 'POST', 'tok-owner', {
      expectedVersion: 1,
      idempotencyKey: 'autosave-op-001',
      metadataPatch: {
        description: 'Updated via autosave v1',
      },
      fileRevisionRefs: [
        {
          fileId: fileRes.file.fileId,
          contentRevisionId: fileRes.file.contentRevisionId,
          storageKey: fileRes.file.storageKey,
          contentHash: fileRes.file.contentHash,
          version: fileRes.file.version,
        },
      ],
      directoryTreeRefs: [
        {
          directoryId: dirRes.directory.directoryId,
          parentDirectoryId: dirRes.directory.parentDirectoryId,
          name: dirRes.directory.name,
          version: dirRes.directory.version,
        },
      ],
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(save1Res.status, 200);
  const save1Body = await save1Res.json();
  assert.equal(save1Body.saved, true);
  assert.equal(save1Body.saveStatus, 'SAVED');
  assert.equal(save1Body.project.version, 2);
  assert.equal(save1Body.idempotentReplay, false);

  // 2) Duplicate idempotent replay returns same saved state without bumping version
  const replayRes = await saveRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/save`, 'POST', 'tok-owner', {
      expectedVersion: 1,
      idempotencyKey: 'autosave-op-001',
      metadataPatch: { description: 'Updated via autosave v1' },
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(replayRes.status, 200);
  const replayBody = await replayRes.json();
  assert.equal(replayBody.idempotentReplay, true);
  assert.equal(replayBody.project.version, 2);

  // 3) Forged foreign storageKey is rejected
  const forgedRes = await saveRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/save`, 'POST', 'tok-owner', {
      expectedVersion: 2,
      idempotencyKey: 'autosave-forged-key',
      fileRevisionRefs: [
        {
          fileId: fileRes.file.fileId,
          contentRevisionId: fileRes.file.contentRevisionId,
          storageKey: 'projects/proj_evil/vfs/file_0000000000000000/crev_0000000000000000',
          contentHash: fileRes.file.contentHash,
          version: fileRes.file.version,
        },
      ],
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(forgedRes.status, 400);
  const forgedBody = await forgedRes.json();
  assert.equal(forgedBody.code, 'INVALID_STORAGE_KEY');

  // 4) Stale expectedVersion creates an OPEN conflict and returns 409
  const staleRes = await saveRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/save`, 'POST', 'tok-owner', {
      expectedVersion: 1,
      idempotencyKey: 'autosave-stale-002',
      metadataPatch: { description: 'Stale write' },
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(staleRes.status, 409);
  const staleBody = await staleRes.json();
  assert.equal(staleBody.code, 'PROJECT_VERSION_CONFLICT');
  assert.equal(staleBody.currentVersion, 2);
  assert.ok(staleBody.conflict?.conflictId);

  // 5) Retry with authoritative expectedVersion=2 and auto-snapshot policy succeeds
  const retryRes = await executeProjectAutosave(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    {
      expectedVersion: 2,
      idempotencyKey: 'autosave-retry-003',
      metadataPatch: { description: 'Recovered write' },
      autosavePolicy: { createSnapshotEveryNSaves: 1 },
    }
  );
  assert.equal(retryRes.ok, true);
  if (!retryRes.ok) return;
  assert.equal(retryRes.project.version, 3);
  assert.ok(retryRes.autoSnapshotId);

  // 6) GET save-status reflects authoritative serverVersion & active snapshot
  const statusRes = await statusRoutes.GET(
    makeReq(`https://studio.test/api/projects/${project.projectId}/save-status`, 'GET', 'tok-owner'),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.saveStatus, 'SAVED');
  assert.equal(statusBody.projectVersion, 3);
  assert.equal(statusBody.activeSnapshotId, retryRes.autoSnapshotId);
});

// ---------------------------------------------------------------------------
// 2. MODULE B — IMMUTABLE SNAPSHOT ENGINE & CONSISTENCY BOUNDARIES
// ---------------------------------------------------------------------------

test('Module B: Snapshot creation verifies content integrity, detects tampering, fails on missing Storage object, and rejects concurrent drift', async () => {
  const { projectsStore, vfsStore, storage, persistenceStore, owner, project, routeDeps, makeReq } =
    buildTestHarness();

  const fileRes = await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'sensor.cpp',
    content: 'int readSensor() { return 42; }\n',
  });
  assert.equal(fileRes.ok, true);
  if (!fileRes.ok) return;

  const snapRoutes = createProjectSnapshotsRouteHandlers(routeDeps);
  const snapDetailRoutes = createProjectSnapshotDetailRouteHandlers(routeDeps);

  // 1) Create verified COMPLETE snapshot via POST /snapshots
  const createRes = await snapRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/snapshots`, 'POST', 'tok-owner', {
      label: 'Milestone v1.0',
      notes: 'Baseline firmware',
      idempotencyKey: 'snap-m1',
      protected: true,
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(createRes.status, 201);
  const createBody = await createRes.json();
  const snap1 = createBody.snapshot as ProjectSnapshotDocument;
  assert.equal(snap1.status, 'COMPLETE');
  assert.equal(snap1.protected, true);
  assert.equal(snap1.fileCount, 1);
  assert.equal(verifySnapshotIntegrity(snap1), true);

  // 2) Concurrent write mid-snapshot triggers SNAPSHOT_CONSISTENCY_DRIFT and never marks COMPLETE
  const driftRes = await createProjectSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { label: 'Drifted Snapshot' },
    {
      beforeConsistencyCheckHook: async () => {
        await updateFileContent(
          projectsStore,
          vfsStore,
          storage,
          owner,
          project.projectId,
          fileRes.file.fileId,
          { content: 'int readSensor() { return 99; }\n' }
        );
      },
    }
  );
  assert.equal(driftRes.ok, false);
  if (!driftRes.ok) {
    assert.equal(driftRes.status, 409);
    assert.equal(driftRes.code, 'SNAPSHOT_CONSISTENCY_DRIFT');
    assert.ok(driftRes.snapshot?.snapshotId);
    const failedSnap = await persistenceStore.getSnapshotById(driftRes.snapshot.snapshotId);
    assert.equal(failedSnap?.status, 'FAILED');
  }

  // 3) Missing Storage content causes snapshot creation to fail (never COMPLETE)
  const latestFile = await vfsStore.getFileById(fileRes.file.fileId);
  assert.ok(latestFile);
  storage.objects.delete(latestFile.storageKey);

  const missingBlobRes = await createProjectSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { label: 'Missing Storage Snapshot' }
  );
  assert.equal(missingBlobRes.ok, false);
  if (!missingBlobRes.ok) {
    assert.equal(missingBlobRes.code, 'SNAPSHOT_MISSING_STORAGE_OBJECT');
  }

  // 4) Tampering with a stored COMPLETE snapshot manifest is detected on GET
  const storedSnap = persistenceStore.snapshots.get(snap1.snapshotId)!;
  storedSnap.files[0]!.size = 999999; // Mutate without recomputing checksum
  const tamperedGet = await snapDetailRoutes.GET(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/snapshots/${snap1.snapshotId}`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: project.projectId, snapshotId: snap1.snapshotId }) }
  );
  assert.equal(tamperedGet.status, 200);
  const tamperedBody = await tamperedGet.json();
  assert.equal(tamperedBody.integrityValid, false);
});

// ---------------------------------------------------------------------------
// 3. MODULE C — VERSION HISTORY & COMPARISON (WITH PHASE 05 DIFF)
// ---------------------------------------------------------------------------

test('Module C: Unified version history merges Phase 04 revisions and Phase 06 snapshots with pagination and accurate comparison', async () => {
  const { projectsStore, vfsStore, storage, persistenceStore, owner, project, routeDeps, makeReq } =
    buildTestHarness();

  const fileA = await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'app.ino',
    content: 'int x = 1;\nint y = 2;\n',
  });
  assert.equal(fileA.ok, true);
  if (!fileA.ok) return;

  // Record a Phase 04 revision
  await projectsStore.createRevisionTransactional({
    projectId: project.projectId,
    revisionId: 'rev_0000000000000001',
    authorUid: owner.uid,
    label: 'Phase 04 Metadata Revision',
    notes: 'Legacy revision',
    retentionLimit: 50,
    computeHash: (s) => computeSha256Hex(Buffer.from(JSON.stringify(s), 'utf8')),
  });

  // Snapshot 1
  const s1 = await createProjectSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { label: 'Snapshot One' },
    { nowMs: Date.parse('2026-12-14T11:00:00.000Z') }
  );
  assert.equal(s1.ok, true);
  if (!s1.ok) return;

  // Modify fileA (with snapshot storage guard!) and create fileB
  await updateFileContent(
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    fileA.file.fileId,
    { content: 'int x = 1;\nint y = 200;\nint z = 3;\n' },
    undefined,
    (pid, key) => isStorageKeyProtectedBySnapshots(persistenceStore, pid, key)
  );
  await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'config.h',
    content: '#define BAUD 115200\n',
  });

  // Snapshot 2
  const s2 = await createProjectSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { label: 'Snapshot Two' },
    { nowMs: Date.parse('2026-12-14T12:00:00.000Z') }
  );
  assert.equal(s2.ok, true);
  if (!s2.ok) return;

  // Paginated unified history
  const historyRoutes = createProjectHistoryRouteHandlers(routeDeps);
  const page1Res = await historyRoutes.GET(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/history?limit=2`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(page1Res.status, 200);
  const page1 = await page1Res.json();
  assert.equal(page1.entries.length, 2);
  assert.equal(page1.pagination.hasMore, true);

  const page2Res = await historyRoutes.GET(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/history?limit=2&cursor=${encodeURIComponent(page1.pagination.nextCursor)}`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(page2Res.status, 200);
  const page2 = await page2Res.json();
  assert.equal(page2.entries.length, 1);

  const allKinds = [...page1.entries, ...page2.entries].map((e: { kind: string }) => e.kind);
  assert.ok(allKinds.includes('SNAPSHOT'));
  assert.ok(allKinds.includes('METADATA_REVISION'));

  // Compare Snapshot 1 vs Snapshot 2 with line diff
  const compareRoutes = createProjectHistoryCompareRouteHandlers(routeDeps);
  const cmpRes = await compareRoutes.GET(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/history/compare?fromSnapshotId=${s1.snapshot.snapshotId}&toSnapshotId=${s2.snapshot.snapshotId}&includeFileDiffs=true`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(cmpRes.status, 200);
  const cmpBody = await cmpRes.json();
  assert.equal(cmpBody.comparison.summary.filesAdded, 1);
  assert.equal(cmpBody.comparison.summary.filesModified, 1);
  assert.equal(cmpBody.comparison.summary.filesDeleted, 0);
  const modifiedFile = cmpBody.comparison.modifiedFiles[0];
  assert.ok(modifiedFile.lineDiffSummary);
  assert.ok(modifiedFile.lineDiffSummary.added >= 1);
});

// ---------------------------------------------------------------------------
// 4. MODULE D — SAFE RESTORE ENGINE + PHASE 04 UNARCHIVE COMPATIBILITY
// ---------------------------------------------------------------------------

test('Module D: Restore creates mandatory PRE_RESTORE backup, restores metadata/dirs/files, aborts safely on missing Storage blob, enforces expectedVersion, and preserves Phase 04 unarchive', async () => {
  const { projectsStore, vfsStore, storage, persistenceStore, owner, project, routeDeps, makeReq } =
    buildTestHarness();

  const srcDir = await createDirectory(projectsStore, vfsStore, owner, project.projectId, {
    name: 'src',
  });
  assert.equal(srcDir.ok, true);
  if (!srcDir.ok) return;

  const mainFile = await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'main.ino',
    directoryId: srcDir.directory.directoryId,
    content: '// Version 1\nvoid setup() {}\n',
  });
  assert.equal(mainFile.ok, true);
  if (!mainFile.ok) return;

  // Capture Snapshot 1
  const snap1 = await createProjectSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { label: 'Known Good v1' }
  );
  assert.equal(snap1.ok, true);
  if (!snap1.ok) return;

  // Mutate metadata, modify file (preserving snapshot blob), add extra file
  await projectsStore.updateProjectTransactional({
    projectId: project.projectId,
    patch: { name: 'Broken Refactor Name' },
  });
  await updateFileContent(
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    mainFile.file.fileId,
    { content: '// Broken Version 2\n' },
    undefined,
    (pid, key) => isStorageKeyProtectedBySnapshots(persistenceStore, pid, key)
  );
  const extraFile = await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'extra.txt',
    content: 'temporary file',
  });
  assert.equal(extraFile.ok, true);

  const restoreRoutes = createUnifiedProjectRestoreRouteHandlers(routeDeps);

  // 1) Stale expectedVersion returns 409 RESTORE_VERSION_CONFLICT
  const staleRestore = await restoreRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/restore`, 'POST', 'tok-owner', {
      snapshotId: snap1.snapshot.snapshotId,
      expectedVersion: 1,
      idempotencyKey: 'restore-stale',
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(staleRestore.status, 409);

  // 2) Valid restore succeeds, creates PRE_RESTORE backup, and restores state accurately
  const restoreRes = await restoreRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/restore`, 'POST', 'tok-owner', {
      snapshotId: snap1.snapshot.snapshotId,
      expectedVersion: 2,
      idempotencyKey: 'restore-good-1',
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(restoreRes.status, 200);
  const restoreBody = await restoreRes.json();
  assert.equal(restoreBody.restored, true);
  assert.ok(restoreBody.preRestoreSnapshotId);
  assert.equal(restoreBody.project.name, 'Rover Telemetry Firmware');

  const preRestoreSnap = await persistenceStore.getSnapshotById(restoreBody.preRestoreSnapshotId);
  assert.equal(preRestoreSnap?.trigger, 'PRE_RESTORE');
  assert.equal(preRestoreSnap?.status, 'COMPLETE');

  const liveFiles = await vfsStore.listFilesByProject(project.projectId);
  assert.equal(liveFiles.length, 1);
  const restoredRead = await readFileContent(
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    mainFile.file.fileId
  );
  assert.equal(restoredRead.ok, true);
  if (restoredRead.ok) {
    assert.equal(restoredRead.content, '// Version 1\nvoid setup() {}\n');
  }

  // 3) Idempotent replay returns restored=true without running restore again
  const idempRestore = await restoreRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/restore`, 'POST', 'tok-owner', {
      snapshotId: snap1.snapshot.snapshotId,
      expectedVersion: 2,
      idempotencyKey: 'restore-good-1',
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(idempRestore.status, 200);
  const idempBody = await idempRestore.json();
  assert.equal(idempBody.idempotentReplay, true);

  // 4) Missing Storage object aborts restore BEFORE mutating live state
  const preRestoreKey = preRestoreSnap!.files[0]!.storageKey;
  storage.objects.delete(preRestoreKey);
  const abortedRestore = await restoreProjectFromSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    {
      snapshotId: preRestoreSnap!.snapshotId,
      expectedVersion: restoreBody.project.version,
    }
  );
  assert.equal(abortedRestore.ok, false);
  if (!abortedRestore.ok) {
    assert.equal(abortedRestore.code, 'RESTORE_STORAGE_OBJECT_MISSING');
  }
  const projectAfterAbort = await projectsStore.getProjectById(project.projectId);
  assert.equal(projectAfterAbort?.name, 'Rover Telemetry Firmware');

  // 5) Backward-compatible Phase 04 unarchive on /api/projects/[id]/restore (empty body)
  await projectsStore.archiveProjectTransactional({
    projectId: project.projectId,
    actorUid: owner.uid,
  });
  const unarchiveRes = await restoreRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/restore`, 'POST', 'tok-owner'),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(unarchiveRes.status, 200);
  const unarchiveBody = await unarchiveRes.json();
  assert.equal(unarchiveBody.restored, true);
  assert.equal(unarchiveBody.project.status, 'ACTIVE');
});

// ---------------------------------------------------------------------------
// 5. MODULES E & F — SYNC ENGINE & EXPLICIT CONFLICT RESOLUTION
// ---------------------------------------------------------------------------

test('Modules E & F: Sync enforces ordered idempotent operations, never reports SYNCED on partial failure/conflict, and resolves conflicts via ACCEPT_SERVER and MANUAL_MERGE', async () => {
  const { projectsStore, vfsStore, storage, persistenceStore, owner, project, routeDeps, makeReq } =
    buildTestHarness();

  const fileRes = await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'motor.cpp',
    content: 'const int SPEED = 100;\n',
  });
  assert.equal(fileRes.ok, true);
  if (!fileRes.ok) return;

  const syncRoutes = createProjectSyncRouteHandlers(routeDeps);
  const conflictsRoutes = createProjectConflictsRouteHandlers(routeDeps);
  const resolveRoutes = createProjectConflictResolveRouteHandlers(routeDeps);

  // 1) Successful sync batch with ordered operations
  const sync1Res = await syncRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/sync`, 'POST', 'tok-owner', {
      localVersion: 1,
      expectedServerVersion: 1,
      operations: [
        {
          operationId: 'sync-op-1',
          type: 'UPDATE_METADATA',
          payload: { description: 'Synced telemetry' },
        },
        {
          operationId: 'sync-op-2',
          type: 'UPSERT_FILE_CONTENT',
          expectedFileVersion: 1,
          payload: { fileId: fileRes.file.fileId, content: 'const int SPEED = 150;\n' },
        },
      ],
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(sync1Res.status, 200);
  const sync1Body = await sync1Res.json();
  assert.equal(sync1Body.syncStatus, 'SYNCED');
  assert.equal(sync1Body.allOperationsVerified, true);
  assert.equal(sync1Body.project.version, 2);

  // 2) Duplicate operationId replay does not re-apply mutation
  const replaySyncRes = await syncRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/sync`, 'POST', 'tok-owner', {
      localVersion: 2,
      expectedServerVersion: 2,
      operations: [
        {
          operationId: 'sync-op-1',
          type: 'UPDATE_METADATA',
          payload: { description: 'Should not re-apply' },
        },
      ],
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(replaySyncRes.status, 200);
  const replaySyncBody = await replaySyncRes.json();
  assert.equal(replaySyncBody.operations[0].status, 'REPLAYED');
  assert.equal(replaySyncBody.project.description, 'Synced telemetry');

  // 3) Partial failure (missing delete target) NEVER reports SYNCED
  const failSyncRes = await executeProjectSync(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    {
      localVersion: 2,
      expectedServerVersion: 2,
      operations: [
        {
          operationId: 'sync-op-bad-del',
          type: 'DELETE_FILE',
          payload: { fileId: 'file_0000000000000000' },
        },
      ],
    }
  );
  assert.equal(failSyncRes.ok, true);
  if (failSyncRes.ok) {
    assert.equal(failSyncRes.syncStatus, 'FAILED');
    assert.equal(failSyncRes.allOperationsVerified, false);
  }

  // 4) Concurrent file update conflict (expectedFileVersion=1 while live is v2)
  const conflictSyncRes = await syncRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/sync`, 'POST', 'tok-owner', {
      localVersion: 2,
      expectedServerVersion: 2,
      operations: [
        {
          operationId: 'sync-op-file-conflict',
          type: 'UPSERT_FILE_CONTENT',
          expectedFileVersion: 1,
          payload: { fileId: fileRes.file.fileId, content: 'const int SPEED = 220;\n' },
        },
      ],
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(conflictSyncRes.status, 409);
  const conflictSyncBody = await conflictSyncRes.json();
  assert.equal(conflictSyncBody.syncStatus, 'CONFLICT');
  assert.equal(conflictSyncBody.conflicts.length, 1);
  const fileConflictId = conflictSyncBody.conflicts[0].conflictId as string;
  assert.ok(conflictSyncBody.conflicts[0].diffSummary);

  // List open conflicts
  const listConfRes = await conflictsRoutes.GET(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/conflicts?status=OPEN`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(listConfRes.status, 200);
  const listConfBody = await listConfRes.json();
  assert.equal(listConfBody.conflicts.length, 1);

  // Resolve file conflict using MANUAL_MERGE (creates new immutable revision)
  const beforeMergeFile = await vfsStore.getFileById(fileRes.file.fileId);
  const resolveMergeRes = await resolveRoutes.POST(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/conflicts/${fileConflictId}/resolve`,
      'POST',
      'tok-owner',
      {
        strategy: 'MANUAL_MERGE',
        expectedVersion: beforeMergeFile!.version,
        mergedContent: 'const int SPEED = 185; // merged\n',
        note: 'Merged client and server speed constants',
      }
    ),
    { params: Promise.resolve({ id: project.projectId, conflictId: fileConflictId }) }
  );
  assert.equal(resolveMergeRes.status, 200);
  const resolveMergeBody = await resolveMergeRes.json();
  assert.equal(resolveMergeBody.conflict.status, 'RESOLVED');
  assert.equal(resolveMergeBody.conflict.resolutionStrategy, 'MANUAL_MERGE');
  assert.ok(resolveMergeBody.conflict.resolvedContentRevisionId);
  assert.notEqual(
    resolveMergeBody.conflict.resolvedContentRevisionId,
    beforeMergeFile?.contentRevisionId
  );

  // Trigger a stale server-version sync conflict and resolve with ACCEPT_SERVER
  const staleSyncRes = await syncRoutes.POST(
    makeReq(`https://studio.test/api/projects/${project.projectId}/sync`, 'POST', 'tok-owner', {
      localVersion: 1,
      expectedServerVersion: 1,
      operations: [
        {
          operationId: 'sync-op-stale-meta',
          type: 'UPDATE_METADATA',
          payload: { description: 'Stale client desc' },
        },
      ],
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(staleSyncRes.status, 409);
  const staleSyncBody = await staleSyncRes.json();
  const staleConfId = staleSyncBody.conflicts[0].conflictId as string;

  const acceptServerRes = await resolveRoutes.POST(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/conflicts/${staleConfId}/resolve`,
      'POST',
      'tok-owner',
      {
        strategy: 'ACCEPT_SERVER',
        expectedVersion: 2,
        note: 'Keep authoritative server state',
      }
    ),
    { params: Promise.resolve({ id: project.projectId, conflictId: staleConfId }) }
  );
  assert.equal(acceptServerRes.status, 200);
  const acceptServerBody = await acceptServerRes.json();
  assert.equal(acceptServerBody.conflict.status, 'RESOLVED');
  assert.equal(acceptServerBody.conflict.auditHistory.length, 2);
});

// ---------------------------------------------------------------------------
// 6. MODULE G — DURABLE JOB QUEUE & WORKER LEASING
// ---------------------------------------------------------------------------

test('Module G: Job queue enforces transactional worker leases, blocks duplicate workers, reclaims expired leases, rejects stale-worker commits, and enforces cross-project isolation', async () => {
  const { projectsStore, persistenceStore, owner, project, routeDeps, makeReq } =
    buildTestHarness();
  const t0 = Date.parse('2026-12-14T12:00:00.000Z');

  // Enqueue job + idempotent dedup
  const enq1 = await enqueuePersistenceJob(persistenceStore, {
    projectId: project.projectId,
    ownerUid: owner.uid,
    requestedByUid: owner.uid,
    jobType: 'SNAPSHOT',
    idempotencyKey: 'job-lease-test-1',
    payload: { label: 'Job Lease Test' },
    maxAttempts: 3,
    nowMs: t0,
  });
  const enq2 = await enqueuePersistenceJob(persistenceStore, {
    projectId: project.projectId,
    ownerUid: owner.uid,
    requestedByUid: owner.uid,
    jobType: 'SNAPSHOT',
    idempotencyKey: 'job-lease-test-1',
    payload: { label: 'Job Lease Test' },
    nowMs: t0,
  });
  assert.equal(enq2.idempotentReplay, true);
  assert.equal(enq1.job.jobId, enq2.job.jobId);

  // Worker A acquires lease
  const leaseA = await acquirePersistenceJobLease(persistenceStore, {
    jobId: enq1.job.jobId,
    workerId: 'worker-A',
    leaseDurationMs: 30_000,
    nowMs: t0,
  });
  assert.equal(leaseA.ok, true);
  if (!leaseA.ok) return;

  // Worker B cannot acquire active lease
  const leaseB = await acquirePersistenceJobLease(persistenceStore, {
    jobId: enq1.job.jobId,
    workerId: 'worker-B',
    leaseDurationMs: 30_000,
    nowMs: t0 + 5_000,
  });
  assert.equal(leaseB.ok, false);
  if (!leaseB.ok) {
    assert.equal(leaseB.code, 'ALREADY_LEASED');
  }

  // Worker A renews lease and records checkpoint
  const renewA = await renewPersistenceJobLease(persistenceStore, {
    jobId: enq1.job.jobId,
    workerId: 'worker-A',
    leaseToken: leaseA.leaseToken,
    leaseDurationMs: 30_000,
    nowMs: t0 + 10_000,
  });
  assert.equal(renewA.ok, true);

  const cpA = await recordJobCheckpoint(persistenceStore, {
    jobId: enq1.job.jobId,
    workerId: 'worker-A',
    leaseToken: leaseA.leaseToken,
    step: 'capture_manifest',
    nowMs: t0 + 11_000,
  });
  assert.equal(cpA.ok, true);

  // Simulate Worker A crash: lease expires at t0 + 40_000; reclaim at t0 + 50_000
  const reclaimed = await reclaimExpiredPersistenceJobs(
    persistenceStore,
    project.projectId,
    t0 + 50_000
  );
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0]!.status, 'RETRY_WAIT');

  // Stale Worker A tries to commit completion after crash -> rejected!
  const staleComplete = await completePersistenceJob(persistenceStore, {
    jobId: enq1.job.jobId,
    workerId: 'worker-A',
    leaseToken: leaseA.leaseToken,
    nowMs: t0 + 51_000,
  });
  assert.equal(staleComplete.ok, false);

  // Worker B acquires after retry backoff window elapses and completes job
  const retryWindowMs = Date.parse(reclaimed[0]!.nextRetryAt!) + 1_000;
  const leaseB2 = await acquirePersistenceJobLease(persistenceStore, {
    jobId: enq1.job.jobId,
    workerId: 'worker-B',
    leaseDurationMs: 30_000,
    nowMs: retryWindowMs,
  });
  assert.equal(leaseB2.ok, true);
  if (!leaseB2.ok) return;

  const doneB = await completePersistenceJob(persistenceStore, {
    jobId: enq1.job.jobId,
    workerId: 'worker-B',
    leaseToken: leaseB2.leaseToken,
    result: { snapshotId: 'snap_1111111111111111' },
    nowMs: retryWindowMs + 2_000,
  });
  assert.equal(doneB.ok, true);
  if (doneB.ok) {
    assert.equal(doneB.job.status, 'COMPLETED');
  }

  // Retryable failure & cancellation check
  const enqCancel = await enqueuePersistenceJob(persistenceStore, {
    projectId: project.projectId,
    ownerUid: owner.uid,
    requestedByUid: owner.uid,
    jobType: 'RETENTION',
    maxAttempts: 2,
    nowMs: t0,
  });
  const lCancel = await acquirePersistenceJobLease(persistenceStore, {
    jobId: enqCancel.job.jobId,
    workerId: 'worker-C',
    nowMs: t0,
  });
  assert.equal(lCancel.ok, true);
  if (lCancel.ok) {
    const failedOnce = await failOrRetryPersistenceJob(persistenceStore, {
      jobId: enqCancel.job.jobId,
      workerId: 'worker-C',
      leaseToken: lCancel.leaseToken,
      code: 'TRANSIENT_ERR',
      message: 'Temporary storage blip',
      retryable: true,
      nowMs: t0 + 1000,
    });
    assert.equal(failedOnce.ok, true);
    if (failedOnce.ok) assert.equal(failedOnce.job.status, 'RETRY_WAIT');
  }
  const cancelled = await cancelPersistenceJob(
    persistenceStore,
    projectsStore,
    owner,
    project.projectId,
    enqCancel.job.jobId,
    t0 + 2000
  );
  assert.equal(cancelled.ok, true);
  if (cancelled.ok) {
    assert.equal(cancelled.job.status, 'CANCELLED');
  }

  // API isolation: unrelated user gets 403 on job status endpoint
  const jobRoutes = createProjectPersistenceJobRouteHandlers(routeDeps);
  const ownerJobRes = await jobRoutes.GET(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/persistence/jobs/${enq1.job.jobId}`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: project.projectId, jobId: enq1.job.jobId }) }
  );
  assert.equal(ownerJobRes.status, 200);

  const otherJobRes = await jobRoutes.GET(
    makeReq(
      `https://studio.test/api/projects/${project.projectId}/persistence/jobs/${enq1.job.jobId}`,
      'GET',
      'tok-other'
    ),
    { params: Promise.resolve({ id: project.projectId, jobId: enq1.job.jobId }) }
  );
  assert.equal(otherJobRes.status, 403);
});

// ---------------------------------------------------------------------------
// 7. MODULE H — BACKUP SCHEDULES, RETENTION CLEANUP & SHARED STORAGE SAFETY
// ---------------------------------------------------------------------------

test('Module H: Retention policy, external backup scheduler, protected/active snapshot preservation, and shared Storage key safety', async () => {
  const { projectsStore, vfsStore, storage, persistenceStore, owner, project, routeDeps, makeReq } =
    buildTestHarness();

  const fileRes = await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'shared.h',
    content: '#pragma once\n',
  });
  assert.equal(fileRes.ok, true);
  if (!fileRes.ok) return;
  const sharedStorageKey = fileRes.file.storageKey;

  const retentionRoutes = createProjectRetentionRouteHandlers(routeDeps);
  const tBase = Date.parse('2026-12-14T10:00:00.000Z');

  // Update policy & enable durable external schedule
  const patchRes = await retentionRoutes.PATCH(
    makeReq(`https://studio.test/api/projects/${project.projectId}/retention`, 'PATCH', 'tok-owner', {
      maxSnapshots: 2,
      minRetainedSnapshots: 1,
      retentionDays: 7,
      protectPreRestoreSnapshots: true,
      autoSnapshotEnabled: true,
      autoSnapshotIntervalMinutes: 60,
    }),
    { params: Promise.resolve({ id: project.projectId }) }
  );
  assert.equal(patchRes.status, 200);
  const patchBody = await patchRes.json();
  assert.equal(patchBody.policy.maxSnapshots, 2);
  assert.equal(patchBody.schedule.status, 'ACTIVE');

  // Force schedule due and trigger external scheduler runner
  const sched = await persistenceStore.getSnapshotSchedule(project.projectId);
  assert.ok(sched);
  sched.nextRunAt = new Date(tBase - 60_000).toISOString();
  await persistenceStore.saveSnapshotSchedule(sched);

  const schedRuns = await runDueScheduledSnapshots(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    { nowMs: tBase }
  );
  assert.equal(schedRuns.processedCount, 1);
  assert.equal(schedRuns.createdSnapshotIds.length, 1);

  // Create a protected milestone snapshot + 2 more unprotected snapshots sharing the same storageKey
  const protectedSnap = await createProjectSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { label: 'Protected Release', protected: true },
    { nowMs: tBase + 10_000 }
  );
  assert.equal(protectedSnap.ok, true);
  if (!protectedSnap.ok) return;

  const oldUnprotected = await createProjectSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { label: 'Unprotected Old' },
    { nowMs: tBase + 20_000 }
  );
  assert.equal(oldUnprotected.ok, true);
  if (!oldUnprotected.ok) return;

  const latestUnprotected = await createProjectSnapshot(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { label: 'Unprotected Newest' },
    { nowMs: tBase + 30_000 }
  );
  assert.equal(latestUnprotected.ok, true);
  if (!latestUnprotected.ok) return;

  // Delete the live VFS file using the Phase 05 orchestrator WITH Phase 06 snapshot guard -> Storage blob MUST stay!
  const vfsDel = await orchestrateVfsDeletion(projectsStore, vfsStore, storage, owner, {
    projectId: project.projectId,
    targetType: 'FILE',
    targetId: fileRes.file.fileId,
    isStorageKeyProtected: (pid, key) =>
      isStorageKeyProtectedBySnapshots(persistenceStore, pid, key),
  });
  assert.equal(vfsDel.ok, true);
  assert.equal(storage.objects.has(sharedStorageKey), true);

  // Run retention cleanup: must keep protectedSnap, prune excess unprotected snapshots,
  // AND preserve sharedStorageKey because remaining snapshots still reference it!
  const cleanup = await executeRetentionCleanup(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { nowMs: tBase + 60_000 }
  );
  assert.equal(cleanup.ok, true);
  if (!cleanup.ok) return;
  assert.ok(
    cleanup.report.preservedProtectedSnapshotIds.includes(protectedSnap.snapshot.snapshotId)
  );
  assert.ok(cleanup.report.deletedSnapshotIds.length >= 1);
  assert.ok(cleanup.report.preservedStorageKeys.includes(sharedStorageKey));
  assert.equal(storage.objects.has(sharedStorageKey), true);

  // End-to-end snapshot verification confirms protected snapshot is intact
  const verifyRes = await verifySnapshotEndToEndIntegrity(
    persistenceStore,
    storage,
    project.projectId,
    protectedSnap.snapshot.snapshotId
  );
  assert.equal(verifyRes.ok, true);
});

// ---------------------------------------------------------------------------
// 8. MODULE I — CRASH & FAILURE RECOVERY ENGINE
// ---------------------------------------------------------------------------

test('Module I: Crash recovery reclaims expired jobs, marks stale CREATING snapshots FAILED, quarantines corrupt manifests, detects missing blobs, and resets stuck SAVING state idempotently', async () => {
  const { projectsStore, vfsStore, storage, persistenceStore, owner, project } = buildTestHarness();
  const t0 = Date.parse('2026-12-14T10:00:00.000Z');
  const tRecovery = t0 + 15 * 60 * 1000; // 15 minutes later

  const fileRes = await createFile(projectsStore, vfsStore, storage, owner, project.projectId, {
    name: 'recovery.ino',
    content: 'void loop() {}\n',
  });
  assert.equal(fileRes.ok, true);
  if (!fileRes.ok) return;

  // 1) Create an expired RUNNING job
  const enq = await enqueuePersistenceJob(persistenceStore, {
    projectId: project.projectId,
    ownerUid: owner.uid,
    requestedByUid: owner.uid,
    jobType: 'RESTORE',
    nowMs: t0,
  });
  await acquirePersistenceJobLease(persistenceStore, {
    jobId: enq.job.jobId,
    workerId: 'crashed-worker',
    leaseDurationMs: 60_000,
    nowMs: t0,
  });

  // 2) Create a stuck CREATING snapshot
  const baseMetadata: ProjectMetadataSnapshot = {
    name: project.name,
    description: project.description,
    projectType: project.projectType,
    language: project.language,
    framework: project.framework,
    board: project.board,
    visibility: project.visibility,
    workspaceId: project.workspaceId,
    tags: [],
    mainFile: null,
  };
  const baseConfig = {
    board: project.board,
    framework: project.framework,
    language: project.language,
    projectType: project.projectType,
    visibility: project.visibility,
    workspaceId: project.workspaceId,
    mainFile: null,
    libraries: [],
    circuitNodes: [],
    wires: [],
  };

  const stuckSnap: ProjectSnapshotDocument = {
    snapshotId: 'snap_aaaaaaaaaaaaaaaa',
    projectId: project.projectId,
    ownerUid: owner.uid,
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    projectVersion: 1,
    trigger: 'MANUAL',
    label: 'Crashed Snapshot',
    notes: '',
    metadata: baseMetadata,
    projectConfig: baseConfig,
    directories: [],
    files: [],
    fileCount: 0,
    directoryCount: 0,
    totalBytes: 0,
    authorUid: owner.uid,
    status: 'CREATING',
    integrityChecksum: '0'.repeat(64),
    protected: false,
    retentionTag: null,
    expiresAt: null,
    idempotencyKey: null,
    jobId: null,
    failureReason: null,
    createdAt: new Date(t0).toISOString(),
    updatedAt: new Date(t0).toISOString(),
    completedAt: null,
  };
  await persistenceStore.createSnapshot(stuckSnap);

  // 3) Create a COMPLETE snapshot whose manifest checksum is corrupted
  const corruptSnap: ProjectSnapshotDocument = {
    ...stuckSnap,
    snapshotId: 'snap_bbbbbbbbbbbbbbbb',
    status: 'COMPLETE',
    label: 'Tampered Snapshot',
    integrityChecksum: computeSnapshotIntegrityChecksum({
      snapshotId: 'snap_bbbbbbbbbbbbbbbb',
      projectId: project.projectId,
      ownerUid: owner.uid,
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      projectVersion: 1,
      metadata: baseMetadata,
      projectConfig: baseConfig,
      directories: [],
      files: [],
    }),
    completedAt: new Date(t0).toISOString(),
  };
  corruptSnap.metadata = { ...corruptSnap.metadata, name: 'Tampered Name' };
  await persistenceStore.createSnapshot(corruptSnap);

  // 4) Put syncState into stuck SAVING & SYNCING
  await persistenceStore.saveSyncState({
    projectId: project.projectId,
    ownerUid: owner.uid,
    saveStatus: 'SAVING',
    syncStatus: 'SYNCING',
    localVersion: 1,
    serverVersion: 1,
    activeSnapshotId: null,
    lastSavedAt: null,
    lastSyncedAt: null,
    lastSaveAttemptAt: new Date(t0).toISOString(),
    lastSyncAttemptAt: new Date(t0).toISOString(),
    saveCountSinceSnapshot: 0,
    autosavePolicy: { ...DEFAULT_AUTOSAVE_POLICY },
    pendingSaveOperationIds: [],
    pendingSyncOperationIds: ['op-stuck'],
    appliedOperationIds: [],
    recentSaveOperations: [],
    failedOperations: [],
    syncHistory: [],
    retryCount: 0,
    lastError: null,
    createdAt: new Date(t0).toISOString(),
    updatedAt: new Date(t0).toISOString(),
  });

  // 5) Inject an unreferenced Storage blob and delete live file's blob to test detection
  await storage.putObject({
    projectId: project.projectId,
    storageKey: `projects/${project.projectId}/vfs/file_deadbeef00000001/crev_deadbeef00000001`,
    content: Buffer.from('orphan'),
    mimeType: 'text/plain',
    contentHash: computeSha256Hex(Buffer.from('orphan')),
  });
  storage.objects.delete(fileRes.file.storageKey);

  // Run recovery pass 1
  const rec1 = await runProjectFailureRecovery(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { nowMs: tRecovery }
  );
  assert.equal(rec1.ok, true);
  if (!rec1.ok) return;
  assert.equal(rec1.report.reclaimedJobIds.includes(enq.job.jobId), true);
  assert.equal(rec1.report.failedInterruptedSnapshotIds.includes(stuckSnap.snapshotId), true);
  assert.equal(rec1.report.quarantinedCorruptSnapshotIds.includes(corruptSnap.snapshotId), true);
  assert.equal(rec1.report.missingStorageKeys.includes(fileRes.file.storageKey), true);
  assert.equal(rec1.report.orphanedStorageKeys.length, 1);

  const recoveredSyncState = await persistenceStore.getSyncState(project.projectId);
  assert.equal(recoveredSyncState?.saveStatus, 'FAILED');
  assert.equal(recoveredSyncState?.syncStatus, 'FAILED');

  // Run recovery pass 2 immediately -> idempotent (zero duplicate mutations)
  const rec2 = await runProjectFailureRecovery(
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    owner,
    project.projectId,
    { nowMs: tRecovery + 1000 }
  );
  assert.equal(rec2.ok, true);
  if (rec2.ok) {
    assert.equal(rec2.report.reclaimedJobIds.length, 0);
    assert.equal(rec2.report.failedInterruptedSnapshotIds.length, 0);
    assert.equal(rec2.report.quarantinedCorruptSnapshotIds.length, 0);
  }
});

// ---------------------------------------------------------------------------
// 9. REAL LOCAL SCHEMA, RULES, INDEXES & FAIL-CLOSED ROUTE VERIFICATION
// ---------------------------------------------------------------------------

test('Phase 06 Local Config & Security Verification: collections, blueprint, rules, composite indexes (zero duplicates/redundant), and fail-closed 503 routes', async () => {
  const root = process.cwd();
  const phase06Collections = [
    FIRESTORE_COLLECTIONS.PROJECT_SNAPSHOTS,
    FIRESTORE_COLLECTIONS.PROJECT_PERSISTENCE_JOBS,
    FIRESTORE_COLLECTIONS.PROJECT_SYNC_STATES,
    FIRESTORE_COLLECTIONS.PROJECT_CONFLICTS,
    FIRESTORE_COLLECTIONS.SNAPSHOT_SCHEDULES,
    FIRESTORE_COLLECTIONS.SNAPSHOT_RETENTION_POLICIES,
  ];
  assert.equal(phase06Collections.length, 6);

  // 1) Blueprint verification
  const blueprint = JSON.parse(
    fs.readFileSync(path.join(root, 'firebase-blueprint.json'), 'utf8')
  ) as {
    entities: Record<string, unknown>;
    firestore: Record<string, unknown>;
  };
  for (const entity of [
    'ProjectSnapshot',
    'ProjectPersistenceJob',
    'ProjectSyncState',
    'ProjectConflict',
    'SnapshotSchedule',
    'SnapshotRetentionPolicy',
  ]) {
    assert.ok(blueprint.entities[entity], `Missing blueprint entity ${entity}`);
  }
  const firestoreKeys = Object.keys(blueprint.firestore);
  for (const col of phase06Collections) {
    assert.ok(
      firestoreKeys.some((k) => k.startsWith(`/${col}/`)),
      `Missing blueprint firestore path for ${col}`
    );
  }

  // 2) Firestore rules verification: all 6 collections have server-only writes
  const rulesText = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  for (const col of phase06Collections) {
    const matchRegex = new RegExp(
      `match /${col}/\\{[^}]+\\}\\s*\\{[\\s\\S]*?allow create, update, delete: if false;`
    );
    assert.ok(matchRegex.test(rulesText), `firestore.rules must block client writes for ${col}`);
  }

  // 3) Firestore indexes verification: valid JSON, zero duplicates, zero single-field + __name__ redundant indexes
  const indexesJson = JSON.parse(
    fs.readFileSync(path.join(root, 'firestore.indexes.json'), 'utf8')
  ) as {
    indexes: Array<{
      collectionGroup: string;
      queryScope: string;
      fields: Array<{ fieldPath: string; order?: string }>;
    }>;
  };
  const seenKeys = new Set<string>();
  for (const idx of indexesJson.indexes) {
    const nonNameFields = idx.fields.filter((f) => f.fieldPath !== '__name__');
    assert.ok(
      nonNameFields.length >= 2,
      `Redundant single-field index detected on ${idx.collectionGroup}: ${JSON.stringify(idx.fields)}`
    );
    const sig = `${idx.collectionGroup}|${idx.queryScope}|${idx.fields.map((f) => `${f.fieldPath}:${f.order ?? ''}`).join(',')}`;
    assert.equal(seenKeys.has(sig), false, `Duplicate index detected: ${sig}`);
    seenKeys.add(sig);
  }
  assert.ok(
    indexesJson.indexes.some((i) => i.collectionGroup === 'projectSnapshots'),
    'Missing composite indexes for projectSnapshots'
  );
  assert.ok(
    indexesJson.indexes.some((i) => i.collectionGroup === 'projectPersistenceJobs'),
    'Missing composite indexes for projectPersistenceJobs'
  );
  assert.ok(
    indexesJson.indexes.some((i) => i.collectionGroup === 'projectConflicts'),
    'Missing composite indexes for projectConflicts'
  );
  assert.ok(
    indexesJson.indexes.some((i) => i.collectionGroup === 'snapshotSchedules'),
    'Missing composite indexes for snapshotSchedules'
  );

  // 4) Fail-closed 503 when server Admin store is unconfigured
  const ownerActor = makeActor('uid_owner');
  const failClosedSave = createProjectSaveRouteHandlers({
    getProjectsStore: () => null,
    getVfsContext: () => null,
    getPersistenceStore: () => null,
    guardDeps: {
      verifyIdToken: async () => ({
        ok: true,
        decoded: makeDecodedToken(ownerActor),
        revocationChecked: true,
      }),
      verifySessionCookie: async () => ({
        ok: false,
        code: 'INVALID_TOKEN',
        message: 'No cookie',
      }),
      rateLimiter: new AuthRateLimiter({ store: permissiveRateLimitStore }),
    },
  });
  const res503 = await failClosedSave.POST(
    new NextRequest('https://studio.test/api/projects/proj_alpha000000001/save', {
      method: 'POST',
      headers: {
        authorization: 'Bearer any-valid-token',
        'x-requested-with': 'ori-v-studio',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ expectedVersion: 1 }),
    }),
    { params: Promise.resolve({ id: 'proj_alpha000000001' }) }
  );
  assert.equal(res503.status, 503);
  const body503 = await res503.json();
  assert.equal(body503.code, 'ADMIN_SERVICE_ACCOUNT_REQUIRED');
});
