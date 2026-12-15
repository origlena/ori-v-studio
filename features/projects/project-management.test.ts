import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { ProjectTemplateId, ProjectVisibility, TargetBoard } from '@/types';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import { AuthRateLimiter, type RateLimitStore } from '@/server/auth/rate-limiter';
import type { AuthGuardDependencies, AuthenticatedUser } from '@/server/auth/auth-guard';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  createDefaultWorkspaceLayout,
  type WorkspaceDeletionJob,
  type WorkspaceDependencyBlock,
  type WorkspaceDocument,
  type WorkspaceStatus,
  type WorkspacesDataStore,
} from '@/server/workspaces/types';
import { orchestrateWorkspaceDeletion } from '@/server/workspaces/deletion.service';
import {
  type ProjectActivityRecord,
  type ProjectActor,
  type ProjectDeletionJob,
  type ProjectDependencyBlock,
  type ProjectDocument,
  type ProjectMetadataSnapshot,
  type ProjectRevisionDeletionPolicy,
  type ProjectRevisionRecord,
  type ProjectStatus,
  type ProjectSummary,
  type ProjectUpdatePatch,
  type ProjectsDataStore,
} from '@/server/projects/types';
import {
  computeRevisionChecksum,
  extractProjectMetadataSnapshot,
  verifyRevisionIntegrity,
} from '@/server/projects/validation';
import {
  createProjectDetailRouteHandlers,
  createProjectDuplicateRouteHandlers,
  createProjectForkRouteHandlers,
  createProjectRestoreRouteHandlers,
  createProjectRevisionsRouteHandlers,
  createProjectRollbackRouteHandlers,
  createProjectsCollectionRouteHandlers,
} from '@/server/projects/route-handlers';

// ---------------------------------------------------------------------------
// Deterministic In-Memory Test Double (Simulated Store — NOT live Firestore)
// ---------------------------------------------------------------------------

class InMemoryProjectsStore implements ProjectsDataStore {
  projects = new Map<string, ProjectDocument>();
  workspaces = new Map<string, WorkspaceDocument>();
  revisions = new Map<string, ProjectRevisionRecord>();
  activity: ProjectActivityRecord[] = [];
  deletionJobs = new Map<string, ProjectDeletionJob>();
  dependenciesByProject = new Map<string, ProjectDependencyBlock[]>();

  failNextCreateCount = 0;
  failDeleteDocumentOnce = false;

  seedWorkspace(input: {
    workspaceId: string;
    ownerUid: string;
    name?: string;
    status?: WorkspaceStatus;
  }): WorkspaceDocument {
    const now = new Date().toISOString();
    const ws: WorkspaceDocument = {
      workspaceId: input.workspaceId,
      ownerUid: input.ownerUid,
      name: input.name ?? 'Test Workspace',
      description: 'Phase 04 integration workspace',
      workspaceStatus: input.status ?? 'ACTIVE',
      settings: structuredClone(DEFAULT_WORKSPACE_SETTINGS),
      layout: createDefaultWorkspaceLayout(now),
      version: 1,
      archivedAt: input.status === 'ARCHIVED' ? now : null,
      archivedBy: input.status === 'ARCHIVED' ? input.ownerUid : null,
      createdAt: now,
      updatedAt: now,
    };
    this.workspaces.set(ws.workspaceId, ws);
    return ws;
  }

  async createProject(project: ProjectDocument): Promise<ProjectDocument> {
    if (this.failNextCreateCount > 0) {
      this.failNextCreateCount -= 1;
      throw new Error('Simulated transient persistence error during project creation.');
    }
    const clone = structuredClone(project);
    this.projects.set(clone.projectId, clone);
    return structuredClone(clone);
  }

  async getProjectById(projectId: string): Promise<ProjectDocument | null> {
    const found = this.projects.get(projectId);
    return found ? structuredClone(found) : null;
  }

  async findProjectByOperationKey(
    ownerUid: string,
    operationKey: string
  ): Promise<ProjectDocument | null> {
    for (const proj of this.projects.values()) {
      if (proj.ownerUid === ownerUid && proj.operationKey === operationKey) {
        return structuredClone(proj);
      }
    }
    return null;
  }

  async listProjectsByOwner(input: {
    ownerUid: string;
    limit: number;
    cursor?: string;
    workspaceId?: string;
    status?: ProjectStatus;
    includeArchived?: boolean;
    projectType?: ProjectDocument['projectType'];
    language?: ProjectDocument['language'];
    search?: string;
  }) {
    const searchLower = input.search?.trim().toLowerCase() ?? '';
    let all = Array.from(this.projects.values())
      .filter((proj) => {
        if (proj.ownerUid !== input.ownerUid) return false;
        if (proj.status === 'DELETED' || proj.status === 'PENDING_DELETION') return false;
        if (input.workspaceId && proj.workspaceId !== input.workspaceId) return false;
        if (input.status) {
          if (proj.status !== input.status) return false;
        } else if (!input.includeArchived && proj.status === 'ARCHIVED') {
          return false;
        }
        if (input.projectType && proj.projectType !== input.projectType) return false;
        if (input.language && proj.language !== input.language) return false;
        if (searchLower) {
          const hay = `${proj.projectId} ${proj.name} ${proj.description} ${proj.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(searchLower)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
        return diff !== 0 ? diff : b.projectId.localeCompare(a.projectId);
      });

    if (input.cursor) {
      const idx = all.findIndex((p) => p.projectId === input.cursor);
      all = idx >= 0 ? all.slice(idx + 1) : [];
    }

    const hasMore = all.length > input.limit;
    const slice = all.slice(0, input.limit);
    const items: ProjectSummary[] = slice.map((p) => ({
      id: p.id,
      projectId: p.projectId,
      ownerUid: p.ownerUid,
      ownerId: p.ownerId,
      ownerName: p.ownerName,
      workspaceId: p.workspaceId,
      name: p.name,
      description: p.description,
      projectType: p.projectType,
      language: p.language,
      framework: p.framework,
      board: p.board,
      templateId: p.templateId,
      status: p.status,
      visibility: p.visibility,
      tags: [...p.tags],
      provenance: p.provenance ? structuredClone(p.provenance) : null,
      latestRevisionNumber: p.latestRevisionNumber,
      revisionCount: p.revisionCount,
      archivedAt: p.archivedAt,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      version: p.version,
      isDemoData: false,
    }));

    return {
      items,
      nextCursor: hasMore && items.length > 0 ? items[items.length - 1].projectId : null,
      hasMore,
      count: items.length,
    };
  }

  async updateProjectTransactional(input: {
    projectId: string;
    patch: ProjectUpdatePatch;
    expectedVersion?: number;
  }) {
    const current = this.projects.get(input.projectId);
    if (!current) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
    }
    if (current.status !== 'ACTIVE') {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        message: `Project cannot be updated while status is ${current.status}.`,
      };
    }
    if (
      typeof input.expectedVersion === 'number' &&
      current.version !== input.expectedVersion
    ) {
      return {
        ok: false as const,
        code: 'VERSION_CONFLICT' as const,
        currentVersion: current.version,
        message: `Project version mismatch: expected ${input.expectedVersion}, current is ${current.version}.`,
      };
    }

    const next = structuredClone(current);
    const changedFields: string[] = [];
    for (const [k, v] of Object.entries(input.patch)) {
      if (v !== undefined) {
        (next as unknown as Record<string, unknown>)[k] = structuredClone(v);
        changedFields.push(k);
      }
    }
    next.version = current.version + 1;
    next.updatedAt = new Date().toISOString();
    this.projects.set(next.projectId, next);
    return { ok: true as const, project: structuredClone(next), changedFields };
  }

  async archiveProjectTransactional(input: { projectId: string; actorUid: string }) {
    const current = this.projects.get(input.projectId);
    if (!current) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
    }
    if (current.status === 'ARCHIVED') {
      return { ok: true as const, project: structuredClone(current), alreadyArchived: true };
    }
    if (current.status !== 'ACTIVE') {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        message: `Cannot archive project in status ${current.status}.`,
      };
    }
    const now = new Date().toISOString();
    const next: ProjectDocument = {
      ...structuredClone(current),
      status: 'ARCHIVED',
      archivedAt: now,
      archivedBy: input.actorUid,
      version: current.version + 1,
      updatedAt: now,
    };
    this.projects.set(next.projectId, next);
    return { ok: true as const, project: structuredClone(next), alreadyArchived: false };
  }

  async restoreProjectTransactional(input: { projectId: string; actorUid: string }) {
    const current = this.projects.get(input.projectId);
    if (!current) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
    }
    if (current.status === 'ACTIVE') {
      return { ok: true as const, project: structuredClone(current), alreadyActive: true };
    }
    if (current.status !== 'ARCHIVED') {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        message: `Cannot restore project from status ${current.status}.`,
      };
    }
    const now = new Date().toISOString();
    const next: ProjectDocument = {
      ...structuredClone(current),
      status: 'ACTIVE',
      archivedAt: null,
      archivedBy: null,
      version: current.version + 1,
      updatedAt: now,
    };
    this.projects.set(next.projectId, next);
    return { ok: true as const, project: structuredClone(next), alreadyActive: false };
  }

  async markProjectPendingDeletionTransactional(input: { projectId: string; actorUid: string }) {
    const current = this.projects.get(input.projectId);
    if (!current) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
    }
    const next: ProjectDocument = {
      ...structuredClone(current),
      status: 'PENDING_DELETION',
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.projects.set(next.projectId, next);
    return { ok: true as const, project: structuredClone(next) };
  }

  async deleteProjectDocument(projectId: string): Promise<boolean> {
    if (this.failDeleteDocumentOnce) {
      this.failDeleteDocumentOnce = false;
      throw new Error('Simulated mid-flight failure during delete_project_document.');
    }
    return this.projects.delete(projectId);
  }

  async getWorkspaceById(workspaceId: string): Promise<WorkspaceDocument | null> {
    const ws = this.workspaces.get(workspaceId);
    return ws ? structuredClone(ws) : null;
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
    const current = this.projects.get(input.projectId);
    if (!current) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
    }
    if (current.status === 'DELETED' || current.status === 'PENDING_DELETION') {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        message: `Cannot create revision in status ${current.status}.`,
      };
    }

    const revisionNumber = current.latestRevisionNumber + 1;
    const snapshot = extractProjectMetadataSnapshot(current);
    const revision: ProjectRevisionRecord = {
      revisionId: input.revisionId,
      projectId: current.projectId,
      ownerUid: current.ownerUid,
      authorUid: input.authorUid,
      revisionNumber,
      projectVersionAtCapture: current.version,
      label: input.label,
      notes: input.notes,
      snapshot,
      integrityHash: input.computeHash(snapshot),
      retentionStatus: 'ACTIVE',
      createdAt: new Date().toISOString(),
    };

    this.revisions.set(revision.revisionId, structuredClone(revision));

    const projectRevs = Array.from(this.revisions.values())
      .filter((r) => r.projectId === input.projectId)
      .sort((a, b) => b.revisionNumber - a.revisionNumber);

    const prunedRevisionIds: string[] = [];
    if (projectRevs.length > input.retentionLimit) {
      for (const oldRev of projectRevs.slice(input.retentionLimit)) {
        this.revisions.delete(oldRev.revisionId);
        prunedRevisionIds.push(oldRev.revisionId);
      }
    }

    const nextProject: ProjectDocument = {
      ...structuredClone(current),
      latestRevisionNumber: revisionNumber,
      revisionCount: Math.min(input.retentionLimit, projectRevs.length),
    };
    this.projects.set(nextProject.projectId, nextProject);

    return {
      ok: true as const,
      revision: structuredClone(revision),
      project: structuredClone(nextProject),
      prunedRevisionIds,
    };
  }

  async getRevisionById(revisionId: string): Promise<ProjectRevisionRecord | null> {
    const rev = this.revisions.get(revisionId);
    return rev ? structuredClone(rev) : null;
  }

  async listRevisions(input: { projectId: string; limit: number; cursor?: string }) {
    let list = Array.from(this.revisions.values())
      .filter((r) => r.projectId === input.projectId)
      .sort((a, b) => b.revisionNumber - a.revisionNumber);

    if (input.cursor) {
      const idx = list.findIndex((r) => r.revisionId === input.cursor);
      list = idx >= 0 ? list.slice(idx + 1) : [];
    }

    const hasMore = list.length > input.limit;
    const items = list.slice(0, input.limit).map((r) => structuredClone(r));
    return {
      items,
      nextCursor: hasMore && items.length > 0 ? items[items.length - 1].revisionId : null,
      hasMore,
      count: items.length,
    };
  }

  async rollbackProjectTransactional(input: {
    projectId: string;
    snapshot: ProjectMetadataSnapshot;
    expectedVersion: number;
  }) {
    const current = this.projects.get(input.projectId);
    if (!current) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
    }
    if (current.status !== 'ACTIVE') {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        message: `Cannot roll back project while status is ${current.status}.`,
      };
    }
    if (current.version !== input.expectedVersion) {
      return {
        ok: false as const,
        code: 'VERSION_CONFLICT' as const,
        currentVersion: current.version,
        message: `Concurrent modification detected: expected version ${input.expectedVersion}, current is ${current.version}.`,
      };
    }

    const restoredFields: string[] = [];
    if (current.name !== input.snapshot.name) restoredFields.push('name');
    if (current.description !== input.snapshot.description) restoredFields.push('description');
    if (current.projectType !== input.snapshot.projectType) restoredFields.push('projectType');
    if (current.language !== input.snapshot.language) restoredFields.push('language');
    if (current.framework !== input.snapshot.framework) restoredFields.push('framework');
    if (current.board !== input.snapshot.board) restoredFields.push('board');
    if (current.visibility !== input.snapshot.visibility) restoredFields.push('visibility');
    if (current.workspaceId !== input.snapshot.workspaceId) restoredFields.push('workspaceId');
    if (JSON.stringify(current.tags) !== JSON.stringify(input.snapshot.tags)) {
      restoredFields.push('tags');
    }
    if ((current.mainFile ?? null) !== input.snapshot.mainFile) {
      restoredFields.push('mainFile');
    }

    const next: ProjectDocument = {
      ...structuredClone(current),
      name: input.snapshot.name,
      description: input.snapshot.description,
      projectType: input.snapshot.projectType,
      language: input.snapshot.language,
      framework: input.snapshot.framework,
      board: input.snapshot.board,
      visibility: input.snapshot.visibility,
      workspaceId: input.snapshot.workspaceId,
      tags: [...input.snapshot.tags],
      ...(input.snapshot.mainFile ? { mainFile: input.snapshot.mainFile } : {}),
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.projects.set(next.projectId, next);
    return {
      ok: true as const,
      project: structuredClone(next),
      previousVersion: current.version,
      restoredFields,
    };
  }

  async applyRevisionDeletionPolicy(input: {
    projectId: string;
    ownerUid: string;
    policy: ProjectRevisionDeletionPolicy;
  }) {
    const matching = Array.from(this.revisions.values()).filter(
      (r) => r.projectId === input.projectId && r.ownerUid === input.ownerUid
    );

    if (input.policy === 'DELETE_REVISIONS') {
      for (const rev of matching) {
        this.revisions.delete(rev.revisionId);
      }
      return { deletedCount: matching.length, retainedCount: 0 };
    }

    for (const rev of matching) {
      this.revisions.set(rev.revisionId, {
        ...rev,
        retentionStatus: 'RETAINED_AFTER_DELETE',
      });
    }
    return { deletedCount: 0, retainedCount: matching.length };
  }

  async countRevisionsForProject(projectId: string): Promise<number> {
    return Array.from(this.revisions.values()).filter((r) => r.projectId === projectId).length;
  }

  async recordProjectActivity(activity: ProjectActivityRecord): Promise<void> {
    this.activity.push(structuredClone(activity));
  }

  async listProjectActivity(input: { projectId: string; limit: number }) {
    return this.activity
      .filter((a) => a.projectId === input.projectId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, input.limit);
  }

  async findProjectDeletionDependencies(projectId: string): Promise<ProjectDependencyBlock[]> {
    return structuredClone(this.dependenciesByProject.get(projectId) ?? []);
  }

  async getProjectDeletionJob(jobId: string): Promise<ProjectDeletionJob | null> {
    const job = this.deletionJobs.get(jobId);
    return job ? structuredClone(job) : null;
  }

  async getLatestDeletionJobForProject(projectId: string): Promise<ProjectDeletionJob | null> {
    const matching = Array.from(this.deletionJobs.values())
      .filter((j) => j.projectId === projectId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return matching[0] ? structuredClone(matching[0]) : null;
  }

  async saveProjectDeletionJob(job: ProjectDeletionJob): Promise<void> {
    this.deletionJobs.set(job.jobId, structuredClone(job));
  }
}

function buildTestHarness(options: { revisionRetentionLimit?: number } = {}) {
  const store = new InMemoryProjectsStore();
  const actors = new Map<string, ProjectActor>([
    [
      'tok-owner',
      {
        uid: 'uid-owner',
        email: 'owner@oriv.test',
        name: 'Owner Engineer',
        systemRole: 'USER',
        accountStatus: 'ACTIVE',
      },
    ],
    [
      'tok-other',
      {
        uid: 'uid-other',
        email: 'other@oriv.test',
        name: 'Other Engineer',
        systemRole: 'USER',
        accountStatus: 'ACTIVE',
      },
    ],
    [
      'tok-admin',
      {
        uid: 'uid-admin',
        email: 'admin@oriv.test',
        name: 'Platform Admin',
        systemRole: 'ADMIN',
        accountStatus: 'ACTIVE',
      },
    ],
    [
      'tok-suspended',
      {
        uid: 'uid-suspended',
        email: 'suspended@oriv.test',
        name: 'Suspended User',
        systemRole: 'USER',
        accountStatus: 'SUSPENDED',
      },
    ],
  ]);

  const permissiveRateLimitStore: RateLimitStore = {
    mode: 'custom-store',
    async consume(_keyHash, rule, nowMs) {
      return {
        allowed: true,
        remaining: rule.capacity - 1,
        resetAtMs: nowMs + rule.windowMs,
        retryAfterSeconds: 0,
      };
    },
  };
  const rateLimiter = new AuthRateLimiter({
    store: permissiveRateLimitStore,
    config: { ipMax: 500, uidMax: 500 },
  });
  const guardDeps: AuthGuardDependencies = {
    rateLimiter,
    verifyIdToken: async (token: string) => {
      const actor = actors.get(token);
      if (!actor) {
        return { ok: false, code: 'INVALID_TOKEN' as const, message: 'Invalid token.' };
      }
      return {
        ok: true,
        revocationChecked: false,
        decoded: {
          uid: actor.uid,
          email: actor.email ?? undefined,
          name: actor.name ?? undefined,
          email_verified: true,
          aud: 'ori-v-studio',
          auth_time: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3600,
          iat: Math.floor(Date.now() / 1000),
          iss: 'https://securetoken.google.com/ori-v-studio',
          sub: actor.uid,
          firebase: { identities: {}, sign_in_provider: 'password' },
        },
      };
    },
    verifySessionCookie: async () => ({
      ok: false,
      code: 'INVALID_TOKEN' as const,
      message: 'No cookie.',
    }),
  };

  const resolveActor = async (authUser: AuthenticatedUser): Promise<ProjectActor> => {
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
  };

  const deps = {
    getStore: () => store,
    resolveActor,
    guardDeps,
    revisionRetentionLimit: options.revisionRetentionLimit,
  };

  return {
    store,
    collection: createProjectsCollectionRouteHandlers(deps),
    detail: createProjectDetailRouteHandlers(deps),
    duplicate: createProjectDuplicateRouteHandlers(deps),
    fork: createProjectForkRouteHandlers(deps),
    revisions: createProjectRevisionsRouteHandlers(deps),
    rollback: createProjectRollbackRouteHandlers(deps),
    restore: createProjectRestoreRouteHandlers(deps),
  };
}

function makeReq(
  urlPath: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  token?: string,
  body?: unknown
): NextRequest {
  const headers: Record<string, string> = {
    host: 'studio.oriv.test',
    origin: 'https://studio.oriv.test',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';

  return new NextRequest(`https://studio.oriv.test${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// ---------------------------------------------------------------------------
// 1. PROJECT LIFECYCLE (Simulated Store)
// ---------------------------------------------------------------------------

test('[Simulated Store] Project lifecycle: create, retrieve, paginate list, update with optimistic concurrency, archive, and idempotent restore', async () => {
  const h = buildTestHarness();
  h.store.seedWorkspace({ workspaceId: 'ws_main01', ownerUid: 'uid-owner', name: 'Robotics Lab' });

  // Create two projects
  const createRes1 = await h.collection.POST(
    makeReq('/api/projects', 'POST', 'tok-owner', {
      name: 'Rover Telemetry Controller',
      description: 'CAN-bus telemetry firmware',
      workspaceId: 'ws_main01',
      projectType: 'robotics',
      language: 'cpp',
      framework: 'arduino',
      board: TargetBoard.ARDUINO_UNO,
      templateId: ProjectTemplateId.ROBOTICS,
      visibility: ProjectVisibility.PRIVATE,
      tags: ['rover', 'can'],
    })
  );
  assert.equal(createRes1.status, 201);
  const created1 = await createRes1.json();
  assert.match(created1.project.projectId, /^proj_[a-f0-9]{16}$/);
  assert.equal(created1.project.ownerUid, 'uid-owner');
  assert.equal(created1.project.ownerId, 'uid-owner');
  assert.equal(created1.project.workspaceId, 'ws_main01');
  assert.equal(created1.project.status, 'ACTIVE');
  assert.equal(created1.project.version, 1);

  const createRes2 = await h.collection.POST(
    makeReq('/api/projects', 'POST', 'tok-owner', {
      name: 'Sensor Array Node',
      workspaceId: 'ws_main01',
      board: TargetBoard.ESP32_DEVKIT,
      templateId: ProjectTemplateId.SENSOR,
    })
  );
  assert.equal(createRes2.status, 201);
  const created2 = await createRes2.json();

  // Retrieve
  const getRes = await h.detail.GET(
    makeReq(`/api/projects/${created1.project.projectId}`, 'GET', 'tok-owner'),
    { params: Promise.resolve({ id: created1.project.projectId }) }
  );
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.project.name, 'Rover Telemetry Controller');
  assert.equal(getJson.accessLevel, 'OWNER');

  // Cursor-paginated listing
  const page1Res = await h.collection.GET(
    makeReq('/api/projects?limit=1&workspaceId=ws_main01', 'GET', 'tok-owner')
  );
  assert.equal(page1Res.status, 200);
  const page1 = await page1Res.json();
  assert.equal(page1.projects.length, 1);
  assert.equal(page1.pagination.hasMore, true);
  assert.ok(page1.pagination.nextCursor);

  const page2Res = await h.collection.GET(
    makeReq(
      `/api/projects?limit=1&workspaceId=ws_main01&cursor=${page1.pagination.nextCursor}`,
      'GET',
      'tok-owner'
    )
  );
  assert.equal(page2Res.status, 200);
  const page2 = await page2Res.json();
  assert.equal(page2.projects.length, 1);
  assert.notEqual(page2.projects[0].projectId, page1.projects[0].projectId);

  // Update metadata with optimistic concurrency
  const patchRes = await h.detail.PATCH(
    makeReq(`/api/projects/${created1.project.projectId}`, 'PATCH', 'tok-owner', {
      name: 'Rover Telemetry v2',
      expectedVersion: 1,
    }),
    { params: Promise.resolve({ id: created1.project.projectId }) }
  );
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  assert.equal(patchJson.project.version, 2);
  assert.equal(patchJson.project.name, 'Rover Telemetry v2');

  // Stale expectedVersion conflict
  const staleRes = await h.detail.PATCH(
    makeReq(`/api/projects/${created1.project.projectId}`, 'PATCH', 'tok-owner', {
      name: 'Stale Overwrite',
      expectedVersion: 1,
    }),
    { params: Promise.resolve({ id: created1.project.projectId }) }
  );
  assert.equal(staleRes.status, 409);
  const staleJson = await staleRes.json();
  assert.equal(staleJson.code, 'PROJECT_VERSION_CONFLICT');
  assert.equal(staleJson.currentVersion, 2);

  // Archive project
  const archiveRes = await h.detail.PATCH(
    makeReq(`/api/projects/${created1.project.projectId}`, 'PATCH', 'tok-owner', {
      action: 'archive',
    }),
    { params: Promise.resolve({ id: created1.project.projectId }) }
  );
  assert.equal(archiveRes.status, 200);
  const archiveJson = await archiveRes.json();
  assert.equal(archiveJson.project.status, 'ARCHIVED');

  // Archived project cannot be edited directly
  const editArchivedRes = await h.detail.PATCH(
    makeReq(`/api/projects/${created1.project.projectId}`, 'PATCH', 'tok-owner', {
      name: 'Edit While Archived',
    }),
    { params: Promise.resolve({ id: created1.project.projectId }) }
  );
  assert.equal(editArchivedRes.status, 409);
  assert.equal((await editArchivedRes.json()).code, 'PROJECT_NOT_ACTIVE');

  // Restore project + idempotent second restore
  const restoreRes1 = await h.restore.POST(
    makeReq(`/api/projects/${created1.project.projectId}/restore`, 'POST', 'tok-owner'),
    { params: Promise.resolve({ id: created1.project.projectId }) }
  );
  assert.equal(restoreRes1.status, 200);
  const restoreJson1 = await restoreRes1.json();
  assert.equal(restoreJson1.project.status, 'ACTIVE');
  assert.equal(restoreJson1.alreadyActive, false);

  const restoreRes2 = await h.restore.POST(
    makeReq(`/api/projects/${created1.project.projectId}/restore`, 'POST', 'tok-owner'),
    { params: Promise.resolve({ id: created1.project.projectId }) }
  );
  assert.equal(restoreRes2.status, 200);
  assert.equal((await restoreRes2.json()).alreadyActive, true);

  assert.ok(created2.project.projectId);
});

// ---------------------------------------------------------------------------
// 2. OWNERSHIP, CROSS-USER ISOLATION, UID SPOOFING & ADMIN READ-ONLY
// ---------------------------------------------------------------------------

test('[Simulated Store] Ownership & Access: cross-user isolation, UID spoofing rejection, admin read-only inspection, and suspended account blocking', async () => {
  const h = buildTestHarness();
  h.store.seedWorkspace({ workspaceId: 'ws_owner01', ownerUid: 'uid-owner' });
  h.store.seedWorkspace({ workspaceId: 'ws_other01', ownerUid: 'uid-other' });

  // UID spoofing on create rejected
  const spoofCreate = await h.collection.POST(
    makeReq('/api/projects', 'POST', 'tok-owner', {
      name: 'Spoofed Owner',
      ownerUid: 'uid-other',
      board: TargetBoard.ARDUINO_UNO,
      templateId: ProjectTemplateId.ARDUINO_STARTER,
    })
  );
  assert.equal(spoofCreate.status, 403);
  assert.equal((await spoofCreate.json()).code, 'IMMUTABLE_FIELD_FORBIDDEN');

  // Suspended user blocked from creating projects
  const suspendedRes = await h.collection.POST(
    makeReq('/api/projects', 'POST', 'tok-suspended', {
      name: 'Suspended Attempt',
      board: TargetBoard.ARDUINO_UNO,
      templateId: ProjectTemplateId.ARDUINO_STARTER,
    })
  );
  assert.equal(suspendedRes.status, 403);
  assert.equal((await suspendedRes.json()).code, 'ACCOUNT_INACTIVE');

  // Owner cannot attach to foreign workspace
  const foreignWsCreate = await h.collection.POST(
    makeReq('/api/projects', 'POST', 'tok-owner', {
      name: 'Foreign WS Attach',
      workspaceId: 'ws_other01',
      board: TargetBoard.ARDUINO_UNO,
      templateId: ProjectTemplateId.ARDUINO_STARTER,
    })
  );
  assert.equal(foreignWsCreate.status, 403);

  // Create valid project
  const created = await (
    await h.collection.POST(
      makeReq('/api/projects', 'POST', 'tok-owner', {
        name: 'Private Flight Controller',
        workspaceId: 'ws_owner01',
        visibility: ProjectVisibility.PUBLIC, // Even if public, Phase 04 enforces strict ownership isolation on APIs
      })
    )
  ).json();
  const projectId = created.project.projectId;

  // Other user denied read, update, delete
  const otherGet = await h.detail.GET(
    makeReq(`/api/projects/${projectId}`, 'GET', 'tok-other'),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(otherGet.status, 403);

  const otherPatch = await h.detail.PATCH(
    makeReq(`/api/projects/${projectId}`, 'PATCH', 'tok-other', { name: 'Hijacked' }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(otherPatch.status, 403);

  const otherDel = await h.detail.DELETE(
    makeReq(`/api/projects/${projectId}`, 'DELETE', 'tok-other'),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(otherDel.status, 403);

  // Owner cannot spoof ownerId/provenance on PATCH
  const spoofPatch = await h.detail.PATCH(
    makeReq(`/api/projects/${projectId}`, 'PATCH', 'tok-owner', {
      name: 'Legit',
      ownerId: 'uid-other',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(spoofPatch.status, 403);
  assert.equal((await spoofPatch.json()).code, 'IMMUTABLE_FIELD_FORBIDDEN');

  // Admin has read-only inspection, denied mutation/delete
  const adminGet = await h.detail.GET(
    makeReq(`/api/projects/${projectId}`, 'GET', 'tok-admin'),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(adminGet.status, 200);
  assert.equal((await adminGet.json()).accessLevel, 'ADMIN_READ');

  const adminPatch = await h.detail.PATCH(
    makeReq(`/api/projects/${projectId}`, 'PATCH', 'tok-admin', { name: 'Admin Mutate' }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(adminPatch.status, 403);
  assert.equal((await adminPatch.json()).code, 'INSUFFICIENT_PROJECT_PERMISSION');
});

// ---------------------------------------------------------------------------
// 3. PROJECT DUPLICATION (Metadata-Only Boundary & Retry-Safe Idempotency)
// ---------------------------------------------------------------------------

test('[Simulated Store] Project duplication: independent identity, metadata-only boundary, ownership, foreign block, failure recovery, and idempotent retry', async () => {
  const h = buildTestHarness();
  h.store.seedWorkspace({ workspaceId: 'ws_src01', ownerUid: 'uid-owner' });
  h.store.seedWorkspace({ workspaceId: 'ws_dst02', ownerUid: 'uid-owner' });
  h.store.seedWorkspace({ workspaceId: 'ws_foreign', ownerUid: 'uid-other' });

  const source = (
    await (
      await h.collection.POST(
        makeReq('/api/projects', 'POST', 'tok-owner', {
          name: 'Motor Driver Firmware',
          description: 'FOC motor controller',
          workspaceId: 'ws_src01',
          projectType: 'robotics',
          language: 'cpp',
          framework: 'arduino',
          tags: ['motor', 'pwm'],
        })
      )
    ).json()
  ).project;

  // Foreign user cannot duplicate
  const foreignDup = await h.duplicate.POST(
    makeReq(`/api/projects/${source.projectId}/duplicate`, 'POST', 'tok-other', {}),
    { params: Promise.resolve({ id: source.projectId }) }
  );
  assert.equal(foreignDup.status, 403);

  // Cannot duplicate into foreign workspace
  const badWsDup = await h.duplicate.POST(
    makeReq(`/api/projects/${source.projectId}/duplicate`, 'POST', 'tok-owner', {
      targetWorkspaceId: 'ws_foreign',
    }),
    { params: Promise.resolve({ id: source.projectId }) }
  );
  assert.equal(badWsDup.status, 403);

  // Simulate transient failure on first duplicate attempt, then safe retry with same idempotencyKey
  h.store.failNextCreateCount = 1;
  const failedAttempt = await h.duplicate.POST(
    makeReq(`/api/projects/${source.projectId}/duplicate`, 'POST', 'tok-owner', {
      name: 'Motor Driver Copy',
      targetWorkspaceId: 'ws_dst02',
      idempotencyKey: 'dup-retry-001',
    }),
    { params: Promise.resolve({ id: source.projectId }) }
  );
  assert.equal(failedAttempt.status, 500);
  assert.equal((await failedAttempt.json()).code, 'DUPLICATION_FAILED');

  // Retry succeeds cleanly
  const retrySuccess = await h.duplicate.POST(
    makeReq(`/api/projects/${source.projectId}/duplicate`, 'POST', 'tok-owner', {
      name: 'Motor Driver Copy',
      targetWorkspaceId: 'ws_dst02',
      idempotencyKey: 'dup-retry-001',
    }),
    { params: Promise.resolve({ id: source.projectId }) }
  );
  assert.equal(retrySuccess.status, 201);
  const dupJson = await retrySuccess.json();
  assert.notEqual(dupJson.project.projectId, source.projectId);
  assert.equal(dupJson.project.ownerUid, 'uid-owner');
  assert.equal(dupJson.project.workspaceId, 'ws_dst02');
  assert.equal(dupJson.project.projectType, 'robotics');
  assert.deepEqual(dupJson.project.tags, ['motor', 'pwm']);
  assert.equal(dupJson.project.provenance.kind, 'DUPLICATE');
  assert.equal(dupJson.project.provenance.sourceProjectId, source.projectId);
  assert.equal(dupJson.project.provenance.copiedMetadataOnly, true);
  assert.equal(dupJson.metadataOnlyBoundary.fileCopyBoundary, 'METADATA_ONLY_PHASE_04');
  assert.equal(dupJson.idempotentReplay, false);

  // Second retry with same idempotencyKey returns existing copy without creating another project
  const replay = await h.duplicate.POST(
    makeReq(`/api/projects/${source.projectId}/duplicate`, 'POST', 'tok-owner', {
      name: 'Motor Driver Copy',
      targetWorkspaceId: 'ws_dst02',
      idempotencyKey: 'dup-retry-001',
    }),
    { params: Promise.resolve({ id: source.projectId }) }
  );
  assert.equal(replay.status, 200);
  const replayJson = await replay.json();
  assert.equal(replayJson.idempotentReplay, true);
  assert.equal(replayJson.project.projectId, dupJson.project.projectId);
});

// ---------------------------------------------------------------------------
// 4. PROJECT FORKING (Provenance, Unauthorized Block, Circular Prevention)
// ---------------------------------------------------------------------------

test('[Simulated Store] Project forking: provenance chaining, unauthorized foreign fork block, and circular reference prevention', async () => {
  const h = buildTestHarness();
  h.store.seedWorkspace({ workspaceId: 'ws_fork01', ownerUid: 'uid-owner' });

  const rootProj = (
    await (
      await h.collection.POST(
        makeReq('/api/projects', 'POST', 'tok-owner', {
          name: 'IMU Stabilization Base',
          workspaceId: 'ws_fork01',
          projectType: 'embedded-firmware',
        })
      )
    ).json()
  ).project;

  // Unauthorized foreign fork blocked
  const foreignFork = await h.fork.POST(
    makeReq(`/api/projects/${rootProj.projectId}/fork`, 'POST', 'tok-other', {
      forkNote: 'Unauthorized fork attempt',
    }),
    { params: Promise.resolve({ id: rootProj.projectId }) }
  );
  assert.equal(foreignFork.status, 403);

  // Legitimate fork #1
  const fork1Res = await h.fork.POST(
    makeReq(`/api/projects/${rootProj.projectId}/fork`, 'POST', 'tok-owner', {
      name: 'IMU Kalman Experiment',
      forkNote: 'Testing EKF filter tuning',
    }),
    { params: Promise.resolve({ id: rootProj.projectId }) }
  );
  assert.equal(fork1Res.status, 201);
  const fork1 = (await fork1Res.json()).project;
  assert.notEqual(fork1.projectId, rootProj.projectId);
  assert.equal(fork1.provenance.kind, 'FORK');
  assert.equal(fork1.provenance.sourceProjectId, rootProj.projectId);
  assert.equal(fork1.provenance.rootProjectId, rootProj.projectId);
  assert.deepEqual(fork1.provenance.ancestryIds, [rootProj.projectId]);
  assert.equal(fork1.provenance.forkNote, 'Testing EKF filter tuning');

  // Chained fork #2 preserves rootProjectId and full ancestry
  const fork2Res = await h.fork.POST(
    makeReq(`/api/projects/${fork1.projectId}/fork`, 'POST', 'tok-owner', {
      name: 'IMU Dual-Axis Variant',
    }),
    { params: Promise.resolve({ id: fork1.projectId }) }
  );
  assert.equal(fork2Res.status, 201);
  const fork2 = (await fork2Res.json()).project;
  assert.equal(fork2.provenance.rootProjectId, rootProj.projectId);
  assert.deepEqual(fork2.provenance.ancestryIds, [rootProj.projectId, fork1.projectId]);

  // Inject circular provenance corruption and confirm fork rejects it cleanly
  const corrupted = h.store.projects.get(fork2.projectId)!;
  corrupted.provenance = {
    ...corrupted.provenance!,
    ancestryIds: [rootProj.projectId, fork2.projectId],
  };

  const circularRes = await h.fork.POST(
    makeReq(`/api/projects/${fork2.projectId}/fork`, 'POST', 'tok-owner', {}),
    { params: Promise.resolve({ id: fork2.projectId }) }
  );
  assert.equal(circularRes.status, 409);
  assert.equal((await circularRes.json()).code, 'CIRCULAR_FORK_REFERENCE');
});

// ---------------------------------------------------------------------------
// 5. PROJECT REVISION HISTORY (Ordering, Integrity, Retention, Cross-Project Block)
// ---------------------------------------------------------------------------

test('[Simulated Store] Project revisions: creation preserves state, descending ordering, retention pruning, integrity verification, and invalid revision rejection', async () => {
  const h = buildTestHarness({ revisionRetentionLimit: 3 });

  const projA = (
    await (
      await h.collection.POST(
        makeReq('/api/projects', 'POST', 'tok-owner', {
          name: 'PID Controller v1',
          description: 'Initial baseline',
          tags: ['pid'],
        })
      )
    ).json()
  ).project;

  const projB = (
    await (
      await h.collection.POST(
        makeReq('/api/projects', 'POST', 'tok-owner', {
          name: 'Unrelated Project B',
        })
      )
    ).json()
  ).project;

  // Create 4 revisions with retention limit 3 -> oldest (Rev #1) should be pruned
  const createdRevIds: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const revRes = await h.revisions.POST(
      makeReq(`/api/projects/${projA.projectId}/revisions`, 'POST', 'tok-owner', {
        label: `Checkpoint ${i}`,
        notes: `Saved before edit ${i}`,
      }),
      { params: Promise.resolve({ id: projA.projectId }) }
    );
    assert.equal(revRes.status, 201);
    const revJson = await revRes.json();
    assert.equal(revJson.revision.revisionNumber, i);
    assert.equal(revJson.revision.authorUid, 'uid-owner');
    assert.equal(revJson.projectVersion, 1); // Project state preserved!
    createdRevIds.push(revJson.revision.revisionId);
    if (i === 4) {
      assert.deepEqual(revJson.prunedRevisionIds, [createdRevIds[0]]);
    }
  }

  // List revisions -> ordered descending (4, 3, 2)
  const listRes = await h.revisions.GET(
    makeReq(`/api/projects/${projA.projectId}/revisions`, 'GET', 'tok-owner'),
    { params: Promise.resolve({ id: projA.projectId }) }
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.deepEqual(
    listJson.revisions.map((r: ProjectRevisionRecord) => r.revisionNumber),
    [4, 3, 2]
  );

  // Retrieve single valid revision
  const latestRevId = createdRevIds[3];
  const getRevRes = await h.revisions.GET(
    makeReq(
      `/api/projects/${projA.projectId}/revisions?revisionId=${latestRevId}`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: projA.projectId }) }
  );
  assert.equal(getRevRes.status, 200);
  assert.equal((await getRevRes.json()).integrityValid, true);

  // Cross-project revision lookup rejected
  const crossProjectRes = await h.revisions.GET(
    makeReq(
      `/api/projects/${projB.projectId}/revisions?revisionId=${latestRevId}`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: projB.projectId }) }
  );
  assert.equal(crossProjectRes.status, 404);
  assert.equal((await crossProjectRes.json()).code, 'REVISION_NOT_FOUND');

  // Tamper with stored revision snapshot -> integrity check fails
  const storedRev = h.store.revisions.get(latestRevId)!;
  storedRev.snapshot.name = 'Tampered Snapshot Name';
  const tamperedRes = await h.revisions.GET(
    makeReq(
      `/api/projects/${projA.projectId}/revisions?revisionId=${latestRevId}`,
      'GET',
      'tok-owner'
    ),
    { params: Promise.resolve({ id: projA.projectId }) }
  );
  assert.equal(tamperedRes.status, 409);
  assert.equal((await tamperedRes.json()).code, 'REVISION_INTEGRITY_FAILED');
});

// ---------------------------------------------------------------------------
// 6. PROJECT METADATA ROLLBACK (Concurrency, Immutability, Audit Record)
// ---------------------------------------------------------------------------

test('[Simulated Store] Project rollback: restores permitted metadata, protects immutable fields, detects concurrent updates, and creates audit record', async () => {
  const h = buildTestHarness();
  h.store.seedWorkspace({ workspaceId: 'ws_rb01', ownerUid: 'uid-owner' });

  const created = (
    await (
      await h.collection.POST(
        makeReq('/api/projects', 'POST', 'tok-owner', {
          name: 'Original Telemetry v1',
          description: 'Clean v1 metadata',
          workspaceId: 'ws_rb01',
          projectType: 'iot-telemetry',
          tags: ['v1', 'stable'],
        })
      )
    ).json()
  ).project;
  const projectId = created.projectId;
  const originalCreatedAt = created.createdAt;

  // Snapshot Revision #1
  const rev1 = (
    await (
      await h.revisions.POST(
        makeReq(`/api/projects/${projectId}/revisions`, 'POST', 'tok-owner', {
          label: 'Stable v1',
        }),
        { params: Promise.resolve({ id: projectId }) }
      )
    ).json()
  ).revision;

  // Update project to v2
  const updated = (
    await (
      await h.detail.PATCH(
        makeReq(`/api/projects/${projectId}`, 'PATCH', 'tok-owner', {
          name: 'Broken Telemetry v2',
          description: 'Experimental change',
          tags: ['v2', 'broken'],
          expectedVersion: 1,
        }),
        { params: Promise.resolve({ id: projectId }) }
      )
    ).json()
  ).project;
  assert.equal(updated.version, 2);

  // Stale rollback (expectedVersion: 1 when current is 2) rejected with 409
  const staleRollback = await h.rollback.POST(
    makeReq(`/api/projects/${projectId}/rollback`, 'POST', 'tok-owner', {
      revisionId: rev1.revisionId,
      expectedVersion: 1,
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(staleRollback.status, 409);
  const staleJson = await staleRollback.json();
  assert.equal(staleJson.code, 'PROJECT_VERSION_CONFLICT');
  assert.equal(staleJson.currentVersion, 2);

  // Admin cannot execute rollback
  const adminRollback = await h.rollback.POST(
    makeReq(`/api/projects/${projectId}/rollback`, 'POST', 'tok-admin', {
      revisionId: rev1.revisionId,
      expectedVersion: 2,
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(adminRollback.status, 403);

  // Valid rollback with expectedVersion: 2
  const rollbackRes = await h.rollback.POST(
    makeReq(`/api/projects/${projectId}/rollback`, 'POST', 'tok-owner', {
      revisionId: rev1.revisionId,
      expectedVersion: 2,
      reason: 'Reverting experimental metadata regression',
    }),
    { params: Promise.resolve({ id: projectId }) }
  );
  assert.equal(rollbackRes.status, 200);
  const rbJson = await rollbackRes.json();
  assert.equal(rbJson.rolledBack, true);
  assert.equal(rbJson.previousVersion, 2);
  assert.equal(rbJson.project.version, 3);
  assert.equal(rbJson.project.name, 'Original Telemetry v1');
  assert.equal(rbJson.project.description, 'Clean v1 metadata');
  assert.deepEqual(rbJson.project.tags, ['v1', 'stable']);
  // Immutable fields strictly preserved
  assert.equal(rbJson.project.projectId, projectId);
  assert.equal(rbJson.project.ownerUid, 'uid-owner');
  assert.equal(rbJson.project.ownerId, 'uid-owner');
  assert.equal(rbJson.project.createdAt, originalCreatedAt);

  // Immutable audit record created
  const rollbackEvents = h.store.activity.filter(
    (a) => a.projectId === projectId && a.eventType === 'PROJECT_ROLLED_BACK'
  );
  assert.equal(rollbackEvents.length, 1);
  assert.equal(rollbackEvents[0].metadata.targetRevisionId, rev1.revisionId);
  assert.equal(rollbackEvents[0].metadata.fromVersion, 2);
  assert.equal(rollbackEvents[0].metadata.toVersion, 3);
});

// ---------------------------------------------------------------------------
// 7. WORKSPACE INTEGRATION (Archived Workspace Preservation + Phase 03 Dependency Block)
// ---------------------------------------------------------------------------

test('[Simulated Store] Workspace integration: rejects invalid/archived workspace attach, preserves projects when workspace is archived, and enforces Phase 03 workspace deletion dependency', async () => {
  const h = buildTestHarness();
  h.store.seedWorkspace({ workspaceId: 'ws_active01', ownerUid: 'uid-owner', status: 'ACTIVE' });
  h.store.seedWorkspace({ workspaceId: 'ws_archived01', ownerUid: 'uid-owner', status: 'ARCHIVED' });

  // Non-existent workspace rejected
  const missingWs = await h.collection.POST(
    makeReq('/api/projects', 'POST', 'tok-owner', {
      name: 'Ghost WS Project',
      workspaceId: 'ws_does_not_exist',
    })
  );
  assert.equal(missingWs.status, 404);
  assert.equal((await missingWs.json()).code, 'WORKSPACE_NOT_FOUND');

  // Archived workspace rejected for new attach
  const archivedWsCreate = await h.collection.POST(
    makeReq('/api/projects', 'POST', 'tok-owner', {
      name: 'Archived WS Attach',
      workspaceId: 'ws_archived01',
    })
  );
  assert.equal(archivedWsCreate.status, 409);
  assert.equal((await archivedWsCreate.json()).code, 'WORKSPACE_NOT_ACTIVE');

  // Attach project to active workspace
  const project = (
    await (
      await h.collection.POST(
        makeReq('/api/projects', 'POST', 'tok-owner', {
          name: 'Workspace Bound Project',
          workspaceId: 'ws_active01',
        })
      )
    ).json()
  ).project;

  // Archive workspace -> project remains preserved and listable by workspaceId!
  const ws = h.store.workspaces.get('ws_active01')!;
  ws.workspaceStatus = 'ARCHIVED';

  const listArchivedWsProjects = await h.collection.GET(
    makeReq('/api/projects?workspaceId=ws_active01', 'GET', 'tok-owner')
  );
  assert.equal(listArchivedWsProjects.status, 200);
  const listJson = await listArchivedWsProjects.json();
  assert.equal(listJson.projects.length, 1);
  assert.equal(listJson.projects[0].projectId, project.projectId);

  // Verify Phase 03 workspace deletion orchestrator blocks deleting ws_active01 while project references it
  const wsJobs = new Map<string, WorkspaceDeletionJob>();
  const wsStoreAdapter: WorkspacesDataStore = {
    createWorkspace: async () => {
      throw new Error('unused');
    },
    getWorkspaceById: async (id) => h.store.getWorkspaceById(id),
    listWorkspacesByOwner: async () => {
      throw new Error('unused');
    },
    updateWorkspaceTransactional: async () => {
      throw new Error('unused');
    },
    updateWorkspaceLayoutTransactional: async () => {
      throw new Error('unused');
    },
    archiveWorkspaceTransactional: async () => {
      throw new Error('unused');
    },
    restoreWorkspaceTransactional: async () => {
      throw new Error('unused');
    },
    markWorkspacePendingDeletionTransactional: async ({ workspaceId }) => {
      const current = h.store.workspaces.get(workspaceId)!;
      current.workspaceStatus = 'PENDING_DELETION';
      return { ok: true, workspace: structuredClone(current) };
    },
    findWorkspaceProjectDependencies: async (workspaceId, workspaceOwnerUid) => {
      const blocks: WorkspaceDependencyBlock[] = [];
      for (const p of h.store.projects.values()) {
        if (p.workspaceId === workspaceId) {
          blocks.push({
            collection: FIRESTORE_COLLECTIONS.PROJECTS,
            resourceId: p.projectId,
            ownerUid: p.ownerId,
            belongsToAnotherUser: p.ownerId !== workspaceOwnerUid,
            reason: 'Active project references workspace.',
          });
        }
      }
      return blocks;
    },
    deleteWorkspaceDocument: async (id) => h.store.workspaces.delete(id),
    getWorkspaceDeletionJob: async (id) => wsJobs.get(id) ?? null,
    getLatestDeletionJobForWorkspace: async (wsId) =>
      Array.from(wsJobs.values()).find((j) => j.workspaceId === wsId) ?? null,
    saveWorkspaceDeletionJob: async (job) => {
      wsJobs.set(job.jobId, structuredClone(job));
    },
  };

  const blockedWsDel = await orchestrateWorkspaceDeletion(
    wsStoreAdapter,
    {
      uid: 'uid-owner',
      email: 'owner@oriv.test',
      systemRole: 'USER',
      accountStatus: 'ACTIVE',
    },
    { workspaceId: 'ws_active01' }
  );
  assert.equal(blockedWsDel.ok, false);
  if (!blockedWsDel.ok) {
    assert.equal(blockedWsDel.status, 409);
    assert.equal(blockedWsDel.code, 'WORKSPACE_DELETION_BLOCKED');
    assert.equal(blockedWsDel.job?.blockedDependencies[0]?.resourceId, project.projectId);
  }
});

// ---------------------------------------------------------------------------
// 8. SAFE PROJECT DELETION (Dependency Block, Partial Failure Retry, Revision Policy, Idempotency)
// ---------------------------------------------------------------------------

test('[Simulated Store] Project deletion: shared dependency blocking, revision cleanup vs retention policy, retry recovery, and idempotency', async () => {
  const h = buildTestHarness();

  const projPrimary = (
    await (
      await h.collection.POST(
        makeReq('/api/projects', 'POST', 'tok-owner', { name: 'Deletable Project' })
      )
    ).json()
  ).project;

  const projSibling = (
    await (
      await h.collection.POST(
        makeReq('/api/projects', 'POST', 'tok-owner', { name: 'Sibling Preserved Project' })
      )
    ).json()
  ).project;

  // Create revisions on both projects to verify unrelated sibling revisions are never touched
  await h.revisions.POST(
    makeReq(`/api/projects/${projPrimary.projectId}/revisions`, 'POST', 'tok-owner', {
      label: 'Primary Rev 1',
    }),
    { params: Promise.resolve({ id: projPrimary.projectId }) }
  );
  await h.revisions.POST(
    makeReq(`/api/projects/${projSibling.projectId}/revisions`, 'POST', 'tok-owner', {
      label: 'Sibling Rev 1',
    }),
    { params: Promise.resolve({ id: projSibling.projectId }) }
  );

  // Add shared classroom submission dependency -> deletion must block with 409 and preserve project
  h.store.dependenciesByProject.set(projPrimary.projectId, [
    {
      collection: FIRESTORE_COLLECTIONS.SUBMISSIONS,
      resourceId: 'sub_lab01',
      ownerUid: 'uid-owner',
      belongsToAnotherUser: false,
      reason: 'Active classroom submission references this project.',
    },
  ]);

  const blockedRes = await h.detail.DELETE(
    makeReq(`/api/projects/${projPrimary.projectId}`, 'DELETE', 'tok-owner', {
      reason: 'Cleanup',
      revisionPolicy: 'DELETE_REVISIONS',
    }),
    { params: Promise.resolve({ id: projPrimary.projectId }) }
  );
  assert.equal(blockedRes.status, 409);
  const blockedJson = await blockedRes.json();
  assert.equal(blockedJson.code, 'PROJECT_DELETION_BLOCKED');
  assert.equal(blockedJson.job.status, 'BLOCKED');
  assert.ok(await h.store.getProjectById(projPrimary.projectId));

  // Clear dependency, simulate mid-flight failure on delete_project_document -> 202 PARTIAL_FAILURE
  h.store.dependenciesByProject.delete(projPrimary.projectId);
  h.store.failDeleteDocumentOnce = true;

  const partialRes = await h.detail.DELETE(
    makeReq(`/api/projects/${projPrimary.projectId}`, 'DELETE', 'tok-owner', {
      retryJobId: blockedJson.job.jobId,
      revisionPolicy: 'DELETE_REVISIONS',
    }),
    { params: Promise.resolve({ id: projPrimary.projectId }) }
  );
  assert.equal(partialRes.status, 202);
  const partialJson = await partialRes.json();
  assert.equal(partialJson.deleted, false);
  assert.equal(partialJson.job.status, 'PARTIAL_FAILURE');
  assert.equal(partialJson.job.failedSteps[0].step, 'delete_project_document');
  assert.equal(partialJson.job.deletedRevisionsCount, 1);

  // Retry using retryJobId -> completes cleanly without re-running completed steps
  const retryCompleteRes = await h.detail.DELETE(
    makeReq(`/api/projects/${projPrimary.projectId}`, 'DELETE', 'tok-owner', {
      retryJobId: partialJson.job.jobId,
    }),
    { params: Promise.resolve({ id: projPrimary.projectId }) }
  );
  assert.equal(retryCompleteRes.status, 200);
  const retryCompleteJson = await retryCompleteRes.json();
  assert.equal(retryCompleteJson.deleted, true);
  assert.equal(retryCompleteJson.job.status, 'COMPLETED');
  assert.equal(retryCompleteJson.idempotentReplay, false);
  assert.equal(await h.store.getProjectById(projPrimary.projectId), null);
  assert.equal(await h.store.countRevisionsForProject(projPrimary.projectId), 0);

  // Unrelated sibling project & its revision are completely untouched
  assert.ok(await h.store.getProjectById(projSibling.projectId));
  assert.equal(await h.store.countRevisionsForProject(projSibling.projectId), 1);

  // Idempotent replay after completion returns 200 with idempotentReplay: true
  const idempotentRes = await h.detail.DELETE(
    makeReq(`/api/projects/${projPrimary.projectId}`, 'DELETE', 'tok-owner'),
    { params: Promise.resolve({ id: projPrimary.projectId }) }
  );
  assert.equal(idempotentRes.status, 200);
  assert.equal((await idempotentRes.json()).idempotentReplay, true);

  // Verify RETAIN_AUDIT_SUMMARY policy preserves revision records with RETAINED_AFTER_DELETE status
  const retainDelRes = await h.detail.DELETE(
    makeReq(`/api/projects/${projSibling.projectId}`, 'DELETE', 'tok-owner', {
      revisionPolicy: 'RETAIN_AUDIT_SUMMARY',
    }),
    { params: Promise.resolve({ id: projSibling.projectId }) }
  );
  assert.equal(retainDelRes.status, 200);
  const retainDelJson = await retainDelRes.json();
  assert.equal(retainDelJson.job.retainedRevisionsCount, 1);
  const siblingRevs = Array.from(h.store.revisions.values()).filter(
    (r) => r.projectId === projSibling.projectId
  );
  assert.equal(siblingRevs.length, 1);
  assert.equal(siblingRevs[0].retentionStatus, 'RETAINED_AFTER_DELETE');
});

// ---------------------------------------------------------------------------
// 9. REAL RUNTIME, SCHEMA, RULES & INDEXES INTEGRITY CHECK (Non-Mocked)
// ---------------------------------------------------------------------------

test('[Real Runtime & Schema] Phase 04 collections, blueprint, firestore.rules, firestore.indexes.json, and SHA-256 revision checksums are consistent', () => {
  const root = process.cwd();

  // 1. Real SHA-256 integrity checksum determinism
  const snapshot: ProjectMetadataSnapshot = {
    name: 'Real Checksum Project',
    description: 'Deterministic hash verification',
    projectType: 'embedded-firmware',
    language: 'cpp',
    framework: 'arduino',
    board: TargetBoard.ARDUINO_UNO,
    visibility: ProjectVisibility.PRIVATE,
    workspaceId: 'ws_demo01',
    tags: ['avr', 'blink'],
    mainFile: 'sketch.ino',
  };
  const hash1 = computeRevisionChecksum(snapshot);
  const hash2 = computeRevisionChecksum({ ...snapshot });
  assert.equal(hash1.length, 64);
  assert.equal(hash1, hash2);

  const validRevision: ProjectRevisionRecord = {
    revisionId: 'rev_1234567890abcdef',
    projectId: 'proj_1234567890abcdef',
    ownerUid: 'uid-owner',
    authorUid: 'uid-owner',
    revisionNumber: 1,
    projectVersionAtCapture: 1,
    label: 'Initial',
    notes: '',
    snapshot,
    integrityHash: hash1,
    retentionStatus: 'ACTIVE',
    createdAt: new Date().toISOString(),
  };
  assert.equal(verifyRevisionIntegrity(validRevision), true);
  assert.equal(
    verifyRevisionIntegrity({
      ...validRevision,
      snapshot: { ...snapshot, name: 'Modified' },
    }),
    false
  );

  // 2. Collection registry check
  assert.equal(FIRESTORE_COLLECTIONS.PROJECT_REVISIONS, 'projectRevisions');
  assert.equal(FIRESTORE_COLLECTIONS.PROJECT_ACTIVITY, 'projectActivity');
  assert.equal(FIRESTORE_COLLECTIONS.PROJECT_DELETION_JOBS, 'projectDeletionJobs');

  // 3. Blueprint check
  const blueprint = JSON.parse(
    fs.readFileSync(path.resolve(root, 'firebase-blueprint.json'), 'utf8')
  );
  assert.ok(blueprint.entities.Project.properties.ownerUid);
  assert.ok(blueprint.entities.Project.properties.status);
  assert.ok(blueprint.entities.Project.properties.version);
  assert.ok(blueprint.entities.ProjectRevision);
  assert.ok(blueprint.entities.ProjectActivity);
  assert.ok(blueprint.entities.ProjectDeletionJob);
  assert.ok(blueprint.firestore['/projectRevisions/{revisionId}']);
  assert.ok(blueprint.firestore['/projectActivity/{activityId}']);
  assert.ok(blueprint.firestore['/projectDeletionJobs/{jobId}']);

  // 4. Local Firestore rules check
  const rules = fs.readFileSync(path.resolve(root, 'firestore.rules'), 'utf8');
  assert.ok(rules.includes('function isValidProjectId('));
  assert.ok(rules.includes('match /projectRevisions/{revisionId}'));
  assert.ok(rules.includes('match /projectActivity/{activityId}'));
  assert.ok(rules.includes('match /projectDeletionJobs/{jobId}'));

  // 5. Local Firestore indexes check
  const indexes = JSON.parse(
    fs.readFileSync(path.resolve(root, 'firestore.indexes.json'), 'utf8')
  );
  const groups = new Set(
    indexes.indexes.map((idx: { collectionGroup: string }) => idx.collectionGroup)
  );
  assert.ok(groups.has('projects'));
  assert.ok(groups.has('projectRevisions'));
  assert.ok(groups.has('projectActivity'));
  assert.ok(groups.has('projectDeletionJobs'));
});
