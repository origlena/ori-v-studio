import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import {
  AuthRateLimiter,
  type RateLimitStore,
} from '@/server/auth/rate-limiter';
import type { AuthGuardDependencies } from '@/server/auth/auth-guard';
import {
  MAX_LAYOUT_PAYLOAD_BYTES,
  type WorkspaceActor,
  type WorkspaceDeletionJob,
  type WorkspaceDependencyBlock,
  type WorkspaceDocument,
  type WorkspaceLayout,
  type WorkspaceLayoutPatch,
  type WorkspacePaginatedResponse,
  type WorkspacePermission,
  type WorkspaceSettings,
  type WorkspaceStatus,
  type WorkspaceSummary,
  type WorkspaceUpdatePatch,
  type WorkspacesDataStore,
} from '@/server/workspaces/types';
import {
  migrateAndMergeWorkspaceLayout,
  migrateAndMergeWorkspaceSettings,
  workspaceLayoutPatchSchema,
} from '@/server/workspaces/validation';
import {
  createWorkspaceDetailRouteHandlers,
  createWorkspaceLayoutRouteHandlers,
  createWorkspaceRestoreRouteHandlers,
  createWorkspacesCollectionRouteHandlers,
} from '@/server/workspaces/route-handlers';
import {
  GET as prodWorkspacesGet,
  POST as prodWorkspacesPost,
} from '@/app/api/workspaces/route';
import {
  GET as prodWorkspaceDetailGet,
  PATCH as prodWorkspaceDetailPatch,
  DELETE as prodWorkspaceDetailDelete,
} from '@/app/api/workspaces/[workspaceId]/route';
import {
  GET as prodWorkspaceLayoutGet,
  PATCH as prodWorkspaceLayoutPatch,
} from '@/app/api/workspaces/[workspaceId]/layout/route';
import { POST as prodWorkspaceRestorePost } from '@/app/api/workspaces/[workspaceId]/restore/route';

/**
 * In-memory transactional test double implementing `WorkspacesDataStore`
 * for deterministic unit and integration testing without external cloud I/O.
 */
class InMemoryWorkspacesDataStore implements WorkspacesDataStore {
  workspaces = new Map<string, WorkspaceDocument>();
  deletionJobs = new Map<string, WorkspaceDeletionJob>();
  projects = new Map<string, { projectId: string; ownerId: string; workspaceId?: string }>();
  failDeleteOnce = false;
  private seq = 1;

  private nextIso(): string {
    const base = Date.UTC(2026, 11, 14, 18, 0, 0) + this.seq * 1000;
    this.seq += 1;
    return new Date(base).toISOString();
  }

  async createWorkspace(input: {
    workspaceId: string;
    ownerUid: string;
    name: string;
    description: string;
    settings: WorkspaceSettings;
    layout: WorkspaceLayout;
  }): Promise<WorkspaceDocument> {
    const now = this.nextIso();
    const doc: WorkspaceDocument = {
      workspaceId: input.workspaceId,
      ownerUid: input.ownerUid,
      name: input.name,
      description: input.description,
      workspaceStatus: 'ACTIVE',
      settings: structuredClone(input.settings),
      layout: {
        ...structuredClone(input.layout),
        layoutVersion: 1,
        updatedAt: now,
      },
      version: 1,
      archivedAt: null,
      archivedBy: null,
      createdAt: now,
      updatedAt: now,
    };
    this.workspaces.set(doc.workspaceId, doc);
    return structuredClone(doc);
  }

  async getWorkspaceById(workspaceId: string): Promise<WorkspaceDocument | null> {
    const ws = this.workspaces.get(workspaceId);
    return ws ? structuredClone(ws) : null;
  }

  async listWorkspacesByOwner(input: {
    ownerUid: string;
    limit: number;
    cursor?: string;
    status?: WorkspaceStatus;
    search?: string;
    includeArchived?: boolean;
  }): Promise<WorkspacePaginatedResponse<WorkspaceSummary>> {
    const searchLower = input.search?.trim().toLowerCase() ?? '';
    let filtered = Array.from(this.workspaces.values())
      .filter((ws) => ws.ownerUid === input.ownerUid)
      .filter((ws) => ws.workspaceStatus !== 'DELETED' && ws.workspaceStatus !== 'PENDING_DELETION')
      .filter((ws) => {
        if (input.status) return ws.workspaceStatus === input.status;
        if (!input.includeArchived && ws.workspaceStatus === 'ARCHIVED') return false;
        return true;
      })
      .filter((ws) => {
        if (!searchLower) return true;
        return `${ws.workspaceId} ${ws.name} ${ws.description}`.toLowerCase().includes(searchLower);
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    if (input.cursor) {
      const idx = filtered.findIndex((w) => w.workspaceId === input.cursor);
      filtered = idx >= 0 ? filtered.slice(idx + 1) : [];
    }

    const hasMore = filtered.length > input.limit;
    const slice = filtered.slice(0, input.limit);
    const items: WorkspaceSummary[] = slice.map((w) => ({
      workspaceId: w.workspaceId,
      ownerUid: w.ownerUid,
      name: w.name,
      description: w.description,
      workspaceStatus: w.workspaceStatus,
      version: w.version,
      layoutVersion: w.layout.layoutVersion,
      archivedAt: w.archivedAt,
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
    }));

    return {
      items,
      nextCursor: hasMore && items.length > 0 ? items[items.length - 1].workspaceId : null,
      hasMore,
      count: items.length,
    };
  }

  async updateWorkspaceTransactional(input: {
    workspaceId: string;
    patch: WorkspaceUpdatePatch;
    actorUid: string;
    expectedVersion?: number;
  }) {
    const existing = this.workspaces.get(input.workspaceId);
    if (!existing) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Workspace not found.' };
    }
    if (existing.workspaceStatus === 'DELETED' || existing.workspaceStatus === 'PENDING_DELETION') {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        message: `Workspace cannot be updated while status is ${existing.workspaceStatus}.`,
      };
    }
    if (
      typeof input.expectedVersion === 'number' &&
      existing.version !== input.expectedVersion
    ) {
      return {
        ok: false as const,
        code: 'VERSION_CONFLICT' as const,
        currentVersion: existing.version,
        message: `Workspace version mismatch: expected ${input.expectedVersion}, current is ${existing.version}.`,
      };
    }

    const now = this.nextIso();
    const changedFields: string[] = [];
    const next = structuredClone(existing);

    if (input.patch.name !== undefined) {
      next.name = input.patch.name;
      changedFields.push('name');
    }
    if (input.patch.description !== undefined) {
      next.description = input.patch.description;
      changedFields.push('description');
    }
    if (input.patch.settings !== undefined) {
      next.settings = migrateAndMergeWorkspaceSettings(existing.settings, input.patch.settings);
      changedFields.push('settings');
    }
    if (input.patch.workspaceStatus !== undefined) {
      next.workspaceStatus = input.patch.workspaceStatus;
      if (input.patch.workspaceStatus === 'ARCHIVED') {
        next.archivedAt = now;
        next.archivedBy = input.actorUid;
      } else {
        next.archivedAt = null;
        next.archivedBy = null;
      }
      changedFields.push('workspaceStatus');
    }

    next.version = existing.version + 1;
    next.updatedAt = now;
    this.workspaces.set(input.workspaceId, next);
    return { ok: true as const, workspace: structuredClone(next), changedFields };
  }

  async updateWorkspaceLayoutTransactional(input: {
    workspaceId: string;
    layoutPatch: WorkspaceLayoutPatch;
    expectedLayoutVersion?: number;
  }) {
    const existing = this.workspaces.get(input.workspaceId);
    if (!existing) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Workspace not found.' };
    }
    if (existing.workspaceStatus !== 'ACTIVE') {
      return {
        ok: false as const,
        code: 'WORKSPACE_NOT_ACTIVE' as const,
        message: `Layout cannot be modified while workspace is ${existing.workspaceStatus}.`,
      };
    }
    if (
      typeof input.expectedLayoutVersion === 'number' &&
      existing.layout.layoutVersion !== input.expectedLayoutVersion
    ) {
      return {
        ok: false as const,
        code: 'LAYOUT_VERSION_CONFLICT' as const,
        currentLayoutVersion: existing.layout.layoutVersion,
        message: `Layout version mismatch: expected ${input.expectedLayoutVersion}, current is ${existing.layout.layoutVersion}.`,
      };
    }

    const now = this.nextIso();
    const next = structuredClone(existing);
    next.layout = migrateAndMergeWorkspaceLayout(existing.layout, input.layoutPatch, now, true);
    next.version = existing.version + 1;
    next.updatedAt = now;
    this.workspaces.set(input.workspaceId, next);

    return {
      ok: true as const,
      layout: structuredClone(next.layout),
      workspaceVersion: next.version,
    };
  }

  async archiveWorkspaceTransactional(input: { workspaceId: string; actorUid: string }) {
    const existing = this.workspaces.get(input.workspaceId);
    if (!existing) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Workspace not found.' };
    }
    if (existing.workspaceStatus === 'ARCHIVED') {
      return { ok: true as const, workspace: structuredClone(existing), alreadyArchived: true };
    }
    if (existing.workspaceStatus !== 'ACTIVE') {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        message: `Cannot archive workspace in status ${existing.workspaceStatus}.`,
      };
    }
    const now = this.nextIso();
    const next = structuredClone(existing);
    next.workspaceStatus = 'ARCHIVED';
    next.archivedAt = now;
    next.archivedBy = input.actorUid;
    next.version += 1;
    next.updatedAt = now;
    this.workspaces.set(input.workspaceId, next);
    return { ok: true as const, workspace: structuredClone(next), alreadyArchived: false };
  }

  async restoreWorkspaceTransactional(input: { workspaceId: string; actorUid: string }) {
    const existing = this.workspaces.get(input.workspaceId);
    if (!existing) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Workspace not found.' };
    }
    if (existing.workspaceStatus === 'ACTIVE') {
      return { ok: true as const, workspace: structuredClone(existing), alreadyActive: true };
    }
    if (existing.workspaceStatus !== 'ARCHIVED') {
      return {
        ok: false as const,
        code: 'INVALID_STATE' as const,
        message: `Cannot restore workspace from status ${existing.workspaceStatus}.`,
      };
    }
    const now = this.nextIso();
    const next = structuredClone(existing);
    next.workspaceStatus = 'ACTIVE';
    next.archivedAt = null;
    next.archivedBy = null;
    next.version += 1;
    next.updatedAt = now;
    this.workspaces.set(input.workspaceId, next);
    return { ok: true as const, workspace: structuredClone(next), alreadyActive: false };
  }

  async markWorkspacePendingDeletionTransactional(input: {
    workspaceId: string;
    actorUid: string;
  }) {
    const existing = this.workspaces.get(input.workspaceId);
    if (!existing) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Workspace not found.' };
    }
    const now = this.nextIso();
    const next = structuredClone(existing);
    next.workspaceStatus = 'PENDING_DELETION';
    next.version += 1;
    next.updatedAt = now;
    this.workspaces.set(input.workspaceId, next);
    return { ok: true as const, workspace: structuredClone(next) };
  }

  async findWorkspaceProjectDependencies(
    workspaceId: string,
    workspaceOwnerUid: string
  ): Promise<WorkspaceDependencyBlock[]> {
    const blocks: WorkspaceDependencyBlock[] = [];
    for (const proj of this.projects.values()) {
      if (proj.workspaceId !== workspaceId) continue;
      const belongsToAnotherUser = proj.ownerId !== workspaceOwnerUid;
      blocks.push({
        collection: FIRESTORE_COLLECTIONS.PROJECTS,
        resourceId: proj.projectId,
        ownerUid: proj.ownerId,
        belongsToAnotherUser,
        reason: belongsToAnotherUser
          ? 'Project belongs to another user and cannot be deleted or orphaned.'
          : 'Active project references this workspace.',
      });
    }
    return blocks;
  }

  async deleteWorkspaceDocument(workspaceId: string): Promise<boolean> {
    if (this.failDeleteOnce) {
      this.failDeleteOnce = false;
      throw new Error('Simulated transient Firestore write error deleting workspace.');
    }
    return this.workspaces.delete(workspaceId);
  }

  async getWorkspaceDeletionJob(jobId: string): Promise<WorkspaceDeletionJob | null> {
    const job = this.deletionJobs.get(jobId);
    return job ? structuredClone(job) : null;
  }

  async getLatestDeletionJobForWorkspace(
    workspaceId: string
  ): Promise<WorkspaceDeletionJob | null> {
    const matching = Array.from(this.deletionJobs.values())
      .filter((j) => j.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return matching[0] ? structuredClone(matching[0]) : null;
  }

  async saveWorkspaceDeletionJob(job: WorkspaceDeletionJob): Promise<void> {
    this.deletionJobs.set(job.jobId, structuredClone(job));
  }
}

interface ActorFixture {
  uid: string;
  email: string;
  systemRole?: 'USER' | 'ADMIN' | 'SUPER_ADMIN';
  accountStatus?: 'ACTIVE' | 'SUSPENDED' | 'PENDING_DELETION' | 'DELETED';
  explicitGrants?: Record<string, WorkspacePermission>;
}

function buildTestHarness(fixtures: Record<string, ActorFixture>) {
  const store = new InMemoryWorkspacesDataStore();

  const allowAllStore: RateLimitStore = {
    mode: 'custom-store',
    consume: async (_keyHash, rule, nowMs) => ({
      allowed: true,
      remaining: Math.max(0, rule.capacity - 1),
      resetAtMs: nowMs + rule.windowMs,
      retryAfterSeconds: 0,
    }),
  };

  const guardDeps: AuthGuardDependencies = {
    rateLimiter: new AuthRateLimiter({
      store: allowAllStore,
      config: { ipMax: 500, uidMax: 500 },
    }),
    verifyIdToken: async (token: string) => {
      const f = fixtures[token];
      if (!f) {
        return {
          ok: false,
          code: 'INVALID_TOKEN' as const,
          message: 'Invalid bearer token.',
        };
      }
      const nowSec = Math.floor(Date.now() / 1000);
      return {
        ok: true,
        revocationChecked: true,
        decoded: {
          uid: f.uid,
          sub: f.uid,
          aud: 'analytical-portfolio-xqmt3',
          iss: 'https://securetoken.google.com/analytical-portfolio-xqmt3',
          email: f.email,
          email_verified: true,
          auth_time: nowSec,
          iat: nowSec,
          exp: nowSec + 3600,
          firebase: { identities: {}, sign_in_provider: 'password' },
        },
      };
    },
    verifySessionCookie: async () => ({
      ok: false,
      code: 'INVALID_TOKEN' as const,
      message: 'No session cookie.',
    }),
  };

  const resolveActor = async (authUser: { uid: string; email: string | null }): Promise<WorkspaceActor> => {
    const match = Object.values(fixtures).find((f) => f.uid === authUser.uid);
    return {
      uid: authUser.uid,
      email: authUser.email,
      systemRole: match?.systemRole ?? 'USER',
      accountStatus: match?.accountStatus ?? 'ACTIVE',
      ...(match?.explicitGrants ? { explicitGrants: match.explicitGrants } : {}),
    };
  };

  const deps = { getStore: () => store, resolveActor, guardDeps };
  return {
    store,
    collection: createWorkspacesCollectionRouteHandlers(deps),
    detail: createWorkspaceDetailRouteHandlers(deps),
    layout: createWorkspaceLayoutRouteHandlers(deps),
    restore: createWorkspaceRestoreRouteHandlers(deps),
  };
}

function makeReq(
  url: string,
  options: { method?: string; token?: string; body?: unknown; origin?: string } = {}
): NextRequest {
  const headers = new Headers();
  if (options.token) headers.set('authorization', `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  if (options.method && options.method !== 'GET') {
    headers.set('origin', options.origin ?? 'http://localhost:3000');
    headers.set('host', 'localhost:3000');
  }
  return new NextRequest(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

// ============================================================================
// 1. WORKSPACE LIFECYCLE TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] LIFECYCLE: creates, retrieves, updates, lists with pagination, archives, restores, deletes, and is idempotent', async () => {
  const h = buildTestHarness({
    'tok-owner': { uid: 'uid_owner', email: 'owner@oriv.dev' },
  });

  // Create 3 workspaces
  const createdIds: string[] = [];
  for (const name of ['Robotics Lab', 'ESP32 Sensor Grid', 'Power Bench']) {
    const res = await h.collection.POST(
      makeReq('http://localhost:3000/api/workspaces', {
        method: 'POST',
        token: 'tok-owner',
        body: { name, description: `Description for ${name}` },
      })
    );
    assert.equal(res.status, 201);
    const json = await res.json();
    assert.ok(json.workspace.workspaceId.startsWith('ws_'));
    assert.equal(json.workspace.ownerUid, 'uid_owner');
    assert.equal(json.workspace.workspaceStatus, 'ACTIVE');
    assert.equal(json.workspace.version, 1);
    assert.equal(json.workspace.layout.layoutVersion, 1);
    assert.equal(json.permission, 'OWNER');
    createdIds.push(json.workspace.workspaceId);
  }

  const targetId = createdIds[0];

  // Retrieve single workspace
  const getRes = await h.detail.GET(
    makeReq(`http://localhost:3000/api/workspaces/${targetId}`, { token: 'tok-owner' }),
    { params: Promise.resolve({ workspaceId: targetId }) }
  );
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.workspace.name, 'Robotics Lab');

  // Update metadata with optimistic concurrency
  const patchRes = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${targetId}`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { name: 'Robotics Lab v2', description: 'Updated lab bench', expectedVersion: 1 },
    }),
    { params: Promise.resolve({ workspaceId: targetId }) }
  );
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  assert.equal(patchJson.workspace.version, 2);
  assert.equal(patchJson.workspace.name, 'Robotics Lab v2');

  // Paginated list (limit=2)
  const listPage1 = await h.collection.GET(
    makeReq('http://localhost:3000/api/workspaces?limit=2', { token: 'tok-owner' })
  );
  assert.equal(listPage1.status, 200);
  const p1 = await listPage1.json();
  assert.equal(p1.workspaces.length, 2);
  assert.equal(p1.pagination.hasMore, true);

  const listPage2 = await h.collection.GET(
    makeReq(
      `http://localhost:3000/api/workspaces?limit=2&cursor=${encodeURIComponent(p1.pagination.nextCursor)}`,
      { token: 'tok-owner' }
    )
  );
  const p2 = await listPage2.json();
  assert.equal(p2.workspaces.length, 1);
  assert.equal(p2.pagination.hasMore, false);

  // Archive -> excluded from default list, visible with includeArchived=true
  const archRes = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${targetId}`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { workspaceStatus: 'ARCHIVED' },
    }),
    { params: Promise.resolve({ workspaceId: targetId }) }
  );
  assert.equal(archRes.status, 200);
  assert.equal((await archRes.json()).workspace.workspaceStatus, 'ARCHIVED');

  const activeOnlyRes = await h.collection.GET(
    makeReq('http://localhost:3000/api/workspaces', { token: 'tok-owner' })
  );
  assert.equal((await activeOnlyRes.json()).workspaces.length, 2);

  const withArchRes = await h.collection.GET(
    makeReq('http://localhost:3000/api/workspaces?includeArchived=true', { token: 'tok-owner' })
  );
  assert.equal((await withArchRes.json()).workspaces.length, 3);

  // Restore + idempotent second restore
  const restoreRes1 = await h.restore.POST(
    makeReq(`http://localhost:3000/api/workspaces/${targetId}/restore`, {
      method: 'POST',
      token: 'tok-owner',
    }),
    { params: Promise.resolve({ workspaceId: targetId }) }
  );
  assert.equal(restoreRes1.status, 200);
  const r1 = await restoreRes1.json();
  assert.equal(r1.alreadyActive, false);
  assert.equal(r1.workspace.workspaceStatus, 'ACTIVE');

  const restoreRes2 = await h.restore.POST(
    makeReq(`http://localhost:3000/api/workspaces/${targetId}/restore`, {
      method: 'POST',
      token: 'tok-owner',
    }),
    { params: Promise.resolve({ workspaceId: targetId }) }
  );
  assert.equal(restoreRes2.status, 200);
  assert.equal((await restoreRes2.json()).alreadyActive, true);

  // Permanent deletion + idempotent replay
  const delRes1 = await h.detail.DELETE(
    makeReq(`http://localhost:3000/api/workspaces/${targetId}`, {
      method: 'DELETE',
      token: 'tok-owner',
      body: { reason: 'No longer needed' },
    }),
    { params: Promise.resolve({ workspaceId: targetId }) }
  );
  assert.equal(delRes1.status, 200);
  const d1 = await delRes1.json();
  assert.equal(d1.deleted, true);
  assert.equal(d1.job.status, 'COMPLETED');
  assert.equal(d1.idempotentReplay, false);

  const delRes2 = await h.detail.DELETE(
    makeReq(`http://localhost:3000/api/workspaces/${targetId}`, {
      method: 'DELETE',
      token: 'tok-owner',
      body: { retryJobId: d1.job.jobId },
    }),
    { params: Promise.resolve({ workspaceId: targetId }) }
  );
  assert.equal(delRes2.status, 200);
  assert.equal((await delRes2.json()).idempotentReplay, true);
});

// ============================================================================
// 2. OWNERSHIP & ISOLATION TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] OWNERSHIP: enforces cross-user isolation, blocks UID spoofing, unauthorized mutations, and invalid workspace IDs', async () => {
  const h = buildTestHarness({
    'tok-alice': { uid: 'uid_alice', email: 'alice@oriv.dev' },
    'tok-bob': { uid: 'uid_bob', email: 'bob@oriv.dev' },
  });

  // UID spoofing on create rejected
  const spoofCreate = await h.collection.POST(
    makeReq('http://localhost:3000/api/workspaces', {
      method: 'POST',
      token: 'tok-bob',
      body: { name: 'Spoofed WS', ownerUid: 'uid_alice' },
    })
  );
  assert.equal(spoofCreate.status, 400);
  assert.equal((await spoofCreate.json()).code, 'IMMUTABLE_FIELD_MODIFICATION');

  // Alice creates a private workspace
  const aliceWsRes = await h.collection.POST(
    makeReq('http://localhost:3000/api/workspaces', {
      method: 'POST',
      token: 'tok-alice',
      body: { name: 'Alice Private Bench' },
    })
  );
  const wsId = (await aliceWsRes.json()).workspace.workspaceId as string;

  // Bob knows Alice's exact workspaceId -> blocked across GET, PATCH, layout PATCH, restore, DELETE
  const bobGet = await h.detail.GET(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}`, { token: 'tok-bob' }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(bobGet.status, 403);
  assert.equal((await bobGet.json()).code, 'WORKSPACE_ACCESS_DENIED');

  const bobPatch = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}`, {
      method: 'PATCH',
      token: 'tok-bob',
      body: { name: 'Hijacked' },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(bobPatch.status, 403);

  const bobLayoutPatch = await h.layout.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, {
      method: 'PATCH',
      token: 'tok-bob',
      body: { activePreset: 'compact' },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(bobLayoutPatch.status, 403);

  const bobDelete = await h.detail.DELETE(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}`, {
      method: 'DELETE',
      token: 'tok-bob',
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(bobDelete.status, 403);

  // Invalid workspaceId format rejected with 400
  const invalidIdRes = await h.detail.GET(
    makeReq('http://localhost:3000/api/workspaces/..%2Fbad', { token: 'tok-alice' }),
    { params: Promise.resolve({ workspaceId: '../bad' }) }
  );
  assert.equal(invalidIdRes.status, 400);
  assert.equal((await invalidIdRes.json()).code, 'INVALID_WORKSPACE_ID');

  // Bob's workspace list never includes Alice's workspace
  const bobList = await h.collection.GET(
    makeReq('http://localhost:3000/api/workspaces', { token: 'tok-bob' })
  );
  assert.equal((await bobList.json()).workspaces.length, 0);
});

// ============================================================================
// 3. SETTINGS VALIDATION & MIGRATION TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] SETTINGS: applies defaults, validates updates, blocks arbitrary field injection, and supports backward-compatible migration', async () => {
  const h = buildTestHarness({
    'tok-owner': { uid: 'uid_owner', email: 'owner@oriv.dev' },
  });

  const createRes = await h.collection.POST(
    makeReq('http://localhost:3000/api/workspaces', {
      method: 'POST',
      token: 'tok-owner',
      body: { name: 'Settings Test Lab' },
    })
  );
  const created = (await createRes.json()).workspace as WorkspaceDocument;
  assert.equal(created.settings.defaultBoard, 'arduino-uno');
  assert.equal(created.settings.gridSizePx, 24);
  assert.equal(created.settings.editor.fontSize, 14);
  assert.equal(created.settings.editor.tabSize, 2);

  // Valid nested settings update
  const validPatch = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${created.workspaceId}`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: {
        settings: {
          defaultBoard: 'esp32-devkit',
          gridSizePx: 16,
          editor: { theme: 'light', fontSize: 16, tabSize: 4, wordWrap: true },
        },
      },
    }),
    { params: Promise.resolve({ workspaceId: created.workspaceId }) }
  );
  assert.equal(validPatch.status, 200);
  const updated = (await validPatch.json()).workspace as WorkspaceDocument;
  assert.equal(updated.settings.defaultBoard, 'esp32-devkit');
  assert.equal(updated.settings.gridSizePx, 16);
  assert.equal(updated.settings.editor.tabSize, 4);
  assert.equal(updated.settings.editor.minimap, false); // preserved default

  // Invalid settings value rejected
  const invalidSettings = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${created.workspaceId}`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { settings: { gridSizePx: 999 } },
    }),
    { params: Promise.resolve({ workspaceId: created.workspaceId }) }
  );
  assert.equal(invalidSettings.status, 400);

  // Arbitrary field injection rejected by strict Zod schema
  const injectedField = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${created.workspaceId}`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { settings: { injectedAdminFlag: true } },
    }),
    { params: Promise.resolve({ workspaceId: created.workspaceId }) }
  );
  assert.equal(injectedField.status, 400);

  // Backward-compatible migration of legacy/partial settings
  const migrated = migrateAndMergeWorkspaceSettings(
    { defaultBoard: 'arduino-nano' } as Partial<WorkspaceSettings>
  );
  assert.equal(migrated.schemaVersion, 1);
  assert.equal(migrated.defaultBoard, 'arduino-nano');
  assert.equal(migrated.snapToGrid, true);
  assert.equal(migrated.editor.fontSize, 14);
});

// ============================================================================
// 4. LAYOUT PERSISTENCE, CONCURRENCY & SAFETY TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] LAYOUT: saves/restores layout, enforces optimistic concurrency, rejects invalid/unsafe/oversized payloads', async () => {
  const h = buildTestHarness({
    'tok-owner': { uid: 'uid_owner', email: 'owner@oriv.dev' },
  });

  const createRes = await h.collection.POST(
    makeReq('http://localhost:3000/api/workspaces', {
      method: 'POST',
      token: 'tok-owner',
      body: { name: 'Layout Bench' },
    })
  );
  const wsId = (await createRes.json()).workspace.workspaceId as string;

  // Save valid layout update (version 1 -> 2)
  const saveRes = await h.layout.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: {
        activePreset: 'hardware-focus',
        panelVisibility: { console: false, inspector: true },
        panelSizes: { leftSidebarWidth: 300, rightEditorWidth: 480, consoleHeight: 220 },
        panelOrder: ['canvas', 'components', 'editor', 'inspector', 'console'],
        editorLayout: { splitDirection: 'vertical', bottomPanelTab: 'netlist' },
        viewport: { zoom: 1.25, panX: 120, panY: -40, showGrid: false },
        expectedLayoutVersion: 1,
      },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.equal(saved.layout.layoutVersion, 2);
  assert.equal(saved.layout.activePreset, 'hardware-focus');
  assert.equal(saved.layout.viewport.zoom, 1.25);

  // Restore saved layout via GET
  const getLayoutRes = await h.layout.GET(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, { token: 'tok-owner' }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(getLayoutRes.status, 200);
  const restored = (await getLayoutRes.json()).layout as WorkspaceLayout;
  assert.equal(restored.layoutVersion, 2);
  assert.equal(restored.panelSizes.leftSidebarWidth, 300);
  assert.deepEqual(restored.panelOrder, ['canvas', 'components', 'editor', 'inspector', 'console']);

  // Concurrent updates with same expectedLayoutVersion=2 -> one 200, one 409 conflict
  const [c1, c2] = await Promise.all([
    h.layout.PATCH(
      makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, {
        method: 'PATCH',
        token: 'tok-owner',
        body: { activePreset: 'code-focus', expectedLayoutVersion: 2 },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    ),
    h.layout.PATCH(
      makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, {
        method: 'PATCH',
        token: 'tok-owner',
        body: { activePreset: 'compact', expectedLayoutVersion: 2 },
      }),
      { params: Promise.resolve({ workspaceId: wsId }) }
    ),
  ]);
  assert.deepEqual([c1.status, c2.status].sort((a, b) => a - b), [200, 409]);
  const conflictRes = c1.status === 409 ? c1 : c2;
  const conflictBody = await conflictRes.json();
  assert.equal(conflictBody.code, 'LAYOUT_VERSION_CONFLICT');
  assert.equal(conflictBody.currentLayoutVersion, 3);

  // Duplicate panelOrder rejected
  const dupOrderRes = await h.layout.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { panelOrder: ['canvas', 'canvas'] },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(dupOrderRes.status, 400);

  // Executable script injection rejected
  const scriptRes = await h.layout.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { activePreset: '<script>alert(1)</script>' },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(scriptRes.status, 400);
  assert.equal((await scriptRes.json()).code, 'UNSAFE_LAYOUT_CONTENT');

  // Oversized payload (> 16 KiB) rejected with 413
  const hugePayload = {
    activePreset: 'standard',
    extra: 'x'.repeat(MAX_LAYOUT_PAYLOAD_BYTES + 256),
  };
  const oversizedRes = await h.layout.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: hugePayload,
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(oversizedRes.status, 413);
  assert.equal((await oversizedRes.json()).code, 'LAYOUT_PAYLOAD_TOO_LARGE');

  // Backward-compatible layout migration clamps out-of-range legacy dimensions
  const clamped = migrateAndMergeWorkspaceLayout(
    {
      panelSizes: { leftSidebarWidth: 50, rightEditorWidth: 9999, consoleHeight: 10 },
      viewport: { zoom: 5.5, panX: 0, panY: 0, showGrid: true },
    },
    undefined,
    new Date().toISOString()
  );
  assert.equal(clamped.panelSizes.leftSidebarWidth, 200);
  assert.equal(clamped.panelSizes.rightEditorWidth, 680);
  assert.equal(clamped.panelSizes.consoleHeight, 130);
  assert.equal(clamped.viewport.zoom, 2.2);
});

// ============================================================================
// 5. PERMISSION MODEL & ESCALATION PREVENTION TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] PERMISSIONS: enforces OWNER vs EDIT vs READ capabilities and blocks permission escalation & suspended accounts', async () => {
  const wsHolder: { id: string } = { id: '' };
  const fixtures: Record<string, ActorFixture> = {
    'tok-owner': { uid: 'uid_owner', email: 'owner@oriv.dev', systemRole: 'USER' },
    'tok-admin-read': { uid: 'uid_admin', email: 'admin@oriv.dev', systemRole: 'ADMIN' },
    'tok-editor': { uid: 'uid_editor', email: 'editor@oriv.dev', systemRole: 'USER', explicitGrants: {} },
    'tok-suspended': {
      uid: 'uid_susp',
      email: 'susp@oriv.dev',
      systemRole: 'USER',
      accountStatus: 'SUSPENDED',
    },
  };
  const h = buildTestHarness(fixtures);

  // Suspended user cannot create workspaces
  const suspCreate = await h.collection.POST(
    makeReq('http://localhost:3000/api/workspaces', {
      method: 'POST',
      token: 'tok-suspended',
      body: { name: 'Blocked Workspace' },
    })
  );
  assert.equal(suspCreate.status, 403);
  assert.equal((await suspCreate.json()).code, 'ACCOUNT_INACTIVE');

  // Owner creates workspace
  const createRes = await h.collection.POST(
    makeReq('http://localhost:3000/api/workspaces', {
      method: 'POST',
      token: 'tok-owner',
      body: { name: 'Permission Matrix Lab' },
    })
  );
  wsHolder.id = (await createRes.json()).workspace.workspaceId;
  // Server-side grant for testing EDIT capability tier
  fixtures['tok-editor'].explicitGrants![wsHolder.id] = 'EDIT';

  // Global ADMIN has READ-only support access: can GET workspace & layout, blocked from PATCH/DELETE
  const adminRead = await h.detail.GET(
    makeReq(`http://localhost:3000/api/workspaces/${wsHolder.id}`, { token: 'tok-admin-read' }),
    { params: Promise.resolve({ workspaceId: wsHolder.id }) }
  );
  assert.equal(adminRead.status, 200);
  assert.equal((await adminRead.json()).permission, 'READ');

  const adminWrite = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsHolder.id}`, {
      method: 'PATCH',
      token: 'tok-admin-read',
      body: { name: 'Admin Should Not Edit' },
    }),
    { params: Promise.resolve({ workspaceId: wsHolder.id }) }
  );
  assert.equal(adminWrite.status, 403);
  assert.equal((await adminWrite.json()).code, 'INSUFFICIENT_WORKSPACE_PERMISSION');

  // EDIT tier can update settings and layout, but CANNOT archive, restore, or delete
  const editorPatch = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsHolder.id}`, {
      method: 'PATCH',
      token: 'tok-editor',
      body: { description: 'Edited by EDIT role' },
    }),
    { params: Promise.resolve({ workspaceId: wsHolder.id }) }
  );
  assert.equal(editorPatch.status, 200);
  assert.equal((await editorPatch.json()).permission, 'EDIT');

  const editorArchive = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsHolder.id}`, {
      method: 'PATCH',
      token: 'tok-editor',
      body: { workspaceStatus: 'ARCHIVED' },
    }),
    { params: Promise.resolve({ workspaceId: wsHolder.id }) }
  );
  assert.equal(editorArchive.status, 403);

  const editorDelete = await h.detail.DELETE(
    makeReq(`http://localhost:3000/api/workspaces/${wsHolder.id}`, {
      method: 'DELETE',
      token: 'tok-editor',
    }),
    { params: Promise.resolve({ workspaceId: wsHolder.id }) }
  );
  assert.equal(editorDelete.status, 403);

  // Permission escalation payload injection rejected
  const escalationAttempt = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsHolder.id}`, {
      method: 'PATCH',
      token: 'tok-editor',
      body: { ownerUid: 'uid_editor', permissions: { uid_editor: 'OWNER' } },
    }),
    { params: Promise.resolve({ workspaceId: wsHolder.id }) }
  );
  assert.equal(escalationAttempt.status, 400);
  assert.equal((await escalationAttempt.json()).code, 'IMMUTABLE_FIELD_MODIFICATION');
});

// ============================================================================
// 6. RECOVERY, DEPENDENCY BLOCKING & PARTIAL FAILURE RETRY TESTS
// ============================================================================

test('[Simulated Store] RECOVERY: blocks deletion on dependent or cross-user projects, handles PARTIAL_FAILURE, and retries safely', async () => {
  const h = buildTestHarness({
    'tok-owner': { uid: 'uid_owner', email: 'owner@oriv.dev' },
  });

  const createRes = await h.collection.POST(
    makeReq('http://localhost:3000/api/workspaces', {
      method: 'POST',
      token: 'tok-owner',
      body: { name: 'Deletion Safety Lab' },
    })
  );
  const wsId = (await createRes.json()).workspace.workspaceId as string;

  // Archive workspace -> edits & layout saves are blocked until restored
  await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { workspaceStatus: 'ARCHIVED' },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );

  const editWhileArchived = await h.detail.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { name: 'Should Fail' },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(editWhileArchived.status, 409);
  assert.equal((await editWhileArchived.json()).code, 'WORKSPACE_ARCHIVED');

  const layoutWhileArchived = await h.layout.PATCH(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}/layout`, {
      method: 'PATCH',
      token: 'tok-owner',
      body: { activePreset: 'compact' },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(layoutWhileArchived.status, 409);

  // Restore workspace
  const restoreRes = await h.restore.POST(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}/restore`, {
      method: 'POST',
      token: 'tok-owner',
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(restoreRes.status, 200);

  // Attach another user's project referencing this workspace -> deletion MUST be BLOCKED
  h.store.projects.set('proj_other', {
    projectId: 'proj_other',
    ownerId: 'uid_colleague',
    workspaceId: wsId,
  });

  const blockedRes = await h.detail.DELETE(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}`, {
      method: 'DELETE',
      token: 'tok-owner',
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(blockedRes.status, 409);
  const blockedBody = await blockedRes.json();
  assert.equal(blockedBody.code, 'WORKSPACE_DELETION_BLOCKED');
  assert.equal(blockedBody.job.status, 'BLOCKED');
  assert.equal(blockedBody.job.blockedDependencies[0].belongsToAnotherUser, true);
  assert.equal(h.store.projects.has('proj_other'), true); // never blindly deleted!
  assert.equal(h.store.workspaces.has(wsId), true);

  // Remove dependent project & inject transient delete failure -> PARTIAL_FAILURE
  h.store.projects.delete('proj_other');
  h.store.failDeleteOnce = true;

  const partialRes = await h.detail.DELETE(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}`, {
      method: 'DELETE',
      token: 'tok-owner',
      body: { retryJobId: blockedBody.job.jobId },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(partialRes.status, 202);
  const partialBody = await partialRes.json();
  assert.equal(partialBody.deleted, false);
  assert.equal(partialBody.job.status, 'PARTIAL_FAILURE');
  assert.equal(partialBody.job.failedSteps[0].step, 'delete_workspace_document');
  assert.ok(partialBody.job.completedSteps.includes('mark_pending_deletion'));

  // Retry resumes cleanly and finishes deletion
  const retryRes = await h.detail.DELETE(
    makeReq(`http://localhost:3000/api/workspaces/${wsId}`, {
      method: 'DELETE',
      token: 'tok-owner',
      body: { retryJobId: partialBody.job.jobId },
    }),
    { params: Promise.resolve({ workspaceId: wsId }) }
  );
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json();
  assert.equal(retryBody.deleted, true);
  assert.equal(retryBody.job.status, 'COMPLETED');
  assert.equal(retryBody.job.attempts, 3);
  assert.equal(h.store.workspaces.has(wsId), false);
});

// ============================================================================
// 7. REAL RUNTIME, SCHEMA & SECURITY RULES VERIFICATION
// ============================================================================

test('[Real Runtime / Schema] production workspace routes enforce auth/CSRF and Firestore schema/rules/indexes are aligned', async () => {
  // Unauthenticated reads return 401
  assert.equal(
    (await prodWorkspacesGet(makeReq('http://localhost:3000/api/workspaces'))).status,
    401
  );
  assert.equal(
    (
      await prodWorkspaceDetailGet(
        makeReq('http://localhost:3000/api/workspaces/ws_test1234'),
        { params: Promise.resolve({ workspaceId: 'ws_test1234' }) }
      )
    ).status,
    401
  );
  assert.equal(
    (
      await prodWorkspaceLayoutGet(
        makeReq('http://localhost:3000/api/workspaces/ws_test1234/layout'),
        { params: Promise.resolve({ workspaceId: 'ws_test1234' }) }
      )
    ).status,
    401
  );

  // Cross-origin mutations return 403 CSRF before auth
  const evilOrigin = 'https://evil.attacker.test';
  assert.equal(
    (
      await prodWorkspacesPost(
        makeReq('http://localhost:3000/api/workspaces', {
          method: 'POST',
          origin: evilOrigin,
          body: { name: 'CSRF' },
        })
      )
    ).status,
    403
  );
  assert.equal(
    (
      await prodWorkspaceDetailPatch(
        makeReq('http://localhost:3000/api/workspaces/ws_test1234', {
          method: 'PATCH',
          origin: evilOrigin,
          body: { name: 'CSRF' },
        }),
        { params: Promise.resolve({ workspaceId: 'ws_test1234' }) }
      )
    ).status,
    403
  );
  assert.equal(
    (
      await prodWorkspaceDetailDelete(
        makeReq('http://localhost:3000/api/workspaces/ws_test1234', {
          method: 'DELETE',
          origin: evilOrigin,
        }),
        { params: Promise.resolve({ workspaceId: 'ws_test1234' }) }
      )
    ).status,
    403
  );
  assert.equal(
    (
      await prodWorkspaceLayoutPatch(
        makeReq('http://localhost:3000/api/workspaces/ws_test1234/layout', {
          method: 'PATCH',
          origin: evilOrigin,
          body: { activePreset: 'compact' },
        }),
        { params: Promise.resolve({ workspaceId: 'ws_test1234' }) }
      )
    ).status,
    403
  );
  assert.equal(
    (
      await prodWorkspaceRestorePost(
        makeReq('http://localhost:3000/api/workspaces/ws_test1234/restore', {
          method: 'POST',
          origin: evilOrigin,
        }),
        { params: Promise.resolve({ workspaceId: 'ws_test1234' }) }
      )
    ).status,
    403
  );

  // Real Zod layout schema rejects unknown fields
  assert.equal(
    workspaceLayoutPatchSchema.safeParse({ activePreset: 'standard', unknownProp: 1 }).success,
    false
  );

  // Real Firestore rules, blueprint, and indexes verification
  const root = process.cwd();
  const rulesText = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  assert.match(rulesText, /match \/workspaces\/\{workspaceId\}/);
  assert.match(rulesText, /match \/workspaceDeletionJobs\/\{jobId\}/);
  assert.match(rulesText, /match \/workspaces\/\{workspaceId\}[\s\S]*?allow create, update, delete: if false;/);
  assert.match(rulesText, /allow create, update, delete: if false;/);

  const blueprint = JSON.parse(
    fs.readFileSync(path.join(root, 'firebase-blueprint.json'), 'utf8')
  ) as { entities: Record<string, unknown>; firestore: Record<string, unknown> };
  assert.ok(blueprint.entities.Workspace);
  assert.ok(blueprint.entities.WorkspaceDeletionJob);
  assert.ok(blueprint.firestore['/workspaces/{workspaceId}']);
  assert.ok(blueprint.firestore['/workspaceDeletionJobs/{jobId}']);

  const indexes = JSON.parse(
    fs.readFileSync(path.join(root, 'firestore.indexes.json'), 'utf8')
  ) as { indexes: Array<{ collectionGroup: string }> };
  const groups = new Set(indexes.indexes.map((i) => i.collectionGroup));
  assert.ok(groups.has('workspaces'));
  assert.ok(groups.has('workspaceDeletionJobs'));
  assert.ok(groups.has('projects'));
});
