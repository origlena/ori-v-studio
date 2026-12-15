import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { ProjectTemplateId, ProjectVisibility, TargetBoard } from '@/types';
import type { AuthGuardDependencies } from '@/server/auth/auth-guard';
import { AuthRateLimiter, type RateLimitStore } from '@/server/auth/rate-limiter';
import type {
  ProjectActivityRecord,
  ProjectActor,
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
import { duplicateProject, forkProject } from '@/server/projects/duplication-fork.service';
import { orchestrateProjectDeletion } from '@/server/projects/deletion.service';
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
  buildVfsStorageKey,
  computeSha256Hex,
  generateContentRevisionId,
  generateFileId,
  validateEntryName,
  validateVirtualPath,
} from '@/server/filesystem/path-utils';
import { registerFileType, resolveFileType } from '@/server/filesystem/validation';
import { detectOrphanedStorageKeys } from '@/server/filesystem/deletion.service';
import {
  createProjectDirectoriesRouteHandlers,
  createProjectDirectoryDetailRouteHandlers,
  createProjectFileContentRouteHandlers,
  createProjectFileDetailRouteHandlers,
  createProjectFilesRouteHandlers,
  createProjectFilesystemCopyRouteHandlers,
  createProjectFilesystemDiffRouteHandlers,
  createProjectFilesystemMoveRouteHandlers,
  createProjectFilesystemOperationRouteHandlers,
  createProjectTreeRouteHandlers,
  type FilesystemRouteDependencies,
} from '@/server/filesystem/route-handlers';

// ---------------------------------------------------------------------------
// Simulated Test Stores (strictly distinct from live Firebase runtime tests)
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

  async findProjectByOperationKey(
    ownerUid: string,
    operationKey: string
  ): Promise<ProjectDocument | null> {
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
    const updated: ProjectDocument = {
      ...existing,
      ...input.patch,
      updatedAt: new Date().toISOString(),
      version: existing.version + 1,
    };
    this.projects.set(input.projectId, updated);
    return { ok: true, project: structuredClone(updated), changedFields: Object.keys(input.patch) } as const;
  }

  async archiveProjectTransactional(input: { projectId: string; actorUid: string }) {
    const existing = this.projects.get(input.projectId);
    if (!existing) return { ok: false, code: 'NOT_FOUND', message: 'Not found' } as const;
    existing.status = 'ARCHIVED';
    existing.archivedAt = new Date().toISOString();
    existing.archivedBy = input.actorUid;
    return { ok: true, project: structuredClone(existing), alreadyArchived: false } as const;
  }

  async restoreProjectTransactional(input: { projectId: string }) {
    const existing = this.projects.get(input.projectId);
    if (!existing) return { ok: false, code: 'NOT_FOUND', message: 'Not found' } as const;
    existing.status = 'ACTIVE';
    return { ok: true, project: structuredClone(existing), alreadyActive: false } as const;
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
      createdAt: new Date().toISOString(),
    };
    this.revisions.set(rev.revisionId, rev);
    return { ok: true as const, revision: rev, project: p, prunedRevisionIds: [] as string[] };
  }

  async getRevisionById(revisionId: string) {
    return this.revisions.get(revisionId) ?? null;
  }

  async listRevisions() {
    return { items: [], nextCursor: null, hasMore: false, count: 0 };
  }

  async rollbackProjectTransactional() {
    return { ok: false, code: 'NOT_FOUND', message: 'Not implemented in VFS test stub' } as const;
  }

  async applyRevisionDeletionPolicy(_input: {
    projectId: string;
    ownerUid: string;
    policy: ProjectRevisionDeletionPolicy;
  }) {
    return { deletedCount: 0, retainedCount: 0 };
  }

  async countRevisionsForProject(): Promise<number> {
    return 0;
  }

  async recordProjectActivity(activity: ProjectActivityRecord): Promise<void> {
    this.activities.push(activity);
  }

  async listProjectActivity() {
    return [];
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
      if (f.storageKey === storageKey) count++;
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

class InMemoryVfsStorageAdapter implements VfsContentStorageAdapter {
  objects = new Map<string, { content: Buffer; mimeType: string }>();
  failNextPutOnCallNumber: number | null = null;
  putCallCount = 0;
  failNextDeleteOnce = false;

  async putObject(input: {
    projectId: string;
    storageKey: string;
    content: Buffer;
    mimeType: string;
    contentHash: string;
  }) {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    this.putCallCount += 1;
    if (
      this.failNextPutOnCallNumber !== null &&
      this.putCallCount === this.failNextPutOnCallNumber
    ) {
      this.failNextPutOnCallNumber = null;
      throw new Error('Simulated transient storage write failure');
    }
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
    if (this.failNextDeleteOnce) {
      this.failNextDeleteOnce = false;
      throw new Error('Simulated transient storage delete failure');
    }
    const existed = this.objects.delete(input.storageKey);
    return { deleted: existed };
  }

  async objectExists(input: { projectId: string; storageKey: string }): Promise<boolean> {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    return this.objects.has(input.storageKey);
  }

  async listProjectObjectKeys(projectId: string): Promise<string[]> {
    const prefix = `projects/${projectId}/vfs/`;
    return Array.from(this.objects.keys()).filter((k) => k.startsWith(prefix));
  }

  async getSignedDownloadUrl(input: { projectId: string; storageKey: string }) {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    return `https://storage.local.test/${input.storageKey}?expires=300`;
  }
}

// ---------------------------------------------------------------------------
// Test Harness Helpers
// ---------------------------------------------------------------------------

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

function createTestHarness() {
  const projectsStore = new InMemoryProjectsStore();
  const vfsStore = new InMemoryVfsStore();
  const storage = new InMemoryVfsStorageAdapter();

  const actors = new Map<string, ProjectActor>([
    [
      'token-owner',
      {
        uid: 'uid-owner-1',
        email: 'owner@oriv.test',
        name: 'Lead Engineer',
        systemRole: 'USER',
        accountStatus: 'ACTIVE',
      },
    ],
    [
      'token-other',
      {
        uid: 'uid-other-2',
        email: 'other@oriv.test',
        name: 'Other User',
        systemRole: 'USER',
        accountStatus: 'ACTIVE',
      },
    ],
    [
      'token-admin',
      {
        uid: 'uid-admin-1',
        email: 'admin@oriv.test',
        name: 'Platform Admin',
        systemRole: 'ADMIN',
        accountStatus: 'ACTIVE',
      },
    ],
    [
      'token-suspended',
      {
        uid: 'uid-suspended-1',
        email: 'suspended@oriv.test',
        name: 'Suspended User',
        systemRole: 'USER',
        accountStatus: 'SUSPENDED',
      },
    ],
  ]);

  const guardDeps: AuthGuardDependencies = {
    rateLimiter: new AuthRateLimiter({
      store: permissiveRateLimitStore,
      config: { ipMax: 500, uidMax: 500 },
    }),
    verifyIdToken: async (token) => {
      const actor = actors.get(token);
      if (!actor) {
        return { ok: false, code: 'INVALID_TOKEN' as const, message: 'Invalid token' };
      }
      return {
        ok: true,
        revocationChecked: false,
        decoded: {
          uid: actor.uid,
          email: actor.email ?? undefined,
          email_verified: true,
          name: actor.name ?? undefined,
          aud: 'analytical-portfolio-xqmt3',
          auth_time: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
          firebase: { identities: {}, sign_in_provider: 'password' },
          iat: Math.floor(Date.now() / 1000),
          iss: 'https://securetoken.google.com/analytical-portfolio-xqmt3',
          sub: actor.uid,
        },
      };
    },
  };

  const nowIso = new Date().toISOString();
  const makeProject = (
    projectId: string,
    ownerUid: string,
    status: ProjectStatus = 'ACTIVE'
  ): ProjectDocument => ({
    id: projectId,
    projectId,
    ownerUid,
    ownerId: ownerUid,
    ownerName: 'Engineer',
    workspaceId: null,
    name: `Project ${projectId}`,
    description: 'Embedded firmware test project',
    projectType: 'embedded-firmware',
    language: 'cpp',
    framework: 'arduino',
    board: TargetBoard.ARDUINO_UNO,
    templateId: ProjectTemplateId.ARDUINO_STARTER,
    status,
    visibility: ProjectVisibility.PRIVATE,
    tags: ['test'],
    files: [],
    circuitNodes: [],
    wires: [],
    provenance: null,
    operationKey: null,
    latestRevisionNumber: 0,
    revisionCount: 0,
    archivedAt: status === 'ARCHIVED' ? nowIso : null,
    archivedBy: status === 'ARCHIVED' ? ownerUid : null,
    createdAt: nowIso,
    updatedAt: nowIso,
    version: 1,
    isDemoData: false,
  });

  projectsStore.projects.set('proj_alpha_0001', makeProject('proj_alpha_0001', 'uid-owner-1'));
  projectsStore.projects.set('proj_beta_0002', makeProject('proj_beta_0002', 'uid-owner-1'));
  projectsStore.projects.set('proj_foreign_03', makeProject('proj_foreign_03', 'uid-other-2'));
  projectsStore.projects.set(
    'proj_archived_4',
    makeProject('proj_archived_4', 'uid-owner-1', 'ARCHIVED')
  );

  const deps: FilesystemRouteDependencies = {
    getProjectsStore: () => projectsStore,
    getVfsContext: () => ({ vfsStore, storage }),
    guardDeps,
    resolveActor: async (authUser) => {
      for (const actor of actors.values()) {
        if (actor.uid === authUser.uid) return actor;
      }
      return {
        uid: authUser.uid,
        email: authUser.email,
        name: authUser.name,
        systemRole: 'USER',
        accountStatus: 'ACTIVE',
      };
    },
  };

  return {
    projectsStore,
    vfsStore,
    storage,
    actors,
    deps,
    dirsRoute: createProjectDirectoriesRouteHandlers(deps),
    dirDetailRoute: createProjectDirectoryDetailRouteHandlers(deps),
    filesRoute: createProjectFilesRouteHandlers(deps),
    fileDetailRoute: createProjectFileDetailRouteHandlers(deps),
    contentRoute: createProjectFileContentRouteHandlers(deps),
    treeRoute: createProjectTreeRouteHandlers(deps),
    copyRoute: createProjectFilesystemCopyRouteHandlers(deps),
    moveRoute: createProjectFilesystemMoveRouteHandlers(deps),
    opRoute: createProjectFilesystemOperationRouteHandlers(deps),
    diffRoute: createProjectFilesystemDiffRouteHandlers(deps),
  };
}

function makeReq(
  url: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  token: string,
  body?: unknown,
  options?: { omitCsrf?: boolean }
): NextRequest {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    host: 'studio.oriv.test',
  };
  if (method !== 'GET' && !options?.omitCsrf) {
    headers.origin = 'https://studio.oriv.test';
    headers['x-requested-with'] = 'ori-v-studio';
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// ---------------------------------------------------------------------------
// 1. Path Security & Storage Confinement Tests
// ---------------------------------------------------------------------------

test('Path validation rejects traversal, encoded/double-encoded traversal, absolute paths, null bytes, and reserved names', () => {
  const traversalCases = [
    '../secret.cpp',
    '..\\secret.cpp',
    '..',
    '.',
    'a/b',
    'a\\b',
    '%2e%2e',
    '%2e%2e%2fpasswd',
    '%252e%252e%252fetc',
    'src%2fmain.cpp',
    'src%5cmain.cpp',
  ];
  for (const bad of traversalCases) {
    const res = validateEntryName(bad);
    assert.equal(res.ok, false, `Expected traversal rejection for "${bad}"`);
    assert.equal(res.code, 'PATH_TRAVERSAL_DETECTED');
  }

  const absoluteCases = ['/etc/passwd', '\\windows\\win.ini', 'C:\\Users\\file.txt', '//server/share'];
  for (const bad of absoluteCases) {
    const res = validateEntryName(bad);
    assert.equal(res.ok, false, `Expected absolute path rejection for "${bad}"`);
    assert.equal(res.code, 'ABSOLUTE_PATH_FORBIDDEN');
  }

  for (const bad of ['main.cpp\0.txt', 'main%00.ino']) {
    const res = validateEntryName(bad);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'NULL_BYTE_DETECTED');
  }

  for (const bad of ['CON', 'con.txt', 'NUL', 'COM1.h']) {
    const res = validateEntryName(bad);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'RESERVED_NAME_FORBIDDEN');
  }

  const validVirtual = validateVirtualPath('src/drivers/imu_sensor.cpp');
  assert.equal(validVirtual.ok, true);
  if (validVirtual.ok) {
    assert.deepEqual(validVirtual.segments, ['src', 'drivers', 'imu_sensor.cpp']);
  }

  const badVirtual = validateVirtualPath('/abs/path/main.cpp');
  assert.equal(badVirtual.ok, false);

  // Storage key confinement check
  const fileId = generateFileId();
  const revId = generateContentRevisionId();
  const key = buildVfsStorageKey('proj_alpha_0001', fileId, revId);
  assert.equal(key, `projects/proj_alpha_0001/vfs/${fileId}/${revId}`);
  const parsed = assertSafeVfsStorageKey(key, 'proj_alpha_0001');
  assert.equal(parsed.fileId, fileId);
  assert.throws(() => assertSafeVfsStorageKey(key, 'proj_beta_0002'), /Cross-project/);
  assert.throws(
    () => assertSafeVfsStorageKey('projects/proj_alpha_0001/vfs/../../evil', 'proj_alpha_0001'),
    /Unsafe/
  );
});

// ---------------------------------------------------------------------------
// 2. Directory Lifecycle, Hierarchy, Move & Circular Prevention
// ---------------------------------------------------------------------------

test('Directory CRUD supports nested hierarchy, rename, move, circular move prevention, and Unicode collision detection', async () => {
  const h = createTestHarness();
  const projectId = 'proj_alpha_0001';

  // Create root dir "src"
  const createSrc = await h.dirsRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/directories`, 'POST', 'token-owner', {
      name: 'src',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(createSrc.status, 201);
  assert.ok(createSrc.headers.get('cache-control')?.includes('no-store'));
  const srcDir = (await createSrc.json()).directory;
  assert.equal(srcDir.path, 'src');
  assert.equal(srcDir.isEmpty, true);

  // Duplicate sibling name (case-insensitive) blocked
  const dupSrc = await h.dirsRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/directories`, 'POST', 'token-owner', {
      name: 'SRC',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(dupSrc.status, 409);

  // Nested dir "src/drivers"
  const createDrivers = await h.dirsRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/directories`, 'POST', 'token-owner', {
      name: 'drivers',
      parentDirectoryId: srcDir.directoryId,
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(createDrivers.status, 201);
  const driversDir = (await createDrivers.json()).directory;
  assert.equal(driversDir.path, 'src/drivers');

  // Deeply nested "src/drivers/imu"
  const createImu = await h.dirsRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/directories`, 'POST', 'token-owner', {
      name: 'imu',
      parentDirectoryId: driversDir.directoryId,
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(createImu.status, 201);
  const imuDir = (await createImu.json()).directory;
  assert.equal(imuDir.path, 'src/drivers/imu');

  // Circular move: moving "src" into its descendant "imu" MUST be blocked (409)
  const circularRes = await h.dirDetailRoute.PATCH(
    makeReq(
      `https://studio.oriv.test/api/projects/${projectId}/directories/${srcDir.directoryId}`,
      'PATCH',
      'token-owner',
      { parentDirectoryId: imuDir.directoryId }
    ),
    { params: Promise.resolve({ id: projectId, directoryId: srcDir.directoryId }) }
  );
  assert.equal(circularRes.status, 409);
  assert.equal((await circularRes.json()).code, 'CIRCULAR_DIRECTORY_MOVE');

  // Rename "drivers" -> "hal"
  const renameRes = await h.dirDetailRoute.PATCH(
    makeReq(
      `https://studio.oriv.test/api/projects/${projectId}/directories/${driversDir.directoryId}`,
      'PATCH',
      'token-owner',
      { name: 'hal', expectedVersion: 1 }
    ),
    { params: Promise.resolve({ id: projectId, directoryId: driversDir.directoryId }) }
  );
  assert.equal(renameRes.status, 200);
  const renamed = (await renameRes.json()).directory;
  assert.equal(renamed.path, 'src/hal');
  assert.equal(renamed.version, 2);

  // Unicode NFC vs NFD collision prevention
  const createCafeNfc = await h.dirsRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/directories`, 'POST', 'token-owner', {
      name: 'caf\u00e9',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(createCafeNfc.status, 201);

  const createCafeNfd = await h.dirsRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/directories`, 'POST', 'token-owner', {
      name: 'cafe\u0301',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(createCafeNfd.status, 409);
  assert.equal((await createCafeNfd.json()).code, 'DUPLICATE_DIRECTORY_NAME');
});

// ---------------------------------------------------------------------------
// 3. File Lifecycle, Extensible Types, Binary Policy, Content & Concurrency
// ---------------------------------------------------------------------------

test('File engine handles all core types, extensible registry, binary policy, SHA-256 tamper detection, quotas, and version conflicts', async () => {
  const h = createTestHarness();
  const projectId = 'proj_alpha_0001';

  // Verify extensible file registry covers core types + custom registration
  const coreExts = ['html', 'css', 'js', 'ts', 'tsx', 'jsx', 'json', 'md', 'txt', 'c', 'cpp', 'h', 'ino', 'yaml', 'xml', 'svg'];
  for (const ext of coreExts) {
    const resolved = resolveFileType(`sample.${ext}`);
    assert.equal(resolved.ok, true, `Expected support for .${ext}`);
  }
  registerFileType({ extension: 'glsl', category: 'script', mimeType: 'text/plain', isBinary: false });
  const customType = resolveFileType('shader.glsl');
  assert.equal(customType.ok, true);
  if (customType.ok) assert.equal(customType.category, 'script');

  // Disallowed executable rejected
  const badExe = await h.filesRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/files`, 'POST', 'token-owner', {
      name: 'payload.exe',
      content: 'MZ',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(badExe.status, 400);
  assert.equal((await badExe.json()).code, 'DISALLOWED_FILE_TYPE');

  // NUL byte inside text file rejected
  const nulText = await h.filesRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/files`, 'POST', 'token-owner', {
      name: 'blink.ino',
      content: 'void setup() {\0}',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(nulText.status, 400);
  assert.equal((await nulText.json()).code, 'BINARY_DATA_IN_TEXT_FILE');

  // Create firmware text file
  const createIno = await h.filesRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/files`, 'POST', 'token-owner', {
      name: 'blink.ino',
      content: 'void setup() {}\nvoid loop() {}\n',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(createIno.status, 201);
  const inoFile = (await createIno.json()).file;
  assert.equal(inoFile.version, 1);
  assert.equal(inoFile.contentHash, computeSha256Hex('void setup() {}\nvoid loop() {}\n'));

  // Create binary PNG file with valid base64
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const createPng = await h.filesRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/files`, 'POST', 'token-owner', {
      name: 'logo.png',
      content: pngBytes.toString('base64'),
      contentEncoding: 'base64',
      isBinary: true,
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(createPng.status, 201);
  const pngFile = (await createPng.json()).file;
  assert.equal(pngFile.isBinary, true);
  assert.equal(pngFile.size, pngBytes.byteLength);

  // Read content verifies SHA-256 and returns signed URL when requested
  const readIno = await h.contentRoute.GET(
    makeReq(
      `https://studio.oriv.test/api/projects/${projectId}/files/${inoFile.fileId}/content?signedUrl=true`,
      'GET',
      'token-owner'
    ),
    { params: Promise.resolve({ id: projectId, fileId: inoFile.fileId }) }
  );
  assert.equal(readIno.status, 200);
  const readBody = await readIno.json();
  assert.equal(readBody.integrityVerified, true);
  assert.equal(readBody.content, 'void setup() {}\nvoid loop() {}\n');
  assert.ok(readBody.signedDownloadUrl.includes(inoFile.storageKey));

  // Update content atomically & clean up superseded storage key
  const oldKey = inoFile.storageKey;
  const updateRes = await h.contentRoute.PUT(
    makeReq(
      `https://studio.oriv.test/api/projects/${projectId}/files/${inoFile.fileId}/content`,
      'PUT',
      'token-owner',
      {
        content: 'void setup() { pinMode(13, OUTPUT); }\nvoid loop() {}\n',
        expectedVersion: 1,
      }
    ),
    { params: Promise.resolve({ id: projectId, fileId: inoFile.fileId }) }
  );
  assert.equal(updateRes.status, 200);
  const updatedBody = await updateRes.json();
  assert.equal(updatedBody.file.version, 2);
  assert.equal(updatedBody.cleanedUpSupersededKey, true);
  assert.equal(h.storage.objects.has(oldKey), false);

  // Concurrent write conflict with stale expectedVersion -> 409
  const staleRes = await h.contentRoute.PUT(
    makeReq(
      `https://studio.oriv.test/api/projects/${projectId}/files/${inoFile.fileId}/content`,
      'PUT',
      'token-owner',
      {
        content: '// stale overwrite attempt',
        expectedVersion: 1,
      }
    ),
    { params: Promise.resolve({ id: projectId, fileId: inoFile.fileId }) }
  );
  assert.equal(staleRes.status, 409);
  const staleJson = await staleRes.json();
  assert.equal(staleJson.code, 'FILE_VERSION_CONFLICT');
  assert.equal(staleJson.currentVersion, 2);

  // Tamper stored bytes directly and verify SHA-256 mismatch is caught on read!
  const latestKey = updatedBody.file.storageKey;
  h.storage.objects.set(latestKey, {
    content: Buffer.from('CORRUPTED_BYTES', 'utf8'),
    mimeType: 'text/x-arduino',
  });
  const tamperedRead = await h.contentRoute.GET(
    makeReq(
      `https://studio.oriv.test/api/projects/${projectId}/files/${inoFile.fileId}/content`,
      'GET',
      'token-owner'
    ),
    { params: Promise.resolve({ id: projectId, fileId: inoFile.fileId }) }
  );
  assert.equal(tamperedRead.status, 500);
  assert.equal((await tamperedRead.json()).code, 'FILE_INTEGRITY_MISMATCH');

  // File size limit & project storage quota enforcement
  const smallQuotaFilesRoute = createProjectFilesRouteHandlers({
    ...h.deps,
    config: { maxTextFileBytes: 64, maxProjectQuotaBytes: 120 },
  });
  const tooLargeRes = await smallQuotaFilesRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/files`, 'POST', 'token-owner', {
      name: 'huge.txt',
      content: 'x'.repeat(100),
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(tooLargeRes.status, 413);
  assert.equal((await tooLargeRes.json()).code, 'FILE_TOO_LARGE');

  const quotaRes = await smallQuotaFilesRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${projectId}/files`, 'POST', 'token-owner', {
      name: 'quota_break.txt',
      content: 'y'.repeat(60),
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(quotaRes.status, 413);
  assert.equal((await quotaRes.json()).code, 'PROJECT_STORAGE_QUOTA_EXCEEDED');
});

// ---------------------------------------------------------------------------
// 4. Security: Project Isolation, RBAC, Immutable Fields, CSRF & Archived Guard
// ---------------------------------------------------------------------------

test('Security blocks unauthorized users, cross-project access, UID/storageKey spoofing, admin writes, suspended accounts, and archived edits', async () => {
  const h = createTestHarness();

  // Owner creates file in proj_alpha_0001
  const created = await h.filesRoute.POST(
    makeReq('https://studio.oriv.test/api/projects/proj_alpha_0001/files', 'POST', 'token-owner', {
      name: 'secret.cpp',
      content: 'const int PIN = 4;',
    }),
    { params: Promise.resolve({ id: 'proj_alpha_0001' }) }
  );
  assert.equal(created.status, 201);
  const file = (await created.json()).file;

  // Unrelated user cannot read or write
  const otherRead = await h.contentRoute.GET(
    makeReq(
      `https://studio.oriv.test/api/projects/proj_alpha_0001/files/${file.fileId}/content`,
      'GET',
      'token-other'
    ),
    { params: Promise.resolve({ id: 'proj_alpha_0001', fileId: file.fileId }) }
  );
  assert.equal(otherRead.status, 403);

  // ADMIN can inspect (read-only) but CANNOT mutate
  const adminRead = await h.contentRoute.GET(
    makeReq(
      `https://studio.oriv.test/api/projects/proj_alpha_0001/files/${file.fileId}/content`,
      'GET',
      'token-admin'
    ),
    { params: Promise.resolve({ id: 'proj_alpha_0001', fileId: file.fileId }) }
  );
  assert.equal(adminRead.status, 200);

  const adminWrite = await h.contentRoute.PUT(
    makeReq(
      `https://studio.oriv.test/api/projects/proj_alpha_0001/files/${file.fileId}/content`,
      'PUT',
      'token-admin',
      { content: '// admin overwrite' }
    ),
    { params: Promise.resolve({ id: 'proj_alpha_0001', fileId: file.fileId }) }
  );
  assert.equal(adminWrite.status, 403);

  // Cross-project file access: requesting alpha's fileId under beta's URL returns 404
  const crossProject = await h.fileDetailRoute.GET(
    makeReq(
      `https://studio.oriv.test/api/projects/proj_beta_0002/files/${file.fileId}`,
      'GET',
      'token-owner'
    ),
    { params: Promise.resolve({ id: 'proj_beta_0002', fileId: file.fileId }) }
  );
  assert.equal(crossProject.status, 404);

  // UID & storageKey spoofing rejected (403)
  const spoofRes = await h.filesRoute.POST(
    makeReq('https://studio.oriv.test/api/projects/proj_alpha_0001/files', 'POST', 'token-owner', {
      name: 'spoof.ts',
      ownerUid: 'uid-other-2',
      storageKey: 'projects/proj_foreign_03/vfs/file_0000000000000000/crev_0000000000000000',
    }),
    { params: Promise.resolve({ id: 'proj_alpha_0001' }) }
  );
  assert.equal(spoofRes.status, 403);
  assert.equal((await spoofRes.json()).code, 'IMMUTABLE_FIELD_FORBIDDEN');

  // Suspended account rejected
  const suspendedRes = await h.filesRoute.GET(
    makeReq('https://studio.oriv.test/api/projects/proj_alpha_0001/files', 'GET', 'token-suspended'),
    { params: Promise.resolve({ id: 'proj_alpha_0001' }) }
  );
  assert.equal(suspendedRes.status, 403);

  // Archived project blocks mutations (409 PROJECT_ARCHIVED)
  const archivedWrite = await h.filesRoute.POST(
    makeReq('https://studio.oriv.test/api/projects/proj_archived_4/files', 'POST', 'token-owner', {
      name: 'new.txt',
      content: 'hello',
    }),
    { params: Promise.resolve({ id: 'proj_archived_4' }) }
  );
  assert.equal(archivedWrite.status, 409);
  assert.equal((await archivedWrite.json()).code, 'PROJECT_ARCHIVED');

  // Missing CSRF headers on mutation rejected (403)
  const noCsrf = await h.filesRoute.POST(
    makeReq(
      'https://studio.oriv.test/api/projects/proj_alpha_0001/files',
      'POST',
      'token-owner',
      { name: 'csrf.txt', content: 'test' },
      { omitCsrf: true }
    ),
    { params: Promise.resolve({ id: 'proj_alpha_0001' }) }
  );
  assert.equal(noCsrf.status, 403);
});

// ---------------------------------------------------------------------------
// 5. File Tree Generation: Ordering, Lazy Depth, Hidden Filter, Pagination, Cycles
// ---------------------------------------------------------------------------

test('File tree enforces deterministic ordering, depth limits, empty dir flags, hidden filter, pagination, and cycle protection', async () => {
  const h = createTestHarness();
  const pid = 'proj_alpha_0001';

  const makeDir = async (name: string, parentDirectoryId?: string) => {
    const r = await h.dirsRoute.POST(
      makeReq(`https://studio.oriv.test/api/projects/${pid}/directories`, 'POST', 'token-owner', {
        name,
        ...(parentDirectoryId ? { parentDirectoryId } : {}),
      }),
      { params: Promise.resolve({ id: pid }) }
    );
    return (await r.json()).directory;
  };

  const makeFile = async (name: string, directoryId?: string, content = '// ok') => {
    const r = await h.filesRoute.POST(
      makeReq(`https://studio.oriv.test/api/projects/${pid}/files`, 'POST', 'token-owner', {
        name,
        content,
        ...(directoryId ? { directoryId } : {}),
      }),
      { params: Promise.resolve({ id: pid }) }
    );
    return (await r.json()).file;
  };

  const dirZ = await makeDir('zeta');
  const dirA = await makeDir('alpha');
  const dirSub = await makeDir('nested', dirA.directoryId);
  await makeFile('deep.cpp', dirSub.directoryId);
  await makeFile('readme.md');
  await makeFile('.env', undefined, 'PORT=3000');

  // Full tree: directories first (alpha, zeta), then files (.env, readme.md)
  const fullRes = await h.treeRoute.GET(
    makeReq(`https://studio.oriv.test/api/projects/${pid}/tree`, 'GET', 'token-owner'),
    { params: Promise.resolve({ id: pid }) }
  );
  assert.equal(fullRes.status, 200);
  const full = await fullRes.json();
  assert.deepEqual(
    full.nodes.map((n: { name: string }) => n.name),
    ['alpha', 'zeta', '.env', 'readme.md']
  );
  assert.equal(full.nodes[0].isEmpty, false);
  assert.equal(full.nodes[1].isEmpty, true);
  assert.equal(full.nodes[0].children[0].name, 'nested');
  assert.equal(full.nodes[0].children[0].children[0].path, 'alpha/nested/deep.cpp');

  // Hidden files excluded when includeHidden=false
  const noHiddenRes = await h.treeRoute.GET(
    makeReq(
      `https://studio.oriv.test/api/projects/${pid}/tree?includeHidden=false`,
      'GET',
      'token-owner'
    ),
    { params: Promise.resolve({ id: pid }) }
  );
  const noHidden = await noHiddenRes.json();
  assert.deepEqual(
    noHidden.nodes.map((n: { name: string }) => n.name),
    ['alpha', 'zeta', 'readme.md']
  );

  // Lazy single-level depth limit (maxDepth=1)
  const lazyRes = await h.treeRoute.GET(
    makeReq(`https://studio.oriv.test/api/projects/${pid}/tree?maxDepth=1`, 'GET', 'token-owner'),
    { params: Promise.resolve({ id: pid }) }
  );
  const lazy = await lazyRes.json();
  assert.equal(lazy.nodes[0].truncated, true);
  assert.equal(lazy.nodes[0].children.length, 0);
  assert.equal(lazy.stats.truncatedBranches, 1);

  // Pagination (limit=2)
  const page1Res = await h.treeRoute.GET(
    makeReq(`https://studio.oriv.test/api/projects/${pid}/tree?limit=2`, 'GET', 'token-owner'),
    { params: Promise.resolve({ id: pid }) }
  );
  const page1 = await page1Res.json();
  assert.equal(page1.nodes.length, 2);
  assert.equal(page1.pagination.hasMore, true);

  const page2Res = await h.treeRoute.GET(
    makeReq(
      `https://studio.oriv.test/api/projects/${pid}/tree?limit=2&cursor=${encodeURIComponent(page1.pagination.nextCursor)}`,
      'GET',
      'token-owner'
    ),
    { params: Promise.resolve({ id: pid }) }
  );
  const page2 = await page2Res.json();
  assert.equal(page2.nodes.length, 2);
  assert.equal(page2.pagination.hasMore, false);

  // Cycle protection: inject corrupted parent loop directly in store and verify tree finishes cleanly
  const corruptedA = h.vfsStore.directories.get(dirZ.directoryId)!;
  corruptedA.parentDirectoryId = dirZ.directoryId; // self-cycle
  const cycleRes = await h.treeRoute.GET(
    makeReq(`https://studio.oriv.test/api/projects/${pid}/tree`, 'GET', 'token-owner'),
    { params: Promise.resolve({ id: pid }) }
  );
  assert.equal(cycleRes.status, 200);
  const cycleBody = await cycleRes.json();
  assert.ok(cycleBody.stats.cyclesDetected >= 1);
});

// ---------------------------------------------------------------------------
// 6. Copy & Move: Recursive Copy, Cross-Project Authz, Idempotency & Retry
// ---------------------------------------------------------------------------

test('Copy & Move support recursive copy, authorized cross-project copy, unauthorized block, idempotency, and partial-failure retry recovery', async () => {
  const h = createTestHarness();
  const srcPid = 'proj_alpha_0001';
  const tgtPid = 'proj_beta_0002';

  // Build source tree: lib/sensors/temp.cpp & lib/sensors/temp.h
  const libDir = (
    await (
      await h.dirsRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${srcPid}/directories`, 'POST', 'token-owner', {
          name: 'lib',
        }),
        { params: Promise.resolve({ id: srcPid }) }
      )
    ).json()
  ).directory;
  const sensorsDir = (
    await (
      await h.dirsRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${srcPid}/directories`, 'POST', 'token-owner', {
          name: 'sensors',
          parentDirectoryId: libDir.directoryId,
        }),
        { params: Promise.resolve({ id: srcPid }) }
      )
    ).json()
  ).directory;

  const tempCpp = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${srcPid}/files`, 'POST', 'token-owner', {
          name: 'temp.cpp',
          directoryId: sensorsDir.directoryId,
          content: 'float readTemp() { return 24.5f; }',
        }),
        { params: Promise.resolve({ id: srcPid }) }
      )
    ).json()
  ).file;
  const tempH = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${srcPid}/files`, 'POST', 'token-owner', {
          name: 'temp.h',
          directoryId: sensorsDir.directoryId,
          content: '#pragma once\nfloat readTemp();',
        }),
        { params: Promise.resolve({ id: srcPid }) }
      )
    ).json()
  ).file;

  // Unauthorized cross-project copy into foreign project MUST fail (403)
  const unauthCopy = await h.copyRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${srcPid}/filesystem/copy`, 'POST', 'token-owner', {
      kind: 'directory',
      sourceId: libDir.directoryId,
      targetProjectId: 'proj_foreign_03',
    }),
    { params: Promise.resolve({ id: srcPid }) }
  );
  assert.equal(unauthCopy.status, 403);

  // Authorized cross-project recursive copy with simulated failure on 2nd file write
  h.storage.putCallCount = 0;
  h.storage.failNextPutOnCallNumber = 2;
  const partialRes = await h.copyRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${srcPid}/filesystem/copy`, 'POST', 'token-owner', {
      kind: 'directory',
      sourceId: libDir.directoryId,
      targetProjectId: tgtPid,
      idempotencyKey: 'copy-lib-v1',
    }),
    { params: Promise.resolve({ id: srcPid }) }
  );
  assert.equal(partialRes.status, 202);
  const partialBody = await partialRes.json();
  assert.equal(partialBody.operation.status, 'PARTIAL_FAILURE');
  assert.equal(partialBody.operation.copiedFilesCount, 1);
  assert.equal(partialBody.operation.failedItems.length, 1);

  // Inspect operation status endpoint
  const opStatusRes = await h.opRoute.GET(
    makeReq(
      `https://studio.oriv.test/api/projects/${srcPid}/filesystem/operations/${partialBody.operation.operationId}`,
      'GET',
      'token-owner'
    ),
    {
      params: Promise.resolve({
        id: srcPid,
        operationId: partialBody.operation.operationId,
      }),
    }
  );
  assert.equal(opStatusRes.status, 200);
  assert.equal((await opStatusRes.json()).operation.status, 'PARTIAL_FAILURE');

  // Retry via retryOperationId -> completes remaining file without duplicating dirs/files
  const retryRes = await h.copyRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${srcPid}/filesystem/copy`, 'POST', 'token-owner', {
      kind: 'directory',
      sourceId: libDir.directoryId,
      targetProjectId: tgtPid,
      retryOperationId: partialBody.operation.operationId,
    }),
    { params: Promise.resolve({ id: srcPid }) }
  );
  assert.equal(retryRes.status, 201);
  const retryBody = await retryRes.json();
  assert.equal(retryBody.operation.status, 'COMPLETED');
  assert.equal(retryBody.operation.copiedDirectoriesCount, 2);
  assert.equal(retryBody.operation.copiedFilesCount, 2);
  assert.equal(Object.keys(retryBody.operation.verifiedFileHashes).length, 2);

  // Verify independent IDs and independent storageKeys (mutating source does not affect copy)
  const targetFiles = await h.vfsStore.listFilesByProject(tgtPid);
  assert.equal(targetFiles.length, 2);
  for (const tf of targetFiles) {
    assert.notEqual(tf.fileId, tempCpp.fileId);
    assert.notEqual(tf.fileId, tempH.fileId);
    assert.notEqual(tf.storageKey, tempCpp.storageKey);
    assert.notEqual(tf.storageKey, tempH.storageKey);
    assert.ok(tf.storageKey.startsWith(`projects/${tgtPid}/vfs/`));
  }

  // Idempotency replay returns 200 without creating duplicate files
  const replayRes = await h.copyRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${srcPid}/filesystem/copy`, 'POST', 'token-owner', {
      kind: 'directory',
      sourceId: libDir.directoryId,
      targetProjectId: tgtPid,
      idempotencyKey: 'copy-lib-v1',
    }),
    { params: Promise.resolve({ id: srcPid }) }
  );
  assert.equal(replayRes.status, 200);
  assert.equal((await replayRes.json()).idempotentReplay, true);
  assert.equal((await h.vfsStore.listFilesByProject(tgtPid)).length, 2);

  // Safe move via /filesystem/move
  const moveRes = await h.moveRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${srcPid}/filesystem/move`, 'POST', 'token-owner', {
      kind: 'file',
      sourceId: tempH.fileId,
      targetDirectoryId: libDir.directoryId,
      newName: 'sensor_temp.h',
    }),
    { params: Promise.resolve({ id: srcPid }) }
  );
  assert.equal(moveRes.status, 200);
  const moved = await moveRes.json();
  assert.equal(moved.path, 'lib/sensor_temp.h');
});

// ---------------------------------------------------------------------------
// 7. Module H: Project Duplication & Forking File Copy Integration
// ---------------------------------------------------------------------------

test('Project duplication and forking deep-copy VFS directories & file contents with SHA-256 verification and partial-failure retry', async () => {
  const h = createTestHarness();
  const owner = h.actors.get('token-owner')!;
  const srcPid = 'proj_alpha_0001';

  // Populate source project VFS
  const srcDir = (
    await (
      await h.dirsRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${srcPid}/directories`, 'POST', 'token-owner', {
          name: 'firmware',
        }),
        { params: Promise.resolve({ id: srcPid }) }
      )
    ).json()
  ).directory;

  const mainCpp = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${srcPid}/files`, 'POST', 'token-owner', {
          name: 'main.cpp',
          directoryId: srcDir.directoryId,
          content: '#include <Arduino.h>\nvoid setup(){}\nvoid loop(){}\n',
        }),
        { params: Promise.resolve({ id: srcPid }) }
      )
    ).json()
  ).file;

  const cfgJson = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${srcPid}/files`, 'POST', 'token-owner', {
          name: 'pins.json',
          content: JSON.stringify({ ledPin: 13 }),
        }),
        { params: Promise.resolve({ id: srcPid }) }
      )
    ).json()
  ).file;

  const vfsContext = { vfsStore: h.vfsStore, storage: h.storage };

  // Inject transient failure on 2nd file during duplication -> must fail cleanly & support idempotent retry
  h.storage.putCallCount = 0;
  h.storage.failNextPutOnCallNumber = 2;
  const firstDup = await duplicateProject(
    h.projectsStore,
    owner,
    srcPid,
    { name: 'Alpha Deep Copy', idempotencyKey: 'dup-vfs-01' },
    { vfsContext }
  );
  assert.equal(firstDup.ok, false);
  if (!firstDup.ok) {
    assert.equal(firstDup.code, 'VFS_PROJECT_COPY_PARTIAL_FAILURE');
    assert.ok(firstDup.vfsOperationId);
  }

  // Retry with same idempotencyKey -> resumes from checkpoint & completes cleanly!
  const retryDup = await duplicateProject(
    h.projectsStore,
    owner,
    srcPid,
    { name: 'Alpha Deep Copy', idempotencyKey: 'dup-vfs-01' },
    { vfsContext }
  );
  assert.equal(retryDup.ok, true);
  if (retryDup.ok) {
    assert.equal(retryDup.project.provenance?.copiedMetadataOnly, false);
    assert.equal(retryDup.project.provenance?.fileCopyBoundary, 'VFS_DEEP_COPY_PHASE_05');
    assert.equal(retryDup.project.provenance?.copiedDirectoriesCount, 1);
    assert.equal(retryDup.project.provenance?.copiedFilesCount, 2);
    assert.equal(retryDup.project.provenance?.verifiedFileHashes, true);

    const dupDirs = await h.vfsStore.listDirectoriesByProject(retryDup.project.projectId);
    const dupFiles = await h.vfsStore.listFilesByProject(retryDup.project.projectId);
    assert.equal(dupDirs.length, 1);
    assert.equal(dupFiles.length, 2);
    assert.equal(dupDirs[0]!.ownerUid, owner.uid);
    const copiedMain = dupFiles.find((f) => f.name === 'main.cpp')!;
    assert.equal(copiedMain.contentHash, mainCpp.contentHash);
    assert.notEqual(copiedMain.storageKey, mainCpp.storageKey);
    assert.equal(copiedMain.directoryId, dupDirs[0]!.directoryId);
  }

  // Fork project with full VFS deep copy
  const forkRes = await forkProject(
    h.projectsStore,
    owner,
    srcPid,
    { name: 'Alpha Fork VFS', forkNote: 'Testing Phase 05 deep fork' },
    { vfsContext }
  );
  assert.equal(forkRes.ok, true);
  if (forkRes.ok) {
    assert.equal(forkRes.project.provenance?.kind, 'FORK');
    assert.equal(forkRes.project.provenance?.fileCopyBoundary, 'VFS_DEEP_COPY_PHASE_05');
    assert.equal(forkRes.project.provenance?.copiedFilesCount, 2);
    assert.equal(forkRes.project.provenance?.verifiedFileHashes, true);

    // Deleting the forked project with VFS context cleans up its VFS files & storage objects
    const delRes = await orchestrateProjectDeletion(h.projectsStore, owner, {
      projectId: forkRes.project.projectId,
      vfsContext,
    });
    assert.equal(delRes.ok, true);
    if (delRes.ok) {
      assert.equal(delRes.job.status, 'COMPLETED');
      assert.equal(delRes.job.deletedVfsFilesCount, 2);
      assert.equal(delRes.job.deletedVfsDirectoriesCount, 1);
    }
    assert.equal((await h.vfsStore.listFilesByProject(forkRes.project.projectId)).length, 0);
    // Source project files are 100% untouched!
    assert.equal((await h.vfsStore.listFilesByProject(srcPid)).length, 2);
    assert.ok(h.storage.objects.has(cfgJson.storageKey));
  }
});

// ---------------------------------------------------------------------------
// 8. Diff Engine: Added/Removed/Modified, Identical, Size Limit & Binary Hash
// ---------------------------------------------------------------------------

test('Diff engine accurately diffs text lines, handles identical content, enforces max size, and compares binaries by SHA-256 hash', async () => {
  const h = createTestHarness();
  const pid = 'proj_alpha_0001';

  const fileA = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${pid}/files`, 'POST', 'token-owner', {
          name: 'v1.cpp',
          content: 'int a = 1;\nint b = 2;\nint c = 3;\nint obsolete = 9;',
        }),
        { params: Promise.resolve({ id: pid }) }
      )
    ).json()
  ).file;

  const fileB = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${pid}/files`, 'POST', 'token-owner', {
          name: 'v2.cpp',
          content: 'int a = 1;\nint b = 20;\nint c = 3;\nint added = 42;\nint extra = 99;',
        }),
        { params: Promise.resolve({ id: pid }) }
      )
    ).json()
  ).file;

  const diffRes = await h.diffRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${pid}/filesystem/diff`, 'POST', 'token-owner', {
      sourceFileId: fileA.fileId,
      targetFileId: fileB.fileId,
    }),
    { params: Promise.resolve({ id: pid }) }
  );
  assert.equal(diffRes.status, 200);
  const diff = (await diffRes.json()).diff;
  assert.equal(diff.identical, false);
  assert.equal(diff.isBinaryComparison, false);
  assert.equal(diff.summary.unchanged, 2);
  assert.ok(diff.modifiedLines.some((m: { before: string; after: string }) => m.before === 'int b = 2;' && m.after === 'int b = 20;'));
  assert.ok(diff.addedLines.length >= 1);

  // Identical comparison
  const identicalRes = await h.diffRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${pid}/filesystem/diff`, 'POST', 'token-owner', {
      sourceFileId: fileA.fileId,
      targetFileId: fileA.fileId,
    }),
    { params: Promise.resolve({ id: pid }) }
  );
  assert.equal((await identicalRes.json()).diff.identical, true);

  // Size limit enforcement
  const smallDiffRoute = createProjectFilesystemDiffRouteHandlers({
    ...h.deps,
    config: { maxDiffBytes: 20 },
  });
  const tooLargeDiff = await smallDiffRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${pid}/filesystem/diff`, 'POST', 'token-owner', {
      sourceFileId: fileA.fileId,
      targetFileId: fileB.fileId,
    }),
    { params: Promise.resolve({ id: pid }) }
  );
  assert.equal(tooLargeDiff.status, 413);
  assert.equal((await tooLargeDiff.json()).code, 'DIFF_FILE_TOO_LARGE');

  // Binary hash comparison
  const bin1 = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${pid}/files`, 'POST', 'token-owner', {
          name: 'a.bin',
          content: Buffer.from([1, 2, 3, 4]).toString('base64'),
          contentEncoding: 'base64',
          isBinary: true,
        }),
        { params: Promise.resolve({ id: pid }) }
      )
    ).json()
  ).file;
  const bin2 = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${pid}/files`, 'POST', 'token-owner', {
          name: 'b.bin',
          content: Buffer.from([1, 2, 3, 5]).toString('base64'),
          contentEncoding: 'base64',
          isBinary: true,
        }),
        { params: Promise.resolve({ id: pid }) }
      )
    ).json()
  ).file;

  const binDiffRes = await h.diffRoute.POST(
    makeReq(`https://studio.oriv.test/api/projects/${pid}/filesystem/diff`, 'POST', 'token-owner', {
      sourceFileId: bin1.fileId,
      targetFileId: bin2.fileId,
    }),
    { params: Promise.resolve({ id: pid }) }
  );
  const binDiff = (await binDiffRes.json()).diff;
  assert.equal(binDiff.isBinaryComparison, true);
  assert.equal(binDiff.identical, false);
  assert.notEqual(binDiff.source.contentHash, binDiff.target.contentHash);
});

// ---------------------------------------------------------------------------
// 9. Safe Deletion: Recursive Cleanup, Shared Reference Guard, Orphans & Retry
// ---------------------------------------------------------------------------

test('Deletion safely cleans up subtrees, preserves shared storage keys, detects orphans, and recovers from partial failures', async () => {
  const h = createTestHarness();
  const pid = 'proj_alpha_0001';

  const dir = (
    await (
      await h.dirsRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${pid}/directories`, 'POST', 'token-owner', {
          name: 'pkg',
        }),
        { params: Promise.resolve({ id: pid }) }
      )
    ).json()
  ).directory;

  const f1 = (
    await (
      await h.filesRoute.POST(
        makeReq(`https://studio.oriv.test/api/projects/${pid}/files`, 'POST', 'token-owner', {
          name: 'one.cpp',
          directoryId: dir.directoryId,
          content: 'int one = 1;',
        }),
        { params: Promise.resolve({ id: pid }) }
      )
    ).json()
  ).file;

  // Non-empty directory deletion without recursive: true -> 409 DIRECTORY_NOT_EMPTY
  const blockedNonEmpty = await h.dirDetailRoute.DELETE(
    makeReq(
      `https://studio.oriv.test/api/projects/${pid}/directories/${dir.directoryId}`,
      'DELETE',
      'token-owner',
      { recursive: false }
    ),
    { params: Promise.resolve({ id: pid, directoryId: dir.directoryId }) }
  );
  assert.equal(blockedNonEmpty.status, 409);
  assert.equal((await blockedNonEmpty.json()).code, 'DIRECTORY_NOT_EMPTY');

  // Shared storage reference guard: add a second file document pointing to f1's storageKey
  const sharedDoc: VfsFileDocument = {
    ...f1,
    fileId: generateFileId(),
    directoryId: null,
    name: 'shared_ref.cpp',
    normalizedName: 'shared_ref.cpp',
  };
  await h.vfsStore.createFile(sharedDoc);

  // Inject an orphaned storage object under this project
  const orphanKey = buildVfsStorageKey(pid, generateFileId(), generateContentRevisionId());
  h.storage.objects.set(orphanKey, { content: Buffer.from('orphan'), mimeType: 'text/plain' });

  // Delete directory recursively -> metadata deleted, shared storage key PRESERVED, orphan DETECTED!
  const recDel = await h.dirDetailRoute.DELETE(
    makeReq(
      `https://studio.oriv.test/api/projects/${pid}/directories/${dir.directoryId}`,
      'DELETE',
      'token-owner',
      { recursive: true }
    ),
    { params: Promise.resolve({ id: pid, directoryId: dir.directoryId }) }
  );
  assert.equal(recDel.status, 200);
  const recDelBody = await recDel.json();
  assert.equal(recDelBody.deleted, true);
  assert.deepEqual(recDelBody.job.preservedStorageKeys, [f1.storageKey]);
  assert.equal(h.storage.objects.has(f1.storageKey), true); // shared object NOT deleted!
  assert.ok(recDelBody.job.orphanedStorageKeys.includes(orphanKey));

  // Verify standalone orphan detection helper
  const detectedOrphans = await detectOrphanedStorageKeys(h.vfsStore, h.storage, pid);
  assert.deepEqual(detectedOrphans, [orphanKey]);

  // Partial failure & retry on file deletion: delete sharedDoc with transient delete failure
  h.storage.failNextDeleteOnce = true;
  const partialDel = await h.fileDetailRoute.DELETE(
    makeReq(
      `https://studio.oriv.test/api/projects/${pid}/files/${sharedDoc.fileId}`,
      'DELETE',
      'token-owner'
    ),
    { params: Promise.resolve({ id: pid, fileId: sharedDoc.fileId }) }
  );
  assert.equal(partialDel.status, 202);
  const partialDelBody = await partialDel.json();
  assert.equal(partialDelBody.job.status, 'PARTIAL_FAILURE');

  // Retry via retryJobId -> deletes now-unreferenced storage key & completes
  const retryDel = await h.fileDetailRoute.DELETE(
    makeReq(
      `https://studio.oriv.test/api/projects/${pid}/files/${sharedDoc.fileId}`,
      'DELETE',
      'token-owner',
      { retryJobId: partialDelBody.job.jobId }
    ),
    { params: Promise.resolve({ id: pid, fileId: sharedDoc.fileId }) }
  );
  assert.equal(retryDel.status, 200);
  const retryDelBody = await retryDel.json();
  assert.equal(retryDelBody.job.status, 'COMPLETED');
  assert.deepEqual(retryDelBody.job.deletedStorageKeys, [f1.storageKey]);
  assert.equal(h.storage.objects.has(f1.storageKey), false);

  // Idempotent replay returns 200 with idempotentReplay: true
  const replayDel = await h.fileDetailRoute.DELETE(
    makeReq(
      `https://studio.oriv.test/api/projects/${pid}/files/${sharedDoc.fileId}`,
      'DELETE',
      'token-owner'
    ),
    { params: Promise.resolve({ id: pid, fileId: sharedDoc.fileId }) }
  );
  assert.equal(replayDel.status, 200);
  assert.equal((await replayDel.json()).idempotentReplay, true);
});

// ---------------------------------------------------------------------------
// 10. Non-Mocked Runtime, Schema, Rules & Indexes Integrity Verification
// ---------------------------------------------------------------------------

test('Local schema, Firestore rules, Storage rules, indexes, and fail-closed production route behavior are intact (non-mocked)', async () => {
  const root = process.cwd();

  const blueprint = JSON.parse(
    fs.readFileSync(path.join(root, 'firebase-blueprint.json'), 'utf8')
  );
  for (const entity of ['ProjectDirectory', 'ProjectFile', 'FilesystemOperation', 'FilesystemDeletionJob']) {
    assert.ok(blueprint.entities[entity], `Missing blueprint entity: ${entity}`);
  }
  for (const colPath of [
    '/projectDirectories/{directoryId}',
    '/projectFiles/{fileId}',
    '/filesystemOperations/{operationId}',
    '/filesystemDeletionJobs/{jobId}',
  ]) {
    assert.ok(blueprint.firestore[colPath], `Missing blueprint path: ${colPath}`);
  }

  const firestoreRules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  for (const col of ['projectDirectories', 'projectFiles', 'filesystemOperations', 'filesystemDeletionJobs']) {
    assert.ok(
      firestoreRules.includes(`match /${col}/`),
      `Missing firestore.rules match block for ${col}`
    );
  }

  const storageRules = fs.readFileSync(path.join(root, 'storage.rules'), 'utf8');
  assert.ok(
    storageRules.includes('match /projects/{projectId}/vfs/{fileId}/{revisionId}'),
    'Missing VFS storage rule in storage.rules'
  );
  assert.ok(
    storageRules.includes('allow write, delete: if false;'),
    'VFS storage rule must enforce server-only write/delete'
  );

  const indexes = JSON.parse(
    fs.readFileSync(path.join(root, 'firestore.indexes.json'), 'utf8')
  );
  const indexedGroups = new Set(indexes.indexes.map((idx: { collectionGroup: string }) => idx.collectionGroup));
  for (const col of ['projectDirectories', 'projectFiles', 'filesystemOperations', 'filesystemDeletionJobs']) {
    assert.ok(indexedGroups.has(col), `Missing composite index for ${col}`);
  }

  // Non-mocked fail-closed check when Admin adapters return null
  const h = createTestHarness();
  const failClosedRoute = createProjectFilesRouteHandlers({
    getProjectsStore: () => null,
    getVfsContext: () => null,
    guardDeps: h.deps.guardDeps,
  });
  const unavailRes = await failClosedRoute.GET(
    makeReq('https://studio.oriv.test/api/projects/proj_alpha_0001/files', 'GET', 'token-owner'),
    { params: Promise.resolve({ id: 'proj_alpha_0001' }) }
  );
  assert.equal(unavailRes.status, 503);
  assert.equal((await unavailRes.json()).code, 'ADMIN_SERVICE_ACCOUNT_REQUIRED');
});
