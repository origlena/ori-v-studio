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
import {
  mergeUserPreferences,
  sanitizeActivityMetadata,
  userProfilePatchSchema,
} from '@/server/users/validation';
import {
  assignUserRole,
  bootstrapInitialSuperAdmin,
} from '@/server/users/role.service';
import {
  createAccountActivityRouteHandlers,
  createAccountDeletionRouteHandlers,
  createAdminUserDetailRouteHandlers,
  createAdminUsersRouteHandlers,
  createProfileRouteHandlers,
} from '@/server/users/route-handlers';
import { GET as prodProfileGet } from '@/app/api/profile/route';
import { GET as prodAdminUsersGet } from '@/app/api/admin/users/route';
import { GET as prodActivityGet } from '@/app/api/account/activity/route';
import { POST as prodDeletionPost } from '@/app/api/account/deletion/route';

/**
 * In-memory transactional store implementing `UsersDataStore` for deterministic
 * unit and integration testing without external cloud dependencies.
 */
class InMemoryUsersDataStore implements UsersDataStore {
  users = new Map<string, UserProfileDocument>();
  roleAssignments = new Map<string, RoleAssignmentRecord>();
  activities: UserActivityRecord[] = [];
  deletionJobs = new Map<string, AccountDeletionJob>();

  // Multi-collection document maps for deletion & orphan-verification testing
  collections: Record<string, Map<string, Record<string, unknown>>> = {
    [FIRESTORE_COLLECTIONS.PROJECTS]: new Map(),
    [FIRESTORE_COLLECTIONS.PROJECT_VERSIONS]: new Map(),
    [FIRESTORE_COLLECTIONS.BUILDS]: new Map(),
    [FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS]: new Map(),
    [FIRESTORE_COLLECTIONS.COMMENTS]: new Map(),
    [FIRESTORE_COLLECTIONS.SUBMISSIONS]: new Map(),
    [FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS]: new Map(),
    [FIRESTORE_COLLECTIONS.CLASSROOMS]: new Map(),
    [FIRESTORE_COLLECTIONS.ASSIGNMENTS]: new Map(),
    [FIRESTORE_COLLECTIONS.NOTIFICATIONS]: new Map(),
    [FIRESTORE_COLLECTIONS.USAGE_RECORDS]: new Map(),
  };

  // Optional test hooks to simulate mid-flight failures or lingering orphan refs
  failDeleteCollectionOnce = new Set<string>();
  injectedOrphanRefs: Array<{ collection: string; resourceId: string }> = [];
  private seq = 1;

  private nextIso(): string {
    const base = Date.UTC(2026, 11, 14, 12, 0, 0) + this.seq * 1000;
    this.seq += 1;
    return new Date(base).toISOString();
  }

  seedUser(
    uid: string,
    overrides: Partial<UserProfileDocument> = {}
  ): UserProfileDocument {
    const ts = this.nextIso();
    const systemRole: SystemRole = overrides.systemRole ?? 'USER';
    const profile: UserProfileDocument = {
      uid,
      displayName: overrides.displayName ?? `User ${uid}`,
      name: overrides.name ?? overrides.displayName ?? `User ${uid}`,
      email: overrides.email ?? `${uid}@oriv.dev`,
      photoURL: overrides.photoURL ?? null,
      bio: overrides.bio ?? '',
      role: overrides.role ?? 'Embedded Engineer',
      accountRole: systemRole === 'USER' ? 'engineer' : 'admin',
      systemRole,
      organization: overrides.organization ?? 'ORI V Lab',
      plan: overrides.plan ?? 'Student Free',
      emailVerified: overrides.emailVerified ?? true,
      accountStatus: overrides.accountStatus ?? 'ACTIVE',
      preferences: mergeUserPreferences(DEFAULT_USER_PREFERENCES, overrides.preferences),
      profileVersion: overrides.profileVersion ?? 1,
      suspendedAt: overrides.suspendedAt ?? null,
      suspendedReason: overrides.suspendedReason ?? null,
      suspendedBy: overrides.suspendedBy ?? null,
      createdAt: overrides.createdAt ?? ts,
      updatedAt: overrides.updatedAt ?? ts,
    };
    this.users.set(uid, profile);

    if (systemRole !== 'USER') {
      this.roleAssignments.set(uid, {
        uid,
        role: systemRole,
        assignedBy: 'seed',
        previousRole: null,
        reason: 'Seeded role for test suite',
        bootstrap: systemRole === 'SUPER_ADMIN',
        assignedAt: ts,
        updatedAt: ts,
      });
    }
    return profile;
  }

  async getUserProfile(uid: string): Promise<UserProfileDocument | null> {
    const existing = this.users.get(uid);
    return existing ? structuredClone(existing) : null;
  }

  async ensureUserProfile(input: {
    uid: string;
    email: string;
    displayName: string;
    photoURL: string | null;
    emailVerified: boolean;
  }): Promise<{ profile: UserProfileDocument; created: boolean }> {
    const existing = this.users.get(input.uid);
    if (existing) {
      return { profile: structuredClone(existing), created: false };
    }
    const ts = this.nextIso();
    const profile: UserProfileDocument = {
      uid: input.uid,
      displayName: input.displayName,
      name: input.displayName,
      email: input.email,
      photoURL: input.photoURL,
      ...(input.photoURL ? { avatarUrl: input.photoURL } : {}),
      bio: '',
      role: 'Embedded Engineer',
      accountRole: 'engineer',
      systemRole: 'USER',
      organization: '',
      plan: 'Student Free',
      emailVerified: input.emailVerified,
      accountStatus: 'ACTIVE',
      preferences: { ...DEFAULT_USER_PREFERENCES },
      profileVersion: 1,
      suspendedAt: null,
      suspendedReason: null,
      suspendedBy: null,
      createdAt: ts,
      updatedAt: ts,
    };
    this.users.set(input.uid, profile);
    return { profile: structuredClone(profile), created: true };
  }

  async updateUserProfileTransactional(input: {
    uid: string;
    patch: ProfileUpdatePatch;
    expectedProfileVersion?: number;
    authEmail: string;
    authEmailVerified: boolean;
  }) {
    const existing = this.users.get(input.uid);
    if (!existing) {
      return { ok: false as const, code: 'NOT_FOUND' as const, message: 'User profile not found.' };
    }
    if (existing.accountStatus !== 'ACTIVE') {
      return {
        ok: false as const,
        code: 'ACCOUNT_LOCKED' as const,
        message: `Profile cannot be updated while account status is ${existing.accountStatus}.`,
      };
    }
    if (
      typeof input.expectedProfileVersion === 'number' &&
      existing.profileVersion !== input.expectedProfileVersion
    ) {
      return {
        ok: false as const,
        code: 'VERSION_CONFLICT' as const,
        currentVersion: existing.profileVersion,
        message: `Profile version mismatch: expected ${input.expectedProfileVersion}, current is ${existing.profileVersion}.`,
      };
    }

    const changedFields: string[] = [];
    const next: UserProfileDocument = structuredClone(existing);
    if (input.patch.displayName !== undefined) {
      next.displayName = input.patch.displayName;
      next.name = input.patch.displayName;
      changedFields.push('displayName');
    }
    if (input.patch.bio !== undefined) {
      next.bio = input.patch.bio;
      changedFields.push('bio');
    }
    if (input.patch.photoURL !== undefined) {
      next.photoURL = input.patch.photoURL;
      if (input.patch.photoURL) {
        next.avatarUrl = input.patch.photoURL;
      } else {
        delete next.avatarUrl;
      }
      changedFields.push('photoURL');
    }
    if (input.patch.role !== undefined) {
      next.role = input.patch.role;
      changedFields.push('role');
    }
    if (input.patch.organization !== undefined) {
      next.organization = input.patch.organization;
      changedFields.push('organization');
    }
    if (input.patch.preferences !== undefined) {
      next.preferences = mergeUserPreferences(existing.preferences, input.patch.preferences);
      changedFields.push('preferences');
    }

    next.email = input.authEmail || existing.email;
    next.emailVerified = input.authEmailVerified;
    next.profileVersion = existing.profileVersion + 1;
    next.updatedAt = this.nextIso();

    this.users.set(input.uid, next);
    return { ok: true as const, profile: structuredClone(next), changedFields };
  }

  async getRoleAssignment(uid: string): Promise<RoleAssignmentRecord | null> {
    const rec = this.roleAssignments.get(uid);
    return rec ? structuredClone(rec) : null;
  }

  async countSuperAdmins(excludeUid?: string): Promise<number> {
    let count = 0;
    for (const [uid, rec] of this.roleAssignments.entries()) {
      if (rec.role === 'SUPER_ADMIN' && uid !== excludeUid) {
        count += 1;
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
    const target = this.users.get(input.targetUid);
    if (!target) {
      return {
        ok: false as const,
        code: 'TARGET_NOT_FOUND' as const,
        message: 'Target user not found.',
      };
    }

    const currentRole: SystemRole =
      this.roleAssignments.get(input.targetUid)?.role ?? target.systemRole ?? 'USER';
    if (currentRole === input.newRole) {
      return {
        ok: false as const,
        code: 'ALREADY_HAS_ROLE' as const,
        message: `User already has role ${input.newRole}.`,
      };
    }

    if (currentRole === 'SUPER_ADMIN' && input.newRole !== 'SUPER_ADMIN') {
      const remaining = await this.countSuperAdmins(input.targetUid);
      if (remaining === 0) {
        return {
          ok: false as const,
          code: 'LAST_SUPER_ADMIN' as const,
          message: 'Cannot demote the last remaining SUPER_ADMIN account.',
        };
      }
    }

    const now = this.nextIso();
    const assignment: RoleAssignmentRecord = {
      uid: input.targetUid,
      role: input.newRole,
      assignedBy: input.actorUid,
      previousRole: currentRole,
      reason: input.reason,
      bootstrap: Boolean(input.bootstrap),
      assignedAt: now,
      updatedAt: now,
    };

    this.roleAssignments.set(input.targetUid, assignment);
    target.systemRole = input.newRole;
    target.accountRole = input.newRole === 'USER' ? 'engineer' : 'admin';
    target.profileVersion += 1;
    target.updatedAt = now;
    this.users.set(input.targetUid, target);

    return {
      ok: true as const,
      assignment: structuredClone(assignment),
      previousRole: currentRole,
    };
  }

  async updateAccountStatusTransactional(input: {
    targetUid: string;
    newStatus: AccountStatus;
    actorUid: string;
    reason: string;
  }) {
    const target = this.users.get(input.targetUid);
    if (!target) {
      return {
        ok: false as const,
        code: 'TARGET_NOT_FOUND' as const,
        message: 'Target user not found.',
      };
    }

    const targetRole = this.roleAssignments.get(input.targetUid)?.role ?? target.systemRole;
    if (
      targetRole === 'SUPER_ADMIN' &&
      (input.newStatus === 'SUSPENDED' ||
        input.newStatus === 'PENDING_DELETION' ||
        input.newStatus === 'DELETED')
    ) {
      const remaining = await this.countSuperAdmins(input.targetUid);
      if (remaining === 0) {
        return {
          ok: false as const,
          code: 'LAST_SUPER_ADMIN' as const,
          message: 'Cannot suspend or deactivate the last remaining SUPER_ADMIN.',
        };
      }
    }

    const previousStatus = target.accountStatus;
    if (previousStatus === input.newStatus) {
      return {
        ok: false as const,
        code: 'INVALID_TRANSITION' as const,
        message: `Account is already in status ${input.newStatus}.`,
      };
    }

    const now = this.nextIso();
    target.accountStatus = input.newStatus;
    target.profileVersion += 1;
    target.updatedAt = now;
    if (input.newStatus === 'SUSPENDED') {
      target.suspendedAt = now;
      target.suspendedBy = input.actorUid;
      target.suspendedReason = input.reason;
    } else if (input.newStatus === 'ACTIVE') {
      target.suspendedAt = null;
      target.suspendedBy = null;
      target.suspendedReason = null;
    }

    this.users.set(input.targetUid, target);
    return { ok: true as const, profile: structuredClone(target), previousStatus };
  }

  async listUsers(input: {
    limit: number;
    cursor?: string;
    status?: AccountStatus;
    role?: SystemRole;
    search?: string;
  }): Promise<PaginatedResponse<AdminUserSummary>> {
    const sorted = Array.from(this.users.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );

    const searchLower = input.search?.trim().toLowerCase() ?? '';
    let filtered = sorted.filter((u) => {
      if (input.status && u.accountStatus !== input.status) return false;
      if (input.role && u.systemRole !== input.role) return false;
      if (searchLower) {
        const hay = `${u.uid} ${u.displayName} ${u.email}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    });

    if (input.cursor) {
      const idx = filtered.findIndex((u) => u.uid === input.cursor);
      filtered = idx >= 0 ? filtered.slice(idx + 1) : [];
    }

    const hasMore = filtered.length > input.limit;
    const slice = filtered.slice(0, input.limit);
    const items: AdminUserSummary[] = slice.map((u) => ({
      uid: u.uid,
      displayName: u.displayName,
      email: u.email,
      photoURL: u.photoURL,
      systemRole: u.systemRole,
      accountRole: u.accountRole,
      accountStatus: u.accountStatus,
      emailVerified: u.emailVerified,
      profileVersion: u.profileVersion,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
    }));

    return {
      items,
      nextCursor: hasMore && slice.length > 0 ? slice[slice.length - 1].uid : null,
      hasMore,
      count: items.length,
    };
  }

  async appendActivity(input: {
    eventType: UserActivityEventType;
    actorUid: string;
    targetUid: string;
    actorRole: SystemRole;
    metadata: Record<string, string | number | boolean | null>;
  }): Promise<UserActivityRecord> {
    const record: UserActivityRecord = {
      activityId: `act_${String(this.seq).padStart(6, '0')}`,
      eventType: input.eventType,
      actorUid: input.actorUid,
      targetUid: input.targetUid,
      actorRole: input.actorRole,
      createdAt: this.nextIso(),
      metadata: { ...input.metadata },
    };
    this.activities.push(record);
    return structuredClone(record);
  }

  async listActivity(input: {
    targetUid: string;
    limit: number;
    cursor?: string;
    eventType?: UserActivityEventType;
  }): Promise<PaginatedResponse<UserActivityRecord>> {
    let filtered = this.activities
      .filter((a) => a.targetUid === input.targetUid)
      .filter((a) => (!input.eventType ? true : a.eventType === input.eventType))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    if (input.cursor) {
      const idx = filtered.findIndex((a) => a.activityId === input.cursor);
      filtered = idx >= 0 ? filtered.slice(idx + 1) : [];
    }

    const hasMore = filtered.length > input.limit;
    const items = filtered.slice(0, input.limit).map((a) => structuredClone(a));
    return {
      items,
      nextCursor: hasMore && items.length > 0 ? items[items.length - 1].activityId : null,
      hasMore,
      count: items.length,
    };
  }

  async getDeletionJob(jobId: string): Promise<AccountDeletionJob | null> {
    const job = this.deletionJobs.get(jobId);
    return job ? structuredClone(job) : null;
  }

  async getLatestDeletionJobForUser(targetUid: string): Promise<AccountDeletionJob | null> {
    const matching = Array.from(this.deletionJobs.values())
      .filter((j) => j.targetUid === targetUid)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return matching[0] ? structuredClone(matching[0]) : null;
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

    const classrooms = this.collections[FIRESTORE_COLLECTIONS.CLASSROOMS];
    const members = this.collections[FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS];

    for (const [classroomId, data] of classrooms.entries()) {
      if (data.instructorId !== uid) continue;
      let otherCount = 0;
      for (const m of members.values()) {
        if (m.classroomId === classroomId && m.userId !== uid) {
          otherCount += 1;
        }
      }
      if (otherCount > 0) {
        blocked.push({
          collection: FIRESTORE_COLLECTIONS.CLASSROOMS,
          resourceId: classroomId,
          reason:
            'Classroom has active enrolled members; transfer ownership before deleting instructor account.',
          otherMemberCount: otherCount,
        });
      } else {
        emptyOwnedClassroomIds.push(classroomId);
      }
    }

    return { blocked, emptyOwnedClassroomIds };
  }

  async deleteOwnedDocumentsByField(
    collectionName: string,
    ownerField: string,
    uid: string
  ): Promise<number> {
    if (this.failDeleteCollectionOnce.has(collectionName)) {
      this.failDeleteCollectionOnce.delete(collectionName);
      throw new Error(`Simulated transient failure deleting from ${collectionName}`);
    }
    const col = this.collections[collectionName];
    if (!col) return 0;
    let deleted = 0;
    for (const [id, data] of Array.from(col.entries())) {
      if (data[ownerField] === uid) {
        col.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }

  async deleteAssignmentsForClassroom(classroomId: string): Promise<number> {
    const col = this.collections[FIRESTORE_COLLECTIONS.ASSIGNMENTS];
    let deleted = 0;
    for (const [id, data] of Array.from(col.entries())) {
      if (data.classroomId === classroomId) {
        col.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }

  async deleteDocumentById(collectionName: string, docId: string): Promise<boolean> {
    if (this.failDeleteCollectionOnce.has(collectionName)) {
      this.failDeleteCollectionOnce.delete(collectionName);
      throw new Error(`Simulated transient failure deleting ${collectionName}/${docId}`);
    }
    if (collectionName === FIRESTORE_COLLECTIONS.USERS) {
      return this.users.delete(docId);
    }
    if (collectionName === FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS) {
      return this.roleAssignments.delete(docId);
    }
    const col = this.collections[collectionName];
    return col ? col.delete(docId) : false;
  }

  async findRemainingUserOwnedReferences(
    uid: string
  ): Promise<Array<{ collection: string; resourceId: string }>> {
    const refs: Array<{ collection: string; resourceId: string }> = [...this.injectedOrphanRefs];

    if (this.users.has(uid)) {
      refs.push({ collection: FIRESTORE_COLLECTIONS.USERS, resourceId: uid });
    }
    if (this.roleAssignments.has(uid)) {
      refs.push({ collection: FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS, resourceId: uid });
    }

    const checks: Array<[string, string]> = [
      [FIRESTORE_COLLECTIONS.PROJECTS, 'ownerId'],
      [FIRESTORE_COLLECTIONS.PROJECT_VERSIONS, 'ownerId'],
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
      for (const [id, data] of col.entries()) {
        if (data[field] === uid) {
          refs.push({ collection: colName, resourceId: id });
        }
      }
    }

    if (this.collections[FIRESTORE_COLLECTIONS.USAGE_RECORDS].has(uid)) {
      refs.push({ collection: FIRESTORE_COLLECTIONS.USAGE_RECORDS, resourceId: uid });
    }

    return refs;
  }
}

class InMemoryUsersAuthProvider implements UsersAuthProvider {
  revokedUids: string[] = [];
  disabledMap = new Map<string, boolean>();
  deletedUids = new Set<string>();
  failDeleteOnce = false;

  async revokeRefreshTokens(uid: string): Promise<void> {
    this.revokedUids.push(uid);
  }

  async setUserDisabled(uid: string, disabled: boolean): Promise<void> {
    this.disabledMap.set(uid, disabled);
  }

  async deleteUser(uid: string): Promise<void> {
    if (this.failDeleteOnce) {
      this.failDeleteOnce = false;
      throw new Error('Simulated Auth service timeout during user deletion');
    }
    this.deletedUids.add(uid);
  }
}

interface TokenClaimsFixture {
  uid: string;
  email: string;
  name?: string;
  emailVerified?: boolean;
  authTime?: number;
}

function createGuardDeps(tokens: Record<string, TokenClaimsFixture>): AuthGuardDependencies {
  const allowAllStore: RateLimitStore = {
    mode: 'custom-store',
    consume: async (_keyHash, rule, nowMs) => ({
      allowed: true,
      remaining: Math.max(0, rule.capacity - 1),
      resetAtMs: nowMs + rule.windowMs,
      retryAfterSeconds: 0,
    }),
  };

  const rateLimiter = new AuthRateLimiter({
    store: allowAllStore,
    config: {
      ipMax: 500,
      uidMax: 500,
    },
  });

  return {
    rateLimiter,
    verifyIdToken: async (token: string) => {
      const fixture = tokens[token];
      if (!fixture) {
        return {
          ok: false,
          code: 'INVALID_TOKEN' as const,
          message: 'Invalid bearer token.',
        };
      }
      const authTime = fixture.authTime ?? Math.floor(Date.now() / 1000);
      return {
        ok: true,
        revocationChecked: true,
        decoded: {
          uid: fixture.uid,
          sub: fixture.uid,
          aud: 'analytical-portfolio-xqmt3',
          iss: 'https://securetoken.google.com/analytical-portfolio-xqmt3',
          email: fixture.email,
          name: fixture.name ?? undefined,
          email_verified: fixture.emailVerified ?? true,
          auth_time: authTime,
          iat: authTime,
          exp: authTime + 3600,
          firebase: {
            identities: {},
            sign_in_provider: 'password',
          },
        },
      };
    },
    verifySessionCookie: async () => ({
      ok: false,
      code: 'INVALID_TOKEN' as const,
      message: 'Session cookie not present.',
    }),
  };
}

function makeRequest(
  url: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    includeOrigin?: boolean;
  } = {}
): NextRequest {
  const headers = new Headers();
  if (options.token) {
    headers.set('authorization', `Bearer ${options.token}`);
  }
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  if (options.includeOrigin !== false && options.method && options.method !== 'GET') {
    headers.set('origin', 'http://localhost:3000');
    headers.set('host', 'localhost:3000');
  }
  return new NextRequest(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

// ============================================================================
// SECTION A — PROFILE MANAGEMENT TESTS [Simulated Store / Test Double]
// ============================================================================

test('[Simulated Store] PROFILE: auto-provisions profile on GET, updates permitted fields, increments profileVersion, and logs activity', async () => {
  const store = new InMemoryUsersDataStore();
  const guardDeps = createGuardDeps({
    'tok-alice': { uid: 'uid_alice', email: 'alice@oriv.dev', name: 'Alice Chen' },
  });
  const handlers = createProfileRouteHandlers({
    getStore: () => store,
    guardDeps,
  });

  // 1. First GET auto-provisions canonical profile
  const getRes = await handlers.GET(
    makeRequest('http://localhost:3000/api/profile', { token: 'tok-alice' })
  );
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();
  assert.equal(getJson.created, true);
  assert.equal(getJson.profile.uid, 'uid_alice');
  assert.equal(getJson.profile.displayName, 'Alice Chen');
  assert.equal(getJson.profile.email, 'alice@oriv.dev');
  assert.equal(getJson.profile.accountStatus, 'ACTIVE');
  assert.equal(getJson.profile.profileVersion, 1);
  assert.equal(getJson.profile.preferences.theme, 'dark');

  // 2. PATCH updates permitted fields and increments profileVersion
  const patchRes = await handlers.PATCH(
    makeRequest('http://localhost:3000/api/profile', {
      method: 'PATCH',
      token: 'tok-alice',
      body: {
        displayName: '  Dr. Alice   Chen  ',
        bio: 'Embedded firmware architect',
        photoURL: 'https://cdn.oriv.dev/avatars/alice.png',
        preferences: { theme: 'light', editorFontSize: 16 },
        expectedProfileVersion: 1,
      },
    })
  );
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  assert.equal(patchJson.updated, true);
  assert.equal(patchJson.profileVersion, 2);
  assert.equal(patchJson.profile.displayName, 'Dr. Alice Chen');
  assert.equal(patchJson.profile.bio, 'Embedded firmware architect');
  assert.equal(patchJson.profile.photoURL, 'https://cdn.oriv.dev/avatars/alice.png');
  assert.equal(patchJson.profile.preferences.theme, 'light');
  assert.equal(patchJson.profile.preferences.editorFontSize, 16);

  // 3. Activity log recorded both PROFILE_CREATED and PROFILE_UPDATED
  const events = store.activities.map((a) => a.eventType);
  assert.ok(events.includes('PROFILE_CREATED'));
  assert.ok(events.includes('PROFILE_UPDATED'));
});

test('[Simulated Store] PROFILE: rejects unauthorized access, UID spoofing, email modification, and invalid inputs', async () => {
  const store = new InMemoryUsersDataStore();
  store.seedUser('uid_bob', { email: 'bob@oriv.dev', displayName: 'Bob Patel' });
  const guardDeps = createGuardDeps({
    'tok-bob': { uid: 'uid_bob', email: 'bob@oriv.dev', name: 'Bob Patel' },
  });
  const handlers = createProfileRouteHandlers({ getStore: () => store, guardDeps });

  // Unauthorized GET
  const unauthRes = await handlers.GET(makeRequest('http://localhost:3000/api/profile'));
  assert.equal(unauthRes.status, 401);

  // UID spoofing attempt
  const spoofUidRes = await handlers.PATCH(
    makeRequest('http://localhost:3000/api/profile', {
      method: 'PATCH',
      token: 'tok-bob',
      body: { uid: 'uid_other', displayName: 'Spoofed Name' },
    })
  );
  assert.equal(spoofUidRes.status, 400);
  assert.equal((await spoofUidRes.json()).code, 'IMMUTABLE_FIELD_MODIFICATION');

  // Email modification attempt
  const emailModRes = await handlers.PATCH(
    makeRequest('http://localhost:3000/api/profile', {
      method: 'PATCH',
      token: 'tok-bob',
      body: { email: 'evil@attacker.test', bio: 'hi' },
    })
  );
  assert.equal(emailModRes.status, 400);
  assert.equal((await emailModRes.json()).code, 'IMMUTABLE_FIELD_MODIFICATION');

  // Role escalation via profile endpoint
  const roleModRes = await handlers.PATCH(
    makeRequest('http://localhost:3000/api/profile', {
      method: 'PATCH',
      token: 'tok-bob',
      body: { systemRole: 'SUPER_ADMIN', bio: 'promoted' },
    })
  );
  assert.equal(roleModRes.status, 400);
  assert.equal((await roleModRes.json()).code, 'IMMUTABLE_FIELD_MODIFICATION');

  // Invalid non-HTTPS photoURL
  const badUrlRes = await handlers.PATCH(
    makeRequest('http://localhost:3000/api/profile', {
      method: 'PATCH',
      token: 'tok-bob',
      body: { photoURL: 'http://insecure.example.com/pic.png' },
    })
  );
  assert.equal(badUrlRes.status, 400);
  assert.equal((await badUrlRes.json()).code, 'INVALID_PROFILE_PAYLOAD');

  // Empty patch rejected
  const emptyRes = await handlers.PATCH(
    makeRequest('http://localhost:3000/api/profile', {
      method: 'PATCH',
      token: 'tok-bob',
      body: {},
    })
  );
  assert.equal(emptyRes.status, 400);
});

test('[Simulated Store] PROFILE: enforces optimistic concurrency via expectedProfileVersion during concurrent updates', async () => {
  const store = new InMemoryUsersDataStore();
  store.seedUser('uid_concur', { email: 'concur@oriv.dev', profileVersion: 1 });
  const guardDeps = createGuardDeps({
    'tok-concur': { uid: 'uid_concur', email: 'concur@oriv.dev' },
  });
  const handlers = createProfileRouteHandlers({ getStore: () => store, guardDeps });

  const [resA, resB] = await Promise.all([
    handlers.PATCH(
      makeRequest('http://localhost:3000/api/profile', {
        method: 'PATCH',
        token: 'tok-concur',
        body: { bio: 'First writer', expectedProfileVersion: 1 },
      })
    ),
    handlers.PATCH(
      makeRequest('http://localhost:3000/api/profile', {
        method: 'PATCH',
        token: 'tok-concur',
        body: { bio: 'Second writer stale', expectedProfileVersion: 1 },
      })
    ),
  ]);

  const statuses = [resA.status, resB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  const conflictRes = resA.status === 409 ? resA : resB;
  const conflictBody = await conflictRes.json();
  assert.equal(conflictBody.code, 'PROFILE_VERSION_CONFLICT');
  assert.equal(conflictBody.currentVersion, 2);
});

// ============================================================================
// SECTION B — ROLE & PRIVILEGE MANAGEMENT TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] ROLES: enforces SUPER_ADMIN hierarchy, blocks self-escalation, protects SUPER_ADMIN & last SUPER_ADMIN, and logs audit trail', async () => {
  const store = new InMemoryUsersDataStore();
  store.seedUser('uid_super1', { systemRole: 'SUPER_ADMIN', email: 'super1@oriv.dev' });
  store.seedUser('uid_admin1', { systemRole: 'ADMIN', email: 'admin1@oriv.dev' });
  store.seedUser('uid_user1', { systemRole: 'USER', email: 'user1@oriv.dev' });

  // 1. Self-escalation / self-demotion forbidden
  const selfRes = await assignUserRole(store, {
    actor: { uid: 'uid_admin1', systemRole: 'ADMIN' },
    targetUid: 'uid_admin1',
    newRole: 'SUPER_ADMIN',
    reason: 'Trying self escalation',
  });
  assert.equal(selfRes.ok, false);
  if (!selfRes.ok) assert.equal(selfRes.code, 'SELF_ROLE_CHANGE_FORBIDDEN');

  // 2. ADMIN cannot promote USER to ADMIN or modify SUPER_ADMIN
  const adminPromoteRes = await assignUserRole(store, {
    actor: { uid: 'uid_admin1', systemRole: 'ADMIN' },
    targetUid: 'uid_user1',
    newRole: 'ADMIN',
    reason: 'Unauthorized promotion',
  });
  assert.equal(adminPromoteRes.ok, false);
  if (!adminPromoteRes.ok) assert.equal(adminPromoteRes.code, 'INSUFFICIENT_ROLE_PRIVILEGE');

  const adminTouchSuperRes = await assignUserRole(store, {
    actor: { uid: 'uid_admin1', systemRole: 'ADMIN' },
    targetUid: 'uid_super1',
    newRole: 'USER',
    reason: 'Unauthorized demotion of super admin',
  });
  assert.equal(adminTouchSuperRes.ok, false);
  if (!adminTouchSuperRes.ok) assert.equal(adminTouchSuperRes.code, 'SUPER_ADMIN_PROTECTED');

  // 3. Regular USER cannot assign roles
  const userAssignRes = await assignUserRole(store, {
    actor: { uid: 'uid_user1', systemRole: 'USER' },
    targetUid: 'uid_admin1',
    newRole: 'USER',
    reason: 'Unauthorized',
  });
  assert.equal(userAssignRes.ok, false);
  if (!userAssignRes.ok) assert.equal(userAssignRes.code, 'INSUFFICIENT_ROLE_PRIVILEGE');

  // 4. SUPER_ADMIN can promote USER -> SUPER_ADMIN, then demote the second SUPER_ADMIN safely
  const promoteSuper2 = await assignUserRole(store, {
    actor: { uid: 'uid_super1', systemRole: 'SUPER_ADMIN' },
    targetUid: 'uid_user1',
    newRole: 'SUPER_ADMIN',
    reason: 'Second platform owner onboarded',
  });
  assert.equal(promoteSuper2.ok, true);
  if (promoteSuper2.ok) {
    assert.equal(promoteSuper2.previousRole, 'USER');
    assert.equal(promoteSuper2.assignment.role, 'SUPER_ADMIN');
  }

  // Now demote super2 back to ADMIN (valid since super1 still exists)
  const demoteSuper2 = await assignUserRole(store, {
    actor: { uid: 'uid_super1', systemRole: 'SUPER_ADMIN' },
    targetUid: 'uid_user1',
    newRole: 'ADMIN',
    reason: 'Transition to operational admin',
  });
  assert.equal(demoteSuper2.ok, true);

  // 5. Last SUPER_ADMIN protection enforced atomically in store
  const directLastSuperDemote = await store.assignRoleTransactional({
    targetUid: 'uid_super1',
    newRole: 'ADMIN',
    actorUid: 'system:check',
    reason: 'Attempt to demote last super admin',
  });
  assert.equal(directLastSuperDemote.ok, false);
  if (!directLastSuperDemote.ok) assert.equal(directLastSuperDemote.code, 'LAST_SUPER_ADMIN');

  // 6. Verify immutable ROLE_CHANGED audit entries
  const roleEvents = store.activities.filter((a) => a.eventType === 'ROLE_CHANGED');
  assert.equal(roleEvents.length, 2);
  assert.equal(roleEvents[0].actorUid, 'uid_super1');
  assert.equal(roleEvents[0].targetUid, 'uid_user1');
});

test('[Simulated Store] ROLES: explicit SUPER_ADMIN bootstrap enforces env allowlist, verified email, and single-use guard', async () => {
  const store = new InMemoryUsersDataStore();
  store.seedUser('uid_founder', { email: 'founder@oriv.dev', emailVerified: true });
  store.seedUser('uid_unverified', { email: 'founder@oriv.dev', emailVerified: false });

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    SUPER_ADMIN_BOOTSTRAP_EMAIL: 'founder@oriv.dev',
  };

  // Unverified email rejected
  const unverifiedRes = await bootstrapInitialSuperAdmin(
    store,
    {
      targetUid: 'uid_unverified',
      email: 'founder@oriv.dev',
      emailVerified: false,
      reason: 'Bootstrap attempt',
    },
    env
  );
  assert.equal(unverifiedRes.ok, false);
  if (!unverifiedRes.ok) assert.equal(unverifiedRes.code, 'BOOTSTRAP_NOT_AUTHORIZED');

  // Verified founder succeeds
  const okRes = await bootstrapInitialSuperAdmin(
    store,
    {
      targetUid: 'uid_founder',
      email: 'founder@oriv.dev',
      emailVerified: true,
      reason: 'Initial platform owner bootstrap',
    },
    env
  );
  assert.equal(okRes.ok, true);

  // Second bootstrap blocked once a SUPER_ADMIN exists
  const secondRes = await bootstrapInitialSuperAdmin(
    store,
    {
      targetUid: 'uid_founder',
      email: 'founder@oriv.dev',
      emailVerified: true,
      reason: 'Duplicate bootstrap attempt',
    },
    env
  );
  assert.equal(secondRes.ok, false);
  if (!secondRes.ok) assert.equal(secondRes.code, 'SUPER_ADMIN_ALREADY_PROVISIONED');
});

// ============================================================================
// SECTION C — ADMIN MANAGEMENT API TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] ADMIN: lists users with cursor pagination & filters, returns user detail + activity summary, suspends/reactivates accounts, and rejects non-admins', async () => {
  const store = new InMemoryUsersDataStore();
  const authProvider = new InMemoryUsersAuthProvider();
  store.seedUser('uid_super', { systemRole: 'SUPER_ADMIN', displayName: 'Super Owner', email: 'super@oriv.dev' });
  store.seedUser('uid_eng1', { systemRole: 'USER', displayName: 'Ada Engineer', email: 'ada@oriv.dev' });
  store.seedUser('uid_eng2', { systemRole: 'USER', displayName: 'Linus Maker', email: 'linus@oriv.dev' });
  store.seedUser('uid_eng3', { systemRole: 'USER', displayName: 'Grace Hardware', email: 'grace@oriv.dev' });

  const guardDeps = createGuardDeps({
    'tok-super': { uid: 'uid_super', email: 'super@oriv.dev' },
    'tok-user': { uid: 'uid_eng1', email: 'ada@oriv.dev' },
  });

  const listHandlers = createAdminUsersRouteHandlers({
    getStore: () => store,
    getAuthProvider: () => authProvider,
    guardDeps,
  });
  const detailHandlers = createAdminUserDetailRouteHandlers({
    getStore: () => store,
    getAuthProvider: () => authProvider,
    guardDeps,
  });
  const profileHandlers = createProfileRouteHandlers({
    getStore: () => store,
    guardDeps,
  });

  // 1. Non-admin access rejected with 403
  const forbiddenRes = await listHandlers.GET(
    makeRequest('http://localhost:3000/api/admin/users', { token: 'tok-user' })
  );
  assert.equal(forbiddenRes.status, 403);
  assert.equal((await forbiddenRes.json()).code, 'ADMIN_ACCESS_REQUIRED');

  // 2. Paginated admin listing (limit=2)
  const page1Res = await listHandlers.GET(
    makeRequest('http://localhost:3000/api/admin/users?limit=2', { token: 'tok-super' })
  );
  assert.equal(page1Res.status, 200);
  const page1 = await page1Res.json();
  assert.equal(page1.users.length, 2);
  assert.equal(page1.pagination.hasMore, true);
  assert.ok(page1.pagination.nextCursor);

  const page2Res = await listHandlers.GET(
    makeRequest(
      `http://localhost:3000/api/admin/users?limit=2&cursor=${encodeURIComponent(page1.pagination.nextCursor)}`,
      { token: 'tok-super' }
    )
  );
  const page2 = await page2Res.json();
  assert.equal(page2.users.length, 2);
  assert.equal(page2.pagination.hasMore, false);

  // 3. Search filter
  const searchRes = await listHandlers.GET(
    makeRequest('http://localhost:3000/api/admin/users?search=ada@oriv.dev', { token: 'tok-super' })
  );
  const searchBody = await searchRes.json();
  assert.equal(searchBody.users.length, 1);
  assert.equal(searchBody.users[0].uid, 'uid_eng1');

  // 4. Suspend user -> disables Auth user, revokes refresh tokens, blocks profile updates
  const suspendRes = await detailHandlers.PATCH(
    makeRequest('http://localhost:3000/api/admin/users/uid_eng1', {
      method: 'PATCH',
      token: 'tok-super',
      body: { action: 'SUSPEND', reason: 'Abusive build loop detected' },
    }),
    { params: Promise.resolve({ uid: 'uid_eng1' }) }
  );
  assert.equal(suspendRes.status, 200);
  assert.equal(authProvider.disabledMap.get('uid_eng1'), true);
  assert.ok(authProvider.revokedUids.includes('uid_eng1'));

  const blockedProfilePatch = await profileHandlers.PATCH(
    makeRequest('http://localhost:3000/api/profile', {
      method: 'PATCH',
      token: 'tok-user',
      body: { bio: 'Should fail while suspended' },
    })
  );
  assert.equal(blockedProfilePatch.status, 403);
  assert.equal((await blockedProfilePatch.json()).code, 'ACCOUNT_SUSPENDED');

  // 5. Inspect user detail with activity summary
  const detailRes = await detailHandlers.GET(
    makeRequest('http://localhost:3000/api/admin/users/uid_eng1', { token: 'tok-super' }),
    { params: Promise.resolve({ uid: 'uid_eng1' }) }
  );
  assert.equal(detailRes.status, 200);
  const detailJson = await detailRes.json();
  assert.equal(detailJson.user.accountStatus, 'SUSPENDED');
  assert.equal(detailJson.activitySummary.lastEventType, 'ACCOUNT_SUSPENDED');

  // 6. Reactivate user -> re-enables Auth user and restores ACTIVE status
  const reactivateRes = await detailHandlers.PATCH(
    makeRequest('http://localhost:3000/api/admin/users/uid_eng1', {
      method: 'PATCH',
      token: 'tok-super',
      body: { action: 'REACTIVATE', reason: 'Issue resolved after review' },
    }),
    { params: Promise.resolve({ uid: 'uid_eng1' }) }
  );
  assert.equal(reactivateRes.status, 200);
  assert.equal(authProvider.disabledMap.get('uid_eng1'), false);
  assert.equal((await store.getUserProfile('uid_eng1'))?.accountStatus, 'ACTIVE');
});

// ============================================================================
// SECTION D — ACCOUNT DELETION ORCHESTRATION TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] DELETION: enforces recent reauthentication and explicit confirmation before deleting', async () => {
  const store = new InMemoryUsersDataStore();
  const authProvider = new InMemoryUsersAuthProvider();
  store.seedUser('uid_del1', { email: 'del1@oriv.dev' });

  const nowMs = Date.UTC(2026, 11, 14, 15, 0, 0);
  const staleAuthTime = Math.floor(nowMs / 1000) - 600; // 10 minutes old (> 5 min max)
  const freshAuthTime = Math.floor(nowMs / 1000) - 30;

  const guardDeps = createGuardDeps({
    'tok-stale': { uid: 'uid_del1', email: 'del1@oriv.dev', authTime: staleAuthTime },
    'tok-fresh': { uid: 'uid_del1', email: 'del1@oriv.dev', authTime: freshAuthTime },
  });

  const handlers = createAccountDeletionRouteHandlers({
    getStore: () => store,
    getAuthProvider: () => authProvider,
    guardDeps,
    nowMs: () => nowMs,
    reauthMaxAgeSec: 300,
  });

  // 1. Stale auth rejected with 401 REAUTHENTICATION_REQUIRED
  const staleRes = await handlers.POST(
    makeRequest('http://localhost:3000/api/account/deletion', {
      method: 'POST',
      token: 'tok-stale',
      body: { confirmation: 'DELETE_MY_ACCOUNT', reason: 'Leaving platform' },
    })
  );
  assert.equal(staleRes.status, 401);
  assert.equal((await staleRes.json()).code, 'REAUTHENTICATION_REQUIRED');

  // 2. Wrong confirmation string rejected with 400 CONFIRMATION_MISMATCH
  const wrongConfirmRes = await handlers.POST(
    makeRequest('http://localhost:3000/api/account/deletion', {
      method: 'POST',
      token: 'tok-fresh',
      body: { confirmation: 'WRONG_PHRASE', reason: 'Leaving platform' },
    })
  );
  assert.equal(wrongConfirmRes.status, 400);
  assert.equal((await wrongConfirmRes.json()).code, 'CONFIRMATION_MISMATCH');
});

test('[Simulated Store] DELETION: cleans all owned collections, revokes sessions, deletes Auth user, verifies zero orphans, preserves shared resources & audit trails, and is idempotent', async () => {
  const store = new InMemoryUsersDataStore();
  const authProvider = new InMemoryUsersAuthProvider();
  store.seedUser('uid_target', { email: 'target@oriv.dev' });
  store.seedUser('uid_peer', { email: 'peer@oriv.dev' });

  // Target-owned documents across collections
  store.collections[FIRESTORE_COLLECTIONS.PROJECTS].set('proj_1', { ownerId: 'uid_target' });
  store.collections[FIRESTORE_COLLECTIONS.PROJECTS].set('proj_peer', { ownerId: 'uid_peer' });
  store.collections[FIRESTORE_COLLECTIONS.PROJECT_VERSIONS].set('ver_1', { ownerId: 'uid_target' });
  store.collections[FIRESTORE_COLLECTIONS.BUILDS].set('bld_1', { userId: 'uid_target' });
  store.collections[FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS].set('com_1', { ownerId: 'uid_target' });
  store.collections[FIRESTORE_COLLECTIONS.COMMENTS].set('cmt_1', { authorId: 'uid_target' });
  store.collections[FIRESTORE_COLLECTIONS.SUBMISSIONS].set('sub_1', { studentId: 'uid_target' });
  store.collections[FIRESTORE_COLLECTIONS.NOTIFICATIONS].set('not_1', { userId: 'uid_target' });
  store.collections[FIRESTORE_COLLECTIONS.USAGE_RECORDS].set('uid_target', { uid: 'uid_target' });

  // Target is an enrolled student in peer's shared classroom (shared classroom MUST be preserved!)
  store.collections[FIRESTORE_COLLECTIONS.CLASSROOMS].set('cls_shared_by_peer', {
    instructorId: 'uid_peer',
    name: 'Peer Robotics 101',
  });
  store.collections[FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS].set('cls_shared_by_peer_uid_target', {
    classroomId: 'cls_shared_by_peer',
    userId: 'uid_target',
  });
  store.collections[FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS].set('cls_shared_by_peer_uid_peer', {
    classroomId: 'cls_shared_by_peer',
    userId: 'uid_peer',
  });

  // Target also owns an empty classroom with 1 assignment (safe to clean up)
  store.collections[FIRESTORE_COLLECTIONS.CLASSROOMS].set('cls_empty_owned', {
    instructorId: 'uid_target',
    name: 'Empty Sandbox',
  });
  store.collections[FIRESTORE_COLLECTIONS.ASSIGNMENTS].set('asg_1', {
    classroomId: 'cls_empty_owned',
  });

  const nowMs = Date.UTC(2026, 11, 14, 16, 0, 0);
  const guardDeps = createGuardDeps({
    'tok-target': {
      uid: 'uid_target',
      email: 'target@oriv.dev',
      authTime: Math.floor(nowMs / 1000) - 10,
    },
  });

  const handlers = createAccountDeletionRouteHandlers({
    getStore: () => store,
    getAuthProvider: () => authProvider,
    guardDeps,
    nowMs: () => nowMs,
  });

  const delRes = await handlers.POST(
    makeRequest('http://localhost:3000/api/account/deletion', {
      method: 'POST',
      token: 'tok-target',
      body: { confirmation: 'DELETE_MY_ACCOUNT', reason: 'Closing my account' },
    })
  );
  assert.equal(delRes.status, 200);
  const delJson = await delRes.json();
  assert.equal(delJson.job.status, 'COMPLETED');
  assert.equal(delJson.job.orphanCheck.verified, true);
  assert.equal(delJson.job.orphanCheck.remainingReferences.length, 0);
  assert.equal(delJson.idempotentReplay, false);

  // Verify Auth cleanup & session revocation
  assert.ok(authProvider.revokedUids.includes('uid_target'));
  assert.equal(authProvider.disabledMap.get('uid_target'), true);
  assert.ok(authProvider.deletedUids.has('uid_target'));

  // Verify owned data deleted
  assert.equal(store.users.has('uid_target'), false);
  assert.equal(store.collections[FIRESTORE_COLLECTIONS.PROJECTS].has('proj_1'), false);
  assert.equal(store.collections[FIRESTORE_COLLECTIONS.CLASSROOMS].has('cls_empty_owned'), false);
  assert.equal(store.collections[FIRESTORE_COLLECTIONS.ASSIGNMENTS].has('asg_1'), false);
  assert.equal(
    store.collections[FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS].has('cls_shared_by_peer_uid_target'),
    false
  );

  // Verify shared & peer resources preserved
  assert.equal(store.collections[FIRESTORE_COLLECTIONS.PROJECTS].has('proj_peer'), true);
  assert.equal(store.collections[FIRESTORE_COLLECTIONS.CLASSROOMS].has('cls_shared_by_peer'), true);
  assert.equal(
    store.collections[FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS].has('cls_shared_by_peer_uid_peer'),
    true
  );

  // Verify immutable audit logs & deletion job record preserved
  assert.ok(store.deletionJobs.has(delJson.job.jobId));
  assert.ok(
    store.activities.some(
      (a) => a.targetUid === 'uid_target' && a.eventType === 'ACCOUNT_DELETION_COMPLETED'
    )
  );

  // Idempotent replay returns completed job without re-running deletion
  const replayRes = await handlers.POST(
    makeRequest('http://localhost:3000/api/account/deletion', {
      method: 'POST',
      token: 'tok-target',
      body: {
        confirmation: 'DELETE_MY_ACCOUNT',
        retryJobId: delJson.job.jobId,
      },
    })
  );
  assert.equal(replayRes.status, 200);
  const replayJson = await replayRes.json();
  assert.equal(replayJson.idempotentReplay, true);
  assert.equal(replayJson.job.jobId, delJson.job.jobId);
});

test('[Simulated Store] DELETION: pauses in BLOCKED when target owns shared classroom with enrolled students', async () => {
  const store = new InMemoryUsersDataStore();
  const authProvider = new InMemoryUsersAuthProvider();
  store.seedUser('uid_inst', { email: 'inst@oriv.dev' });
  store.seedUser('uid_student', { email: 'student@oriv.dev' });

  store.collections[FIRESTORE_COLLECTIONS.CLASSROOMS].set('cls_active', {
    instructorId: 'uid_inst',
    name: 'Active Lab',
  });
  store.collections[FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS].set('cls_active_uid_student', {
    classroomId: 'cls_active',
    userId: 'uid_student',
  });

  const nowMs = Date.UTC(2026, 11, 14, 16, 30, 0);
  const guardDeps = createGuardDeps({
    'tok-inst': { uid: 'uid_inst', email: 'inst@oriv.dev', authTime: Math.floor(nowMs / 1000) - 5 },
  });
  const handlers = createAccountDeletionRouteHandlers({
    getStore: () => store,
    getAuthProvider: () => authProvider,
    guardDeps,
    nowMs: () => nowMs,
  });

  const blockedRes = await handlers.POST(
    makeRequest('http://localhost:3000/api/account/deletion', {
      method: 'POST',
      token: 'tok-inst',
      body: { confirmation: 'DELETE_MY_ACCOUNT' },
    })
  );
  assert.equal(blockedRes.status, 409);
  const body = await blockedRes.json();
  assert.equal(body.code, 'DELETION_BLOCKED_BY_SHARED_RESOURCES');
  assert.equal(body.job.status, 'BLOCKED');
  assert.equal(body.job.blockedResources.length, 1);
  assert.equal(body.job.blockedResources[0].resourceId, 'cls_active');

  // Shared classroom and instructor account remain intact
  assert.equal(store.collections[FIRESTORE_COLLECTIONS.CLASSROOMS].has('cls_active'), true);
  assert.equal(store.users.has('uid_inst'), true);
  assert.equal(authProvider.deletedUids.has('uid_inst'), false);
});

test('[Simulated Store] DELETION: records PARTIAL_FAILURE on step error, resumes cleanly on retry, and detects orphans', async () => {
  const store = new InMemoryUsersDataStore();
  const authProvider = new InMemoryUsersAuthProvider();
  store.seedUser('uid_retry', { email: 'retry@oriv.dev' });
  store.collections[FIRESTORE_COLLECTIONS.PROJECTS].set('p_r1', { ownerId: 'uid_retry' });
  store.collections[FIRESTORE_COLLECTIONS.BUILDS].set('b_r1', { userId: 'uid_retry' });

  // Inject transient failure on `builds` cleanup
  store.failDeleteCollectionOnce.add(FIRESTORE_COLLECTIONS.BUILDS);

  const nowMs = Date.UTC(2026, 11, 14, 17, 0, 0);
  const guardDeps = createGuardDeps({
    'tok-retry': {
      uid: 'uid_retry',
      email: 'retry@oriv.dev',
      authTime: Math.floor(nowMs / 1000) - 10,
    },
  });
  const handlers = createAccountDeletionRouteHandlers({
    getStore: () => store,
    getAuthProvider: () => authProvider,
    guardDeps,
    nowMs: () => nowMs,
  });

  // Attempt 1 fails mid-flight at cleanup_builds
  const res1 = await handlers.POST(
    makeRequest('http://localhost:3000/api/account/deletion', {
      method: 'POST',
      token: 'tok-retry',
      body: { confirmation: 'DELETE_MY_ACCOUNT' },
    })
  );
  assert.equal(res1.status, 202);
  const j1 = (await res1.json()).job as AccountDeletionJob;
  assert.equal(j1.status, 'PARTIAL_FAILURE');
  assert.ok(j1.completedSteps.includes('cleanup_projects'));
  assert.equal(j1.failedSteps[0]?.step, 'cleanup_builds');
  assert.equal(authProvider.deletedUids.has('uid_retry'), false);

  // Inject orphan reference so attempt 2 detects orphan at verify_no_orphans
  store.injectedOrphanRefs.push({ collection: 'projects', resourceId: 'orphan_proj_99' });
  const res2 = await handlers.POST(
    makeRequest('http://localhost:3000/api/account/deletion', {
      method: 'POST',
      token: 'tok-retry',
      body: { confirmation: 'DELETE_MY_ACCOUNT', retryJobId: j1.jobId },
    })
  );
  const j2 = (await res2.json()).job as AccountDeletionJob;
  assert.equal(j2.status, 'PARTIAL_FAILURE');
  assert.equal(j2.failedSteps[0]?.step, 'verify_no_orphans');
  assert.equal(j2.orphanCheck.verified, false);
  assert.equal(j2.orphanCheck.remainingReferences.length, 1);

  // Clear orphan ref -> attempt 3 resumes strictly from verify_no_orphans and completes
  store.injectedOrphanRefs = [];
  const res3 = await handlers.POST(
    makeRequest('http://localhost:3000/api/account/deletion', {
      method: 'POST',
      token: 'tok-retry',
      body: { confirmation: 'DELETE_MY_ACCOUNT', retryJobId: j1.jobId },
    })
  );
  assert.equal(res3.status, 200);
  const j3 = (await res3.json()).job as AccountDeletionJob;
  assert.equal(j3.status, 'COMPLETED');
  assert.equal(j3.attempts, 3);
  assert.equal(j3.orphanCheck.verified, true);
  assert.equal(j3.failedSteps.length, 0);

  // Status tracking GET endpoint returns completed job
  const statusRes = await handlers.GET(
    makeRequest(`http://localhost:3000/api/account/deletion?jobId=${j1.jobId}`, {
      token: 'tok-retry',
    })
  );
  assert.equal(statusRes.status, 200);
  assert.equal((await statusRes.json()).job.status, 'COMPLETED');
});

// ============================================================================
// SECTION E — ACTIVITY LOGGING & ACCESS CONTROL TESTS [Simulated Store]
// ============================================================================

test('[Simulated Store] ACTIVITY: enforces self/admin access control, pagination, filtering, and excludes sensitive secrets', async () => {
  const store = new InMemoryUsersDataStore();
  store.seedUser('uid_a', { systemRole: 'USER', email: 'a@oriv.dev' });
  store.seedUser('uid_b', { systemRole: 'USER', email: 'b@oriv.dev' });
  store.seedUser('uid_adm', { systemRole: 'ADMIN', email: 'adm@oriv.dev' });

  await store.appendActivity({
    eventType: 'PROFILE_CREATED',
    actorUid: 'uid_a',
    targetUid: 'uid_a',
    actorRole: 'USER',
    metadata: { source: 'test' },
  });
  await store.appendActivity({
    eventType: 'PROFILE_UPDATED',
    actorUid: 'uid_a',
    targetUid: 'uid_a',
    actorRole: 'USER',
    metadata: { changedFields: 'bio' },
  });
  await store.appendActivity({
    eventType: 'PROFILE_UPDATED',
    actorUid: 'uid_a',
    targetUid: 'uid_a',
    actorRole: 'USER',
    metadata: { changedFields: 'displayName' },
  });

  const guardDeps = createGuardDeps({
    'tok-a': { uid: 'uid_a', email: 'a@oriv.dev' },
    'tok-b': { uid: 'uid_b', email: 'b@oriv.dev' },
    'tok-adm': { uid: 'uid_adm', email: 'adm@oriv.dev' },
  });

  const activityHandlers = createAccountActivityRouteHandlers({
    getStore: () => store,
    guardDeps,
  });

  // 1. User B cannot view User A's activity
  const forbiddenRes = await activityHandlers.GET(
    makeRequest('http://localhost:3000/api/account/activity?targetUid=uid_a', { token: 'tok-b' })
  );
  assert.equal(forbiddenRes.status, 403);

  // 2. Admin can view User A's activity with eventType filter and cursor pagination
  const admPage1 = await activityHandlers.GET(
    makeRequest(
      'http://localhost:3000/api/account/activity?targetUid=uid_a&eventType=PROFILE_UPDATED&limit=1',
      { token: 'tok-adm' }
    )
  );
  assert.equal(admPage1.status, 200);
  const p1 = await admPage1.json();
  assert.equal(p1.activities.length, 1);
  assert.equal(p1.pagination.hasMore, true);

  const admPage2 = await activityHandlers.GET(
    makeRequest(
      `http://localhost:3000/api/account/activity?targetUid=uid_a&eventType=PROFILE_UPDATED&limit=1&cursor=${encodeURIComponent(p1.pagination.nextCursor)}`,
      { token: 'tok-adm' }
    )
  );
  const p2 = await admPage2.json();
  assert.equal(p2.activities.length, 1);
  assert.equal(p2.pagination.hasMore, false);

  // 3. Sensitive metadata scrubbing
  const sanitized = sanitizeActivityMetadata({
    changedFields: 'displayName,bio',
    password: 'super-secret-password',
    idToken: 'eyJhbGciOiJSUzI1NiJ9.payload.sig',
    cookie: 'ori_v_session=abc123',
    authorizationHeader: 'Bearer eyJhbGciOiJSUzI1NiJ9.secret',
    note: '-----BEGIN PRIVATE KEY----- MIIEv...',
    safeCount: 3,
  });
  assert.equal(sanitized.changedFields, 'displayName,bio');
  assert.equal(sanitized.safeCount, 3);
  assert.equal('password' in sanitized, false);
  assert.equal('idToken' in sanitized, false);
  assert.equal('cookie' in sanitized, false);
  assert.equal('authorizationHeader' in sanitized, false);
  assert.equal('note' in sanitized, false);
});

// ============================================================================
// SECTION F — REAL RUNTIME, SCHEMA & SECURITY RULES VERIFICATION
// ============================================================================

test('[Real Runtime / Schema] production API route exports reject unauthenticated requests and enforce CSRF on mutations', async () => {
  const resProfile = await prodProfileGet(makeRequest('http://localhost:3000/api/profile'));
  assert.equal(resProfile.status, 401);

  const resAdmin = await prodAdminUsersGet(makeRequest('http://localhost:3000/api/admin/users'));
  assert.equal(resAdmin.status, 401);

  const resActivity = await prodActivityGet(
    makeRequest('http://localhost:3000/api/account/activity')
  );
  assert.equal(resActivity.status, 401);

  // Cross-origin POST to deletion route fails CSRF before auth
  const crossOriginReq = new NextRequest('http://localhost:3000/api/account/deletion', {
    method: 'POST',
    headers: {
      origin: 'https://evil.example.com',
      host: 'localhost:3000',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ confirmation: 'DELETE_MY_ACCOUNT' }),
  });
  const resCsrf = await prodDeletionPost(crossOriginReq);
  assert.equal(resCsrf.status, 403);
});

test('[Real Runtime / Schema] Zod validation, firestore.rules immutability, firebase-blueprint.json, and firestore.indexes.json are consistent', () => {
  const root = process.cwd();

  // Strict Zod profile schema blocks unknown/immutable keys
  const badPatch = userProfilePatchSchema.safeParse({
    displayName: 'Valid Name',
    systemRole: 'SUPER_ADMIN',
  });
  assert.equal(badPatch.success, false);

  // Verify firestore.rules locks server-only collections and immutable user fields
  const rulesText = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  assert.match(rulesText, /match \/roleAssignments\/\{userId\}/);
  assert.match(rulesText, /match \/userActivity\/\{activityId\}/);
  assert.match(rulesText, /match \/userDeletionJobs\/\{jobId\}/);
  assert.match(rulesText, /allow create, update, delete: if false;/);
  assert.match(rulesText, /diff\(resource\.data\)\.affectedKeys\(\)\.hasOnly/);

  // Verify firebase-blueprint.json declares Phase 02 entities and collections
  const blueprint = JSON.parse(
    fs.readFileSync(path.join(root, 'firebase-blueprint.json'), 'utf8')
  ) as {
    entities: Record<string, unknown>;
    firestore: Record<string, unknown>;
  };
  assert.ok(blueprint.entities.User);
  assert.ok(blueprint.entities.RoleAssignment);
  assert.ok(blueprint.entities.UserActivity);
  assert.ok(blueprint.entities.UserDeletionJob);
  assert.ok(blueprint.firestore['/roleAssignments/{userId}']);
  assert.ok(blueprint.firestore['/userActivity/{activityId}']);
  assert.ok(blueprint.firestore['/userDeletionJobs/{jobId}']);

  // Verify firestore.indexes.json contains composite indexes for pagination & queries
  // (redundant single-field roleAssignments(role, __name__) index removed in Remediation Sprint 01 B-03)
  const indexes = JSON.parse(
    fs.readFileSync(path.join(root, 'firestore.indexes.json'), 'utf8')
  ) as { indexes: Array<{ collectionGroup: string }> };
  const groups = new Set(indexes.indexes.map((idx) => idx.collectionGroup));
  assert.ok(groups.has('users'));
  assert.ok(groups.has('userActivity'));
  assert.ok(groups.has('userDeletionJobs'));
  assert.equal(groups.has('roleAssignments'), false);
});
