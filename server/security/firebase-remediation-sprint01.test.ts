import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import { validateFirebaseAdminReadiness } from '@/lib/firebase/admin';
import {
  AuthRateLimiter,
  resolveClientIp,
  validateAuthProxyConfig,
} from '@/server/auth/rate-limiter';
import type { AuthGuardDependencies } from '@/server/auth/auth-guard';
import {
  DEFAULT_USER_PREFERENCES,
  type AccountDeletionJob,
  type AccountStatus,
  type AdminUserSummary,
  type DeletionBlockedResource,
  type PaginatedResponse,
  type ProfileUpdatePatch,
  type RoleAssignmentRecord,
  type SystemRole,
  type UserActivityEventType,
  type UserActivityRecord,
  type UserProfileDocument,
  type UsersAuthProvider,
  type UsersDataStore,
} from '@/server/users/types';
import { createAdminBootstrapRouteHandlers } from '@/server/users/route-handlers';
import { assignUserRole } from '@/server/users/role.service';
import { orchestrateAccountDeletion } from '@/server/users/deletion.service';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
  VfsDeletionJob,
  VfsDeletionTargetType,
  VfsDirectoryDocument,
  VfsFileDocument,
  VfsOperationRecord,
} from '@/server/filesystem/types';

const ROOT = process.cwd();
const EXPECTED_PROJECT_ID = 'analytical-portfolio-xqmt3';
const EXPECTED_DATABASE_ID = 'ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf';
const EXPECTED_BUCKET = 'analytical-portfolio-xqmt3.firebasestorage.app';

function readText(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function makeEnv(vars: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return { NODE_ENV: 'test', ...vars } as NodeJS.ProcessEnv;
}

function extractMatchBlock(rulesSource: string, matchPattern: string): string {
  const startIdx = rulesSource.indexOf(matchPattern);
  assert.ok(startIdx >= 0, `Could not find "${matchPattern}" in rules file`);
  const bodyStart = rulesSource.indexOf('{', startIdx + matchPattern.length);
  assert.ok(bodyStart >= 0, `Could not find opening brace after "${matchPattern}"`);
  let depth = 0;
  for (let i = bodyStart; i < rulesSource.length; i++) {
    const ch = rulesSource[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return rulesSource.slice(startIdx, i + 1);
      }
    }
  }
  throw new Error(`Unterminated block for "${matchPattern}"`);
}

function makeNextReq(
  url: string,
  options: {
    method?: string;
    token?: string;
    origin?: string;
    host?: string;
    requestedWith?: string;
    body?: unknown;
  } = {}
): NextRequest {
  const headers = new Headers();
  headers.set('host', options.host ?? 'localhost:3000');
  if (options.origin) headers.set('origin', options.origin);
  if (options.requestedWith) headers.set('x-requested-with', options.requestedWith);
  if (options.token) headers.set('authorization', `Bearer ${options.token}`);
  let bodyStr: string | undefined;
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
    bodyStr = JSON.stringify(options.body);
  }
  return new NextRequest(url, {
    method: options.method ?? 'POST',
    headers,
    body: bodyStr,
  });
}

function makeGuardDepsForIdentity(identity: {
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string;
}): AuthGuardDependencies {
  return {
    verifyIdToken: async (token) => {
      if (token === 'valid-token') {
        return {
          ok: true,
          decoded: {
            uid: identity.uid,
            email: identity.email,
            email_verified: identity.emailVerified,
            name: identity.name,
            auth_time: Math.floor(Date.now() / 1000),
          } as never,
          revocationChecked: false,
        };
      }
      return { ok: false, code: 'INVALID_TOKEN', message: 'Invalid token.' };
    },
    rateLimiter: new AuthRateLimiter({
      store: {
        mode: 'custom-store',
        async consume(_key, rule, nowMs) {
          return {
            allowed: true,
            remaining: rule.capacity - 1,
            resetAtMs: nowMs + rule.windowMs,
            retryAfterSeconds: 0,
          };
        },
      },
    }),
  };
}

// ============================================================================
// In-Memory Test Doubles for Remediation Sprint 01 Security Tests
// ============================================================================

class CascadeTestUsersStore implements UsersDataStore {
  users = new Map<string, UserProfileDocument>();
  roleAssignments = new Map<string, RoleAssignmentRecord>();
  activities: UserActivityRecord[] = [];
  deletionJobs = new Map<string, AccountDeletionJob>();
  collections: Record<string, Map<string, Record<string, unknown>>> = {
    [FIRESTORE_COLLECTIONS.WORKSPACES]: new Map(),
    [FIRESTORE_COLLECTIONS.PROJECTS]: new Map(),
    [FIRESTORE_COLLECTIONS.PROJECT_VERSIONS]: new Map(),
    [FIRESTORE_COLLECTIONS.PROJECT_REVISIONS]: new Map(),
    [FIRESTORE_COLLECTIONS.PROJECT_DIRECTORIES]: new Map(),
    [FIRESTORE_COLLECTIONS.PROJECT_FILES]: new Map(),
    [FIRESTORE_COLLECTIONS.BUILDS]: new Map(),
    [FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS]: new Map(),
    [FIRESTORE_COLLECTIONS.COMMENTS]: new Map(),
    [FIRESTORE_COLLECTIONS.SUBMISSIONS]: new Map(),
    [FIRESTORE_COLLECTIONS.CLASSROOMS]: new Map(),
    [FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS]: new Map(),
    [FIRESTORE_COLLECTIONS.ASSIGNMENTS]: new Map(),
    [FIRESTORE_COLLECTIONS.NOTIFICATIONS]: new Map(),
    [FIRESTORE_COLLECTIONS.USAGE_RECORDS]: new Map(),
  };
  private seq = 1;

  seedUser(
    uid: string,
    email: string,
    role: SystemRole = 'USER',
    status: AccountStatus = 'ACTIVE'
  ): UserProfileDocument {
    const now = new Date().toISOString();
    const doc: UserProfileDocument = {
      uid,
      displayName: `User ${uid}`,
      name: `User ${uid}`,
      email,
      photoURL: null,
      bio: '',
      role: 'Engineer',
      accountRole: role === 'USER' ? 'student' : 'admin',
      systemRole: role,
      organization: 'Ori V',
      plan: 'Student Free',
      emailVerified: true,
      accountStatus: status,
      preferences: { ...DEFAULT_USER_PREFERENCES },
      profileVersion: 1,
      suspendedAt: null,
      suspendedReason: null,
      suspendedBy: null,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(uid, doc);
    if (role !== 'USER') {
      this.roleAssignments.set(uid, {
        uid,
        role,
        assignedBy: 'system',
        previousRole: 'USER',
        reason: 'Seeded for test',
        bootstrap: role === 'SUPER_ADMIN',
        assignedAt: now,
        updatedAt: now,
      });
    }
    return doc;
  }

  async getUserProfile(uid: string): Promise<UserProfileDocument | null> {
    const p = this.users.get(uid);
    return p ? structuredClone(p) : null;
  }

  async ensureUserProfile(input: {
    uid: string;
    email: string;
    displayName: string;
    photoURL: string | null;
    emailVerified: boolean;
  }): Promise<{ profile: UserProfileDocument; created: boolean }> {
    const existing = this.users.get(input.uid);
    if (existing) return { profile: structuredClone(existing), created: false };
    const created = this.seedUser(input.uid, input.email, 'USER', 'ACTIVE');
    created.displayName = input.displayName;
    created.name = input.displayName;
    created.emailVerified = input.emailVerified;
    this.users.set(input.uid, created);
    return { profile: structuredClone(created), created: true };
  }

  async updateUserProfileTransactional(_input: {
    uid: string;
    patch: ProfileUpdatePatch;
    expectedProfileVersion?: number;
    authEmail: string;
    authEmailVerified: boolean;
  }) {
    return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Unused in test' };
  }

  async getRoleAssignment(uid: string): Promise<RoleAssignmentRecord | null> {
    const r = this.roleAssignments.get(uid);
    return r ? structuredClone(r) : null;
  }

  async countSuperAdmins(excludeUid?: string): Promise<number> {
    let count = 0;
    for (const [uid, r] of this.roleAssignments.entries()) {
      if (excludeUid && uid === excludeUid) continue;
      if (r.role === 'SUPER_ADMIN') {
        const u = this.users.get(uid);
        if (!u || u.accountStatus === 'ACTIVE') count += 1;
      }
    }
    return count;
  }

  async assignRoleTransactional(input: {
    targetUid: string;
    newRole: SystemRole;
    actorUid: string;
    reason: string;
    bootstrap?: boolean;
  }) {
    const user = this.users.get(input.targetUid);
    if (!user) {
      return { ok: false as const, code: 'TARGET_NOT_FOUND' as const, message: 'Not found' };
    }
    const existing = this.roleAssignments.get(input.targetUid);
    const previousRole: SystemRole = existing?.role ?? user.systemRole;
    if (previousRole === input.newRole) {
      return { ok: false as const, code: 'ALREADY_HAS_ROLE' as const, message: 'Already has role' };
    }
    if (previousRole === 'SUPER_ADMIN' && input.newRole !== 'SUPER_ADMIN') {
      const others = await this.countSuperAdmins(input.targetUid);
      if (others === 0) {
        return {
          ok: false as const,
          code: 'LAST_SUPER_ADMIN' as const,
          message: 'Cannot demote last SUPER_ADMIN',
        };
      }
    }
    const now = new Date().toISOString();
    const assignment: RoleAssignmentRecord = {
      uid: input.targetUid,
      role: input.newRole,
      assignedBy: input.actorUid,
      previousRole,
      reason: input.reason,
      bootstrap: Boolean(input.bootstrap),
      assignedAt: existing?.assignedAt ?? now,
      updatedAt: now,
    };
    this.roleAssignments.set(input.targetUid, assignment);
    user.systemRole = input.newRole;
    user.accountRole = input.newRole === 'USER' ? 'student' : 'admin';
    return { ok: true as const, assignment: structuredClone(assignment), previousRole };
  }

  async updateAccountStatusTransactional(input: {
    targetUid: string;
    newStatus: AccountStatus;
    actorUid: string;
    reason: string;
  }) {
    const user = this.users.get(input.targetUid);
    if (!user) {
      return { ok: false as const, code: 'TARGET_NOT_FOUND' as const, message: 'Not found' };
    }
    const previousStatus = user.accountStatus;
    user.accountStatus = input.newStatus;
    return { ok: true as const, profile: structuredClone(user), previousStatus };
  }

  async listUsers(): Promise<PaginatedResponse<AdminUserSummary>> {
    return { items: [], nextCursor: null, hasMore: false, count: 0 };
  }

  async appendActivity(input: {
    eventType: UserActivityEventType;
    actorUid: string;
    targetUid: string;
    actorRole: SystemRole;
    metadata: Record<string, string | number | boolean | null>;
  }): Promise<UserActivityRecord> {
    const rec: UserActivityRecord = {
      activityId: `act_${this.seq++}`,
      ...input,
      createdAt: new Date().toISOString(),
    };
    this.activities.push(rec);
    return rec;
  }

  async listActivity(): Promise<PaginatedResponse<UserActivityRecord>> {
    return { items: [], nextCursor: null, hasMore: false, count: 0 };
  }

  async getDeletionJob(jobId: string): Promise<AccountDeletionJob | null> {
    const j = this.deletionJobs.get(jobId);
    return j ? structuredClone(j) : null;
  }

  async getLatestDeletionJobForUser(targetUid: string): Promise<AccountDeletionJob | null> {
    const jobs = Array.from(this.deletionJobs.values()).filter((j) => j.targetUid === targetUid);
    return jobs.length ? structuredClone(jobs[jobs.length - 1]) : null;
  }

  async saveDeletionJob(job: AccountDeletionJob): Promise<void> {
    this.deletionJobs.set(job.jobId, structuredClone(job));
  }

  async inspectSharedClassroomsOwnedByUser(uid: string): Promise<{
    blocked: DeletionBlockedResource[];
    emptyOwnedClassroomIds: string[];
  }> {
    const blocked: DeletionBlockedResource[] = [];
    const emptyOwnedClassroomIds: string[] = [];
    for (const [id, c] of this.collections[FIRESTORE_COLLECTIONS.CLASSROOMS].entries()) {
      if (c.instructorId !== uid) continue;
      let otherMembers = 0;
      for (const m of this.collections[FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS].values()) {
        if (m.classroomId === id && m.userId !== uid) otherMembers += 1;
      }
      if (otherMembers > 0) {
        blocked.push({
          collection: FIRESTORE_COLLECTIONS.CLASSROOMS,
          resourceId: id,
          reason: 'Shared classroom has other enrolled members.',
          otherMemberCount: otherMembers,
        });
      } else {
        emptyOwnedClassroomIds.push(id);
      }
    }
    return { blocked, emptyOwnedClassroomIds };
  }

  async listOwnedProjectIds(uid: string): Promise<string[]> {
    const ids = new Set<string>();
    for (const [id, data] of this.collections[FIRESTORE_COLLECTIONS.PROJECTS].entries()) {
      if (data.ownerId === uid || data.ownerUid === uid) ids.add(id);
    }
    return Array.from(ids);
  }

  async inspectWorkspaceAndProjectDependencies(uid: string): Promise<{
    blocked: DeletionBlockedResource[];
  }> {
    const blocked: DeletionBlockedResource[] = [];
    for (const [wsId, ws] of this.collections[FIRESTORE_COLLECTIONS.WORKSPACES].entries()) {
      if (ws.ownerUid !== uid) continue;
      let foreignCount = 0;
      for (const p of this.collections[FIRESTORE_COLLECTIONS.PROJECTS].values()) {
        if (p.workspaceId !== wsId) continue;
        const pOwner = String(p.ownerUid ?? p.ownerId ?? '');
        if (pOwner && pOwner !== uid) foreignCount += 1;
      }
      if (foreignCount > 0) {
        blocked.push({
          collection: FIRESTORE_COLLECTIONS.WORKSPACES,
          resourceId: wsId,
          reason: 'Workspace contains projects owned by another user.',
          otherMemberCount: foreignCount,
        });
      }
    }

    const ownedProjectIds = await this.listOwnedProjectIds(uid);
    for (const projectId of ownedProjectIds) {
      let foreignSubs = 0;
      for (const s of this.collections[FIRESTORE_COLLECTIONS.SUBMISSIONS].values()) {
        if (s.projectId === projectId && s.studentId !== uid) foreignSubs += 1;
      }
      if (foreignSubs > 0) {
        blocked.push({
          collection: FIRESTORE_COLLECTIONS.PROJECTS,
          resourceId: projectId,
          reason: 'Project is referenced by another student submission.',
          otherMemberCount: foreignSubs,
        });
      }
    }

    return { blocked };
  }

  async deleteOwnedDocumentsByField(
    collectionName: string,
    ownerField: string,
    uid: string
  ): Promise<number> {
    const col = this.collections[collectionName];
    if (!col) return 0;
    let count = 0;
    for (const [id, doc] of Array.from(col.entries())) {
      if (doc[ownerField] === uid) {
        col.delete(id);
        count += 1;
      }
    }
    return count;
  }

  async deleteAssignmentsForClassroom(classroomId: string): Promise<number> {
    return this.deleteOwnedDocumentsByField(
      FIRESTORE_COLLECTIONS.ASSIGNMENTS,
      'classroomId',
      classroomId
    );
  }

  async deleteDocumentById(collectionName: string, docId: string): Promise<boolean> {
    if (collectionName === FIRESTORE_COLLECTIONS.USERS) return this.users.delete(docId);
    if (collectionName === FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS) {
      return this.roleAssignments.delete(docId);
    }
    const col = this.collections[collectionName];
    return col ? col.delete(docId) : false;
  }

  async findRemainingUserOwnedReferences(
    uid: string
  ): Promise<Array<{ collection: string; resourceId: string }>> {
    const refs: Array<{ collection: string; resourceId: string }> = [];
    if (this.users.has(uid)) refs.push({ collection: FIRESTORE_COLLECTIONS.USERS, resourceId: uid });
    if (this.roleAssignments.has(uid)) {
      refs.push({ collection: FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS, resourceId: uid });
    }
    const checks: Array<[string, string]> = [
      [FIRESTORE_COLLECTIONS.WORKSPACES, 'ownerUid'],
      [FIRESTORE_COLLECTIONS.PROJECTS, 'ownerId'],
      [FIRESTORE_COLLECTIONS.PROJECTS, 'ownerUid'],
      [FIRESTORE_COLLECTIONS.PROJECT_VERSIONS, 'ownerId'],
      [FIRESTORE_COLLECTIONS.PROJECT_REVISIONS, 'ownerUid'],
      [FIRESTORE_COLLECTIONS.PROJECT_DIRECTORIES, 'ownerUid'],
      [FIRESTORE_COLLECTIONS.PROJECT_FILES, 'ownerUid'],
      [FIRESTORE_COLLECTIONS.BUILDS, 'userId'],
      [FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS, 'ownerId'],
      [FIRESTORE_COLLECTIONS.COMMENTS, 'authorId'],
      [FIRESTORE_COLLECTIONS.SUBMISSIONS, 'studentId'],
      [FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS, 'userId'],
      [FIRESTORE_COLLECTIONS.CLASSROOMS, 'instructorId'],
      [FIRESTORE_COLLECTIONS.NOTIFICATIONS, 'userId'],
    ];
    for (const [colName, field] of checks) {
      const col = this.collections[colName];
      if (!col) continue;
      for (const [id, data] of col.entries()) {
        if (data[field] === uid) refs.push({ collection: colName, resourceId: id });
      }
    }
    return refs;
  }
}

class InMemoryVfsStoreForCascade implements VfsDataStore {
  dirs = new Map<string, VfsDirectoryDocument>();
  files = new Map<string, VfsFileDocument>();
  ops = new Map<string, VfsOperationRecord>();
  deletionJobs = new Map<string, VfsDeletionJob>();

  async createDirectory(dir: VfsDirectoryDocument) {
    this.dirs.set(dir.directoryId, dir);
    return dir;
  }
  async getDirectoryById(directoryId: string) {
    return this.dirs.get(directoryId) ?? null;
  }
  async listDirectoriesByProject(projectId: string) {
    return Array.from(this.dirs.values()).filter((d) => d.projectId === projectId);
  }
  async listChildDirectories(projectId: string, parentDirectoryId: string | null) {
    return Array.from(this.dirs.values()).filter(
      (d) => d.projectId === projectId && d.parentDirectoryId === parentDirectoryId
    );
  }
  async findSiblingDirectory(
    projectId: string,
    parentDirectoryId: string | null,
    normalizedName: string
  ) {
    return (
      Array.from(this.dirs.values()).find(
        (d) =>
          d.projectId === projectId &&
          d.parentDirectoryId === parentDirectoryId &&
          d.normalizedName === normalizedName
      ) ?? null
    );
  }
  async updateDirectoryTransactional() {
    return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Unused' };
  }
  async deleteDirectoryDocument(directoryId: string) {
    return this.dirs.delete(directoryId);
  }
  async createFile(file: VfsFileDocument) {
    this.files.set(file.fileId, file);
    return file;
  }
  async getFileById(fileId: string) {
    return this.files.get(fileId) ?? null;
  }
  async listFilesByProject(projectId: string) {
    return Array.from(this.files.values()).filter((f) => f.projectId === projectId);
  }
  async listFilesInDirectory(projectId: string, directoryId: string | null) {
    return Array.from(this.files.values()).filter(
      (f) => f.projectId === projectId && f.directoryId === directoryId
    );
  }
  async findSiblingFile(
    projectId: string,
    directoryId: string | null,
    normalizedName: string
  ) {
    return (
      Array.from(this.files.values()).find(
        (f) =>
          f.projectId === projectId &&
          f.directoryId === directoryId &&
          f.normalizedName === normalizedName
      ) ?? null
    );
  }
  async updateFileMetadataTransactional() {
    return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Unused' };
  }
  async updateFileContentMetadataTransactional() {
    return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Unused' };
  }
  async deleteFileDocument(fileId: string) {
    return this.files.delete(fileId);
  }
  async countFilesByStorageKey(storageKey: string) {
    let count = 0;
    for (const f of this.files.values()) {
      if (f.storageKey === storageKey) count += 1;
    }
    return count;
  }
  async getProjectTotalBytes(projectId: string) {
    let total = 0;
    for (const f of this.files.values()) {
      if (f.projectId === projectId) total += f.size;
    }
    return total;
  }
  async getOperationById(operationId: string) {
    return this.ops.get(operationId) ?? null;
  }
  async findOperationByIdempotencyKey() {
    return null;
  }
  async saveOperation(op: VfsOperationRecord) {
    this.ops.set(op.operationId, structuredClone(op));
  }
  async getDeletionJobById(jobId: string) {
    const j = this.deletionJobs.get(jobId);
    return j ? structuredClone(j) : null;
  }
  async getLatestDeletionJobForTarget(
    projectId: string,
    targetType: VfsDeletionTargetType,
    targetId: string
  ) {
    const matches = Array.from(this.deletionJobs.values()).filter(
      (j) => j.projectId === projectId && j.targetType === targetType && j.targetId === targetId
    );
    return matches.length ? structuredClone(matches[matches.length - 1]) : null;
  }
  async saveDeletionJob(job: VfsDeletionJob) {
    this.deletionJobs.set(job.jobId, structuredClone(job));
  }
}

class InMemoryVfsStorageForCascade implements VfsContentStorageAdapter {
  objects = new Map<string, Buffer>();
  failDeleteKeyOnce = new Set<string>();

  async putObject(input: {
    projectId: string;
    storageKey: string;
    content: Buffer;
    mimeType: string;
    contentHash: string;
  }) {
    this.objects.set(input.storageKey, Buffer.from(input.content));
    return { bytesWritten: input.content.length, storageKey: input.storageKey };
  }

  async getObject(input: { projectId: string; storageKey: string }) {
    const buf = this.objects.get(input.storageKey);
    return buf ? { content: Buffer.from(buf), mimeType: 'text/plain' } : null;
  }

  async deleteObject(input: { projectId: string; storageKey: string }) {
    if (this.failDeleteKeyOnce.has(input.storageKey)) {
      this.failDeleteKeyOnce.delete(input.storageKey);
      throw new Error(`Simulated transient Storage delete error for ${input.storageKey}`);
    }
    return { deleted: this.objects.delete(input.storageKey) };
  }

  async objectExists(input: { projectId: string; storageKey: string }) {
    return this.objects.has(input.storageKey);
  }

  async listProjectObjectKeys(projectId: string) {
    const prefix = `projects/${projectId}/vfs/`;
    return Array.from(this.objects.keys()).filter((k) => k.startsWith(prefix));
  }
}

class MockUsersAuthProvider implements UsersAuthProvider {
  revoked: string[] = [];
  disabled = new Map<string, boolean>();
  deleted = new Set<string>();
  async revokeRefreshTokens(uid: string) {
    this.revoked.push(uid);
  }
  async setUserDisabled(uid: string, isDisabled: boolean) {
    this.disabled.set(uid, isDisabled);
  }
  async deleteUser(uid: string) {
    this.deleted.add(uid);
  }
}

// ============================================================================
// 1. Firebase CLI Config Tests (B-01)
// ============================================================================

test('[B-01] firebase.json and .firebaserc pin named Firestore DB & Storage bucket with no implicit default deploy target', () => {
  const firebaseJson = JSON.parse(readText('firebase.json')) as {
    firestore: { database: string; rules: string; indexes: string };
    storage: Array<{ bucket: string; rules: string }>;
  };

  assert.equal(firebaseJson.firestore.database, EXPECTED_DATABASE_ID);
  assert.equal(firebaseJson.firestore.rules, 'firestore.rules');
  assert.equal(firebaseJson.firestore.indexes, 'firestore.indexes.json');
  assert.ok(fs.existsSync(path.join(ROOT, firebaseJson.firestore.rules)));
  assert.ok(fs.existsSync(path.join(ROOT, firebaseJson.firestore.indexes)));

  assert.ok(Array.isArray(firebaseJson.storage));
  assert.equal(firebaseJson.storage.length, 1);
  assert.equal(firebaseJson.storage[0].bucket, EXPECTED_BUCKET);
  assert.equal(firebaseJson.storage[0].rules, 'storage.rules');
  assert.ok(fs.existsSync(path.join(ROOT, firebaseJson.storage[0].rules)));

  const firebaserc = JSON.parse(readText('.firebaserc')) as {
    projects: Record<string, string>;
  };
  assert.equal(firebaserc.projects.production, EXPECTED_PROJECT_ID);
  assert.equal(
    'default' in firebaserc.projects,
    false,
    '.firebaserc must NOT select an implicit default production target'
  );
});

// ============================================================================
// 2. Firebase Admin Credentials & Fail-Closed Validation (B-02)
// ============================================================================

test('[B-02] validateFirebaseAdminReadiness fails closed without secrets, catches malformed keys, and never leaks secrets', () => {
  const emptyReport = validateFirebaseAdminReadiness(makeEnv({}));
  assert.equal(emptyReport.productionReady, false);
  assert.equal(emptyReport.hasServiceAccount, false);
  assert.ok(emptyReport.issues.some((i) => i.includes('FIREBASE_ADMIN_PROJECT_ID')));
  assert.ok(emptyReport.issues.some((i) => i.includes('FIREBASE_ADMIN_CLIENT_EMAIL')));
  assert.ok(emptyReport.issues.some((i) => i.includes('FIREBASE_ADMIN_PRIVATE_KEY')));

  const malformedKey = 'not-a-valid-pem-secret-12345';
  const malformedReport = validateFirebaseAdminReadiness(
    makeEnv({
      FIREBASE_ADMIN_PROJECT_ID: 'wrong-project-id',
      FIREBASE_ADMIN_CLIENT_EMAIL: 'not-an-email',
      FIREBASE_ADMIN_PRIVATE_KEY: malformedKey,
    })
  );
  assert.equal(malformedReport.productionReady, false);
  assert.equal(malformedReport.privateKeyFormatValid, false);
  assert.equal(malformedReport.clientEmailFormatValid, false);
  assert.ok(malformedReport.issues.some((i) => i.includes('does not match')));
  assert.equal(
    JSON.stringify(malformedReport).includes(malformedKey),
    false,
    'Readiness report must never include raw private key material'
  );

  const syntheticPem =
    '-----BEGIN PRIVATE KEY-----\\nSYNTHETIC_TEST_KEY_DATA_ONLY\\n-----END PRIVATE KEY-----\\n';
  const validReport = validateFirebaseAdminReadiness(
    makeEnv({
      FIREBASE_ADMIN_PROJECT_ID: EXPECTED_PROJECT_ID,
      FIREBASE_ADMIN_CLIENT_EMAIL: `ori-v-backend@${EXPECTED_PROJECT_ID}.iam.gserviceaccount.com`,
      FIREBASE_ADMIN_PRIVATE_KEY: syntheticPem,
      FIREBASE_ADMIN_STORAGE_BUCKET: EXPECTED_BUCKET,
    })
  );
  assert.equal(validReport.productionReady, true);
  assert.equal(validReport.hasServiceAccount, true);
  assert.equal(validReport.privateKeyFormatValid, true);
  assert.equal(validReport.clientEmailFormatValid, true);
  assert.equal(validReport.databaseId, EXPECTED_DATABASE_ID);
  assert.equal(validReport.storageBucket, EXPECTED_BUCKET);
  assert.equal(JSON.stringify(validReport).includes('SYNTHETIC_TEST_KEY_DATA_ONLY'), false);
});

// ============================================================================
// 3. Firestore Index Cleanup & Query Coverage Tests (B-03)
// ============================================================================

test('[B-03] firestore.indexes.json removes redundant single-field indexes, has no duplicates, and covers all Phase 02-05 composite queries', () => {
  const parsed = JSON.parse(readText('firestore.indexes.json')) as {
    indexes: Array<{
      collectionGroup: string;
      queryScope: string;
      fields: Array<{ fieldPath: string; order?: string }>;
    }>;
  };

  assert.equal(parsed.indexes.length, 35);

  const signatures = new Set<string>();
  for (const idx of parsed.indexes) {
    const nonNameFields = idx.fields.filter((f) => f.fieldPath !== '__name__');
    const nameField = idx.fields.find((f) => f.fieldPath === '__name__');
    assert.equal(
      nonNameFields.length === 1 && (!nameField || nameField.order === 'ASCENDING'),
      false,
      `Found redundant single-field index on ${idx.collectionGroup}: ${JSON.stringify(idx.fields)}`
    );

    const sig = `${idx.collectionGroup}:${idx.fields.map((f) => `${f.fieldPath}:${f.order}`).join(',')}`;
    assert.equal(signatures.has(sig), false, `Duplicate index found: ${sig}`);
    signatures.add(sig);
  }

  const requiredGroups = [
    'users',
    'userActivity',
    'userDeletionJobs',
    'workspaces',
    'workspaceDeletionJobs',
    'projects',
    'projectRevisions',
    'projectActivity',
    'projectDeletionJobs',
    'projectDirectories',
    'projectFiles',
    'filesystemOperations',
    'filesystemDeletionJobs',
    'editorSessions',
  ];
  const presentGroups = new Set(parsed.indexes.map((i) => i.collectionGroup));
  for (const group of requiredGroups) {
    assert.ok(presentGroups.has(group), `Missing composite index for collectionGroup "${group}"`);
  }
  assert.equal(presentGroups.has('roleAssignments'), false);
});

// ============================================================================
// 4. Project & Workspace Security Rules + Client Migration (B-04)
// ============================================================================

test('[B-04] firestore.rules denies all direct client creates/updates/deletes on projects and workspaces while preserving authorized reads', () => {
  const rules = readText('firestore.rules');

  const projectsBlock = extractMatchBlock(rules, 'match /projects/{projectId}');
  assert.match(projectsBlock, /allow get:/);
  assert.match(projectsBlock, /allow list:/);
  assert.match(projectsBlock, /allow create, update, delete: if false;/);
  assert.doesNotMatch(projectsBlock, /allow delete: if isValidProjectId/);
  assert.doesNotMatch(projectsBlock, /allow update: if /);
  assert.doesNotMatch(projectsBlock, /allow create: if /);

  const workspacesBlock = extractMatchBlock(rules, 'match /workspaces/{workspaceId}');
  assert.match(workspacesBlock, /allow get:/);
  assert.match(workspacesBlock, /allow list:/);
  assert.match(workspacesBlock, /allow create, update, delete: if false;/);
  assert.doesNotMatch(workspacesBlock, /allow update: if isAuthenticated/);
  assert.doesNotMatch(workspacesBlock, /allow create: if isAuthenticated/);

  const usersBlock = extractMatchBlock(rules, 'match /users/{userId}');
  assert.match(usersBlock, /allow delete: if false;/);

  const projectsService = readText('services/projects.service.ts');
  assert.doesNotMatch(projectsService, /firestoreCreateProject/);
  assert.doesNotMatch(projectsService, /firestoreUpdateProject/);
  assert.doesNotMatch(projectsService, /firestoreDeleteProject/);
  assert.match(projectsService, /fetch\('\/api\/projects'/);
  assert.match(projectsService, /\/api\/projects\/\$\{encodeURIComponent/);
});

// ============================================================================
// 5. Hardcoded Admin Email Removal & Server-Side Single-Use Bootstrap
// ============================================================================

test('[Admin Security] hardcoded admin email removed from firestore.rules and POST /api/admin/bootstrap is strictly single-use & fail-closed', async () => {
  const rules = readText('firestore.rules');
  assert.doesNotMatch(rules, /origlena0299@gmail\.com/i);
  assert.doesNotMatch(rules, /request\.auth\.token\.email\s*==/);
  assert.match(rules, /function isActiveAccount\(\)/);
  assert.match(rules, /function isAdmin\(\)[\s\S]*?isActiveAccount\(\)/);
  assert.match(rules, /roleAssignments\/\$\(request\.auth\.uid\)/);

  const store = new CascadeTestUsersStore();
  const env = makeEnv({ SUPER_ADMIN_BOOTSTRAP_EMAIL: 'owner@oriv.studio' });

  // 1. Unauthorized user rejected with 403
  const intruderHandler = createAdminBootstrapRouteHandlers({
    getStore: () => store,
    env,
    guardDeps: makeGuardDepsForIdentity({
      uid: 'uid-intruder',
      email: 'intruder@example.com',
      emailVerified: true,
      name: 'Intruder',
    }),
  });
  const intruderRes = await intruderHandler.POST(
    makeNextReq('http://localhost:3000/api/admin/bootstrap', {
      token: 'valid-token',
      origin: 'http://localhost:3000',
      body: { reason: 'Attempt takeover' },
    })
  );
  assert.equal(intruderRes.status, 403);
  assert.equal(await store.countSuperAdmins(), 0);

  // 2. Unverified email rejected with 403 by requireAuth(requireEmailVerified: true)
  const unverifiedHandler = createAdminBootstrapRouteHandlers({
    getStore: () => store,
    env,
    guardDeps: makeGuardDepsForIdentity({
      uid: 'uid-owner',
      email: 'owner@oriv.studio',
      emailVerified: false,
      name: 'Owner',
    }),
  });
  const unverifiedRes = await unverifiedHandler.POST(
    makeNextReq('http://localhost:3000/api/admin/bootstrap', {
      token: 'valid-token',
      origin: 'http://localhost:3000',
    })
  );
  assert.equal(unverifiedRes.status, 403);

  // 3. Verified configured owner bootstraps once (201)
  const ownerHandler = createAdminBootstrapRouteHandlers({
    getStore: () => store,
    env,
    guardDeps: makeGuardDepsForIdentity({
      uid: 'uid-owner',
      email: 'owner@oriv.studio',
      emailVerified: true,
      name: 'Owner',
    }),
  });
  const firstBootstrap = await ownerHandler.POST(
    makeNextReq('http://localhost:3000/api/admin/bootstrap', {
      token: 'valid-token',
      origin: 'http://localhost:3000',
      body: { reason: 'Initial production bootstrap' },
    })
  );
  assert.equal(firstBootstrap.status, 201);
  const firstPayload = (await firstBootstrap.json()) as {
    bootstrapped: boolean;
    assignment: RoleAssignmentRecord;
  };
  assert.equal(firstPayload.bootstrapped, true);
  assert.equal(firstPayload.assignment.role, 'SUPER_ADMIN');
  assert.equal(firstPayload.assignment.bootstrap, true);

  // 4. Second bootstrap attempt fails with 409 SUPER_ADMIN_ALREADY_PROVISIONED
  const secondBootstrap = await ownerHandler.POST(
    makeNextReq('http://localhost:3000/api/admin/bootstrap', {
      token: 'valid-token',
      origin: 'http://localhost:3000',
    })
  );
  assert.equal(secondBootstrap.status, 409);

  // 5. Last SUPER_ADMIN cannot be demoted
  const demoteResult = await assignUserRole(store, {
    actor: { uid: 'uid-other-super', systemRole: 'SUPER_ADMIN' },
    targetUid: 'uid-owner',
    newRole: 'USER',
    reason: 'Attempt to demote sole super admin',
  });
  assert.equal(demoteResult.ok, false);
  if (!demoteResult.ok) {
    assert.equal(demoteResult.code, 'LAST_SUPER_ADMIN_PROTECTED');
  }
});

// ============================================================================
// 6. Storage Rules Database Pinning & VFS Isolation
// ============================================================================

test('[Storage Security] storage.rules pins strictly to named DB without (default) fallback and locks VFS writes/deletes', () => {
  const storageRules = readText('storage.rules');

  assert.doesNotMatch(storageRules, /\/databases\/\(default\)\//);
  assert.match(
    storageRules,
    new RegExp(`/databases/${EXPECTED_DATABASE_ID}/documents/projects/\\$\\(projectId\\)`)
  );
  assert.match(storageRules, /function isActiveProjectOwner\(projectId\)/);
  assert.match(storageRules, /function isValidVfsFileId\(fileId\)[\s\S]*?\^file_\[a-f0-9\]\{16\}\$/);
  assert.match(
    storageRules,
    /function isValidVfsRevisionId\(revisionId\)[\s\S]*?\^crev_\[a-f0-9\]\{16\}\$/
  );

  const vfsBlock = extractMatchBlock(
    storageRules,
    'match /projects/{projectId}/vfs/{fileId}/{revisionId}'
  );
  assert.match(vfsBlock, /allow read: if isProjectOwner\(projectId\)/);
  assert.match(vfsBlock, /isValidVfsFileId\(fileId\)/);
  assert.match(vfsBlock, /isValidVfsRevisionId\(revisionId\)/);
  assert.match(vfsBlock, /allow write, delete: if false;/);
});

// ============================================================================
// 7. Reverse Proxy & Rate Limiting Validation Tests
// ============================================================================

test('[Proxy & Rate Limiting] resolveClientIp, validateAuthProxyConfig, and fail-closed rate limiting enforce proxy boundaries', async () => {
  const makeIpReq = (headers: Record<string, string>, directIp?: string) => {
    const req = new Request('http://localhost:3000/api/auth/session', { headers });
    if (directIp) {
      (req as Request & { ip?: string }).ip = directIp;
    }
    return req;
  };

  // Direct request with AUTH_TRUST_PROXY=false ignores spoofed XFF / X-Real-IP / CF-Connecting-IP
  const spoofedReq = makeIpReq(
    {
      'x-forwarded-for': '198.51.100.99, 203.0.113.10',
      'x-real-ip': '198.51.100.77',
      'cf-connecting-ip': '198.51.100.88',
    },
    '192.0.2.5'
  );
  assert.equal(resolveClientIp(spoofedReq, { trustProxy: false }), '192.0.2.5');
  assert.equal(
    resolveClientIp(makeIpReq({ 'x-forwarded-for': '198.51.100.99' }), { trustProxy: false }),
    'untrusted-proxy-unknown'
  );

  // Trusted proxy: right-to-left hop counting defeats leftmost spoofed header
  const multiHopReq = makeIpReq({
    'x-forwarded-for': '198.51.100.1, 203.0.113.42, 10.0.0.10, 10.0.0.20',
  });
  assert.equal(resolveClientIp(multiHopReq, { trustProxy: true, trustedProxyHops: 1 }), '10.0.0.20');
  assert.equal(resolveClientIp(multiHopReq, { trustProxy: true, trustedProxyHops: 2 }), '10.0.0.10');
  assert.equal(resolveClientIp(multiHopReq, { trustProxy: true, trustedProxyHops: 3 }), '203.0.113.42');

  // Config validation
  const devValidation = validateAuthProxyConfig(makeEnv({ NODE_ENV: 'development' }));
  assert.equal(devValidation.valid, true);
  assert.equal(devValidation.trustProxy, false);
  assert.equal(devValidation.warnings.length, 0);

  const prodWarn = validateAuthProxyConfig(makeEnv({ NODE_ENV: 'production' }));
  assert.equal(prodWarn.valid, true);
  assert.ok(prodWarn.warnings.some((w) => w.includes('AUTH_TRUST_PROXY=false')));
  assert.ok(prodWarn.warnings.some((w) => w.includes('AUTH_RATE_LIMIT_FAIL_CLOSED=false')));

  const badConfig = validateAuthProxyConfig(
    makeEnv({
      AUTH_TRUST_PROXY: 'maybe',
      AUTH_TRUSTED_PROXY_HOPS: '99',
    })
  );
  assert.equal(badConfig.valid, false);
  assert.equal(badConfig.errors.length, 2);

  // Fail-closed mode rejects requests when distributed Firestore store is unavailable
  const failClosedLimiter = new AuthRateLimiter({
    store: null,
    config: { failClosed: true },
  });
  const outcome = await failClosedLimiter.consumeIp(makeIpReq({}, '203.0.113.5'));
  assert.equal(outcome.allowed, false);
  assert.equal(outcome.unavailable, true);
  assert.equal(outcome.degraded, true);
});

// ============================================================================
// 8. Comments Authorization Hardening Tests
// ============================================================================

test('[Comments Security] firestore.rules scopes comment reads/creates strictly to public community projects or project owners/admins and prevents projectId reassignment', () => {
  const rules = readText('firestore.rules');
  const commentsBlock = extractMatchBlock(rules, 'match /comments/{commentId}');

  assert.doesNotMatch(commentsBlock, /allow read:\s*if\s*isAuthenticated\(\)/);
  assert.match(commentsBlock, /allow get, list:\s*if isPublicCommunityProject\(resource\.data\.projectId\)/);
  assert.match(commentsBlock, /isProjectOwnerDoc\(resource\.data\.projectId\)/);

  assert.match(commentsBlock, /allow create:\s*if isActiveAccount\(\)/);
  assert.match(commentsBlock, /validCommentFields\(commentId\)/);
  assert.match(commentsBlock, /isPublicCommunityProject\(request\.resource\.data\.projectId\)/);
  assert.match(commentsBlock, /isProjectOwnerDoc\(request\.resource\.data\.projectId\)/);

  assert.match(commentsBlock, /request\.resource\.data\.projectId == resource\.data\.projectId/);
  assert.match(commentsBlock, /affectedKeys\(\)\.hasOnly\(\['body'\]\)/);

  assert.match(commentsBlock, /allow delete:\s*if isOwner\(resource\.data\.authorId\)/);
  assert.match(commentsBlock, /isProjectOwnerDoc\(resource\.data\.projectId\)/);
});

// ============================================================================
// 9. Account Deletion Cascade Tests (Phases 03-05 Integration)
// ============================================================================

test('[Account Deletion Cascade] cleans workspaces, projects, revisions, VFS, and unshared Storage blobs while preserving shared cross-project Storage blobs and supporting retry', async () => {
  const store = new CascadeTestUsersStore();
  const authProvider = new MockUsersAuthProvider();
  const vfsStore = new InMemoryVfsStoreForCascade();
  const storage = new InMemoryVfsStorageForCascade();

  store.seedUser('uid-alice', 'alice@oriv.studio', 'USER');
  store.seedUser('uid-bob', 'bob@oriv.studio', 'USER');

  store.collections[FIRESTORE_COLLECTIONS.WORKSPACES].set('ws_alice_01', {
    workspaceId: 'ws_alice_01',
    ownerUid: 'uid-alice',
  });
  store.collections[FIRESTORE_COLLECTIONS.PROJECTS].set('proj_alice_01', {
    projectId: 'proj_alice_01',
    ownerId: 'uid-alice',
    ownerUid: 'uid-alice',
    workspaceId: 'ws_alice_01',
  });
  store.collections[FIRESTORE_COLLECTIONS.PROJECT_REVISIONS].set('rev_alice_01', {
    revisionId: 'rev_alice_01',
    projectId: 'proj_alice_01',
    ownerUid: 'uid-alice',
  });

  const privateKey = 'projects/proj_alice_01/vfs/file_1111111111111111/crev_1111111111111111';
  const sharedKey = 'projects/proj_alice_01/vfs/file_2222222222222222/crev_2222222222222222';
  const now = new Date().toISOString();

  await vfsStore.createDirectory({
    directoryId: 'dir_1111111111111111',
    projectId: 'proj_alice_01',
    ownerUid: 'uid-alice',
    parentDirectoryId: null,
    name: 'src',
    normalizedName: 'src',
    version: 1,
    createdAt: now,
    updatedAt: now,
  });

  await vfsStore.createFile({
    fileId: 'file_1111111111111111',
    projectId: 'proj_alice_01',
    ownerUid: 'uid-alice',
    directoryId: 'dir_1111111111111111',
    name: 'main.ino',
    normalizedName: 'main.ino',
    extension: '.ino',
    category: 'firmware',
    mimeType: 'text/plain',
    isBinary: false,
    size: 14,
    contentHash: 'a'.repeat(64),
    contentEncoding: 'utf-8',
    storageKey: privateKey,
    contentRevisionId: 'crev_1111111111111111',
    version: 1,
    createdAt: now,
    updatedAt: now,
  });

  await vfsStore.createFile({
    fileId: 'file_2222222222222222',
    projectId: 'proj_alice_01',
    ownerUid: 'uid-alice',
    directoryId: null,
    name: 'shared.h',
    normalizedName: 'shared.h',
    extension: '.h',
    category: 'firmware',
    mimeType: 'text/plain',
    isBinary: false,
    size: 12,
    contentHash: 'b'.repeat(64),
    contentEncoding: 'utf-8',
    storageKey: sharedKey,
    contentRevisionId: 'crev_2222222222222222',
    version: 1,
    createdAt: now,
    updatedAt: now,
  });

  // Bob's project still references sharedKey
  await vfsStore.createFile({
    fileId: 'file_3333333333333333',
    projectId: 'proj_bob_01',
    ownerUid: 'uid-bob',
    directoryId: null,
    name: 'shared.h',
    normalizedName: 'shared.h',
    extension: '.h',
    category: 'firmware',
    mimeType: 'text/plain',
    isBinary: false,
    size: 12,
    contentHash: 'b'.repeat(64),
    contentEncoding: 'utf-8',
    storageKey: sharedKey,
    contentRevisionId: 'crev_2222222222222222',
    version: 1,
    createdAt: now,
    updatedAt: now,
  });

  storage.objects.set(privateKey, Buffer.from('void setup(){}'));
  storage.objects.set(sharedKey, Buffer.from('#pragma once'));

  // Inject transient failure on attempt 1 to verify checkpointed retry
  storage.failDeleteKeyOnce.add(privateKey);

  const nowMs = Date.now();
  const attempt1 = await orchestrateAccountDeletion(store, authProvider, {
    actor: {
      uid: 'uid-alice',
      email: 'alice@oriv.studio',
      systemRole: 'USER',
      authTime: Math.floor(nowMs / 1000),
    },
    confirmation: 'DELETE_MY_ACCOUNT',
    reason: 'Leaving Ori V Studio',
    nowMs,
    vfsContext: { vfsStore, storage },
  });

  assert.equal(attempt1.ok, true);
  if (attempt1.ok) {
    assert.equal(attempt1.job.status, 'PARTIAL_FAILURE');
    assert.equal(attempt1.job.failedSteps[0]?.step, 'cleanup_project_filesystems');
    assert.ok(attempt1.job.storageCleanup?.vfsDeletionJobIds.proj_alice_01);

    const attempt2 = await orchestrateAccountDeletion(store, authProvider, {
      actor: {
        uid: 'uid-alice',
        email: 'alice@oriv.studio',
        systemRole: 'USER',
        authTime: Math.floor(nowMs / 1000),
      },
      confirmation: 'DELETE_MY_ACCOUNT',
      reason: 'Retry account deletion',
      retryJobId: attempt1.job.jobId,
      nowMs,
      vfsContext: { vfsStore, storage },
    });

    assert.equal(attempt2.ok, true);
    if (attempt2.ok) {
      assert.equal(attempt2.job.status, 'COMPLETED');
      assert.equal(attempt2.job.orphanCheck.verified, true);
      assert.equal(attempt2.job.deletedCounts.workspaces, 1);
      assert.equal(attempt2.job.deletedCounts.projects, 1);
      assert.equal(attempt2.job.deletedCounts.projectRevisions, 1);
      assert.equal(store.collections[FIRESTORE_COLLECTIONS.WORKSPACES].size, 0);
      assert.equal(store.collections[FIRESTORE_COLLECTIONS.PROJECTS].size, 0);
      assert.equal(store.collections[FIRESTORE_COLLECTIONS.PROJECT_REVISIONS].size, 0);

      assert.equal(storage.objects.has(privateKey), false);
      assert.equal(storage.objects.has(sharedKey), true);
      assert.ok(attempt2.job.storageCleanup?.deletedStorageKeys.includes(privateKey));
      assert.ok(attempt2.job.storageCleanup?.preservedStorageKeys.includes(sharedKey));
      assert.ok(vfsStore.files.has('file_3333333333333333'));

      assert.ok(
        attempt2.job.preservedSharedResources.some(
          (r) => r.collection === FIRESTORE_COLLECTIONS.FILESYSTEM_DELETION_JOBS
        )
      );
      assert.ok(authProvider.deleted.has('uid-alice'));

      const replay = await orchestrateAccountDeletion(store, authProvider, {
        actor: {
          uid: 'uid-alice',
          email: 'alice@oriv.studio',
          systemRole: 'USER',
          authTime: Math.floor(nowMs / 1000),
        },
        confirmation: 'DELETE_MY_ACCOUNT',
        reason: 'Duplicate call',
        nowMs,
        vfsContext: { vfsStore, storage },
      });
      assert.equal(replay.ok, true);
      if (replay.ok) assert.equal(replay.idempotentReplay, true);
    }
  }
});

test('[Account Deletion Cascade] blocks deletion when owned workspace or project has foreign-owner dependencies', async () => {
  const store = new CascadeTestUsersStore();
  const authProvider = new MockUsersAuthProvider();
  store.seedUser('uid-owner', 'owner@oriv.studio', 'USER');
  store.seedUser('uid-other', 'other@oriv.studio', 'USER');

  store.collections[FIRESTORE_COLLECTIONS.WORKSPACES].set('ws_shared_01', {
    workspaceId: 'ws_shared_01',
    ownerUid: 'uid-owner',
  });
  store.collections[FIRESTORE_COLLECTIONS.PROJECTS].set('proj_foreign_in_ws', {
    projectId: 'proj_foreign_in_ws',
    ownerId: 'uid-other',
    ownerUid: 'uid-other',
    workspaceId: 'ws_shared_01',
  });
  store.collections[FIRESTORE_COLLECTIONS.PROJECTS].set('proj_owned_sub', {
    projectId: 'proj_owned_sub',
    ownerId: 'uid-owner',
    ownerUid: 'uid-owner',
    workspaceId: null,
  });
  store.collections[FIRESTORE_COLLECTIONS.SUBMISSIONS].set('sub_foreign_01', {
    submissionId: 'sub_foreign_01',
    projectId: 'proj_owned_sub',
    studentId: 'uid-other',
  });

  const nowMs = Date.now();
  const outcome = await orchestrateAccountDeletion(store, authProvider, {
    actor: {
      uid: 'uid-owner',
      email: 'owner@oriv.studio',
      systemRole: 'USER',
      authTime: Math.floor(nowMs / 1000),
    },
    confirmation: 'DELETE_MY_ACCOUNT',
    reason: 'Attempt delete with shared dependencies',
    nowMs,
  });

  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.status, 409);
    assert.equal(outcome.code, 'DELETION_BLOCKED_BY_SHARED_RESOURCES');
    assert.equal(outcome.job?.status, 'BLOCKED');
    assert.equal(outcome.job?.blockedResources.length, 2);
    assert.ok(outcome.job?.blockedResources.some((b) => b.resourceId === 'ws_shared_01'));
    assert.ok(outcome.job?.blockedResources.some((b) => b.resourceId === 'proj_owned_sub'));
    assert.ok(store.users.has('uid-owner'));
    assert.equal(authProvider.deleted.size, 0);
  }
});
