import { randomUUID } from 'node:crypto';
import {
  FieldPath,
  FieldValue,
  type Firestore,
  Timestamp,
} from 'firebase-admin/firestore';
import type { Auth } from 'firebase-admin/auth';
import { getFirebaseAdminAuth, getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import type {
  AccountDeletionJob,
  AccountStatus,
  AdminUserSummary,
  DeletionBlockedResource,
  PaginatedResponse,
  ProfileUpdatePatch,
  RoleAssignmentRecord,
  SystemRole,
  UserActivityEventType,
  UserActivityRecord,
  UserProfileDocument,
  UsersAuthProvider,
  UsersDataStore,
} from './types';
import { DEFAULT_USER_PREFERENCES } from './types';
import { mergeUserPreferences } from './validation';

function toIsoString(val: unknown): string {
  if (val instanceof Timestamp) {
    return val.toDate().toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    return val;
  }
  if (
    val &&
    typeof val === 'object' &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  return new Date().toISOString();
}

function normalizeSystemRole(raw: unknown, accountRole: unknown): SystemRole {
  if (raw === 'SUPER_ADMIN' || raw === 'ADMIN' || raw === 'USER') {
    return raw;
  }
  if (accountRole === 'admin') {
    return 'ADMIN';
  }
  return 'USER';
}

function normalizeAccountStatus(raw: unknown): AccountStatus {
  if (
    raw === 'ACTIVE' ||
    raw === 'SUSPENDED' ||
    raw === 'PENDING_DELETION' ||
    raw === 'DELETED'
  ) {
    return raw;
  }
  return 'ACTIVE';
}

function mapFirestoreDocToUserProfile(
  uid: string,
  data: Record<string, unknown>
): UserProfileDocument {
  const displayName =
    typeof data.displayName === 'string' && data.displayName.trim()
      ? data.displayName.trim()
      : typeof data.name === 'string' && data.name.trim()
        ? data.name.trim()
        : 'ORI V Engineer';
  const photoURL =
    typeof data.photoURL === 'string'
      ? data.photoURL
      : typeof data.avatarUrl === 'string'
        ? data.avatarUrl
        : null;
  const accountRole =
    data.accountRole === 'student' ||
    data.accountRole === 'engineer' ||
    data.accountRole === 'teacher' ||
    data.accountRole === 'admin'
      ? data.accountRole
      : 'student';
  const systemRole = normalizeSystemRole(data.systemRole, accountRole);

  return {
    uid,
    displayName,
    name: displayName,
    email: typeof data.email === 'string' ? data.email : '',
    photoURL,
    ...(photoURL ? { avatarUrl: photoURL } : {}),
    bio: typeof data.bio === 'string' ? data.bio : '',
    role: typeof data.role === 'string' ? data.role : 'Embedded Systems Engineer',
    accountRole,
    systemRole,
    organization: typeof data.organization === 'string' ? data.organization : '',
    plan:
      data.plan === 'Pro Engineer' || data.plan === 'Lab & Classroom'
        ? data.plan
        : 'Student Free',
    emailVerified: Boolean(data.emailVerified),
    accountStatus: normalizeAccountStatus(data.accountStatus),
    preferences: mergeUserPreferences(
      DEFAULT_USER_PREFERENCES,
      typeof data.preferences === 'object' && data.preferences !== null
        ? (data.preferences as Partial<UserProfileDocument['preferences']>)
        : undefined
    ),
    profileVersion:
      typeof data.profileVersion === 'number' && Number.isInteger(data.profileVersion) && data.profileVersion >= 1
        ? data.profileVersion
        : 1,
    suspendedAt: data.suspendedAt ? toIsoString(data.suspendedAt) : null,
    suspendedReason: typeof data.suspendedReason === 'string' ? data.suspendedReason : null,
    suspendedBy: typeof data.suspendedBy === 'string' ? data.suspendedBy : null,
    createdAt: toIsoString(data.createdAt),
    updatedAt: toIsoString(data.updatedAt),
  };
}

function toAdminSummary(profile: UserProfileDocument): AdminUserSummary {
  return {
    uid: profile.uid,
    displayName: profile.displayName,
    email: profile.email,
    photoURL: profile.photoURL,
    systemRole: profile.systemRole,
    accountRole: profile.accountRole,
    accountStatus: profile.accountStatus,
    emailVerified: profile.emailVerified,
    profileVersion: profile.profileVersion,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

export class FirestoreUsersDataStore implements UsersDataStore {
  constructor(private readonly db: Firestore) {}

  async getUserProfile(uid: string): Promise<UserProfileDocument | null> {
    const snap = await this.db.collection(FIRESTORE_COLLECTIONS.USERS).doc(uid).get();
    if (!snap.exists) return null;
    return mapFirestoreDocToUserProfile(snap.id, (snap.data() ?? {}) as Record<string, unknown>);
  }

  async ensureUserProfile(input: {
    uid: string;
    email: string;
    displayName: string;
    photoURL: string | null;
    emailVerified: boolean;
  }): Promise<{ profile: UserProfileDocument; created: boolean }> {
    const docRef = this.db.collection(FIRESTORE_COLLECTIONS.USERS).doc(input.uid);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (snap.exists) {
        return {
          profile: mapFirestoreDocToUserProfile(
            snap.id,
            (snap.data() ?? {}) as Record<string, unknown>
          ),
          created: false,
        };
      }

      const nowIso = new Date().toISOString();
      const newDoc: Record<string, unknown> = {
        uid: input.uid,
        displayName: input.displayName,
        name: input.displayName,
        email: input.email,
        photoURL: input.photoURL,
        ...(input.photoURL ? { avatarUrl: input.photoURL } : {}),
        bio: '',
        role: 'Embedded Systems Engineer',
        accountRole: 'student',
        systemRole: 'USER',
        organization: '',
        plan: 'Student Free',
        emailVerified: input.emailVerified,
        accountStatus: 'ACTIVE',
        preferences: { ...DEFAULT_USER_PREFERENCES },
        profileVersion: 1,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };

      tx.set(docRef, newDoc);

      return {
        created: true,
        profile: {
          uid: input.uid,
          displayName: input.displayName,
          name: input.displayName,
          email: input.email,
          photoURL: input.photoURL,
          ...(input.photoURL ? { avatarUrl: input.photoURL } : {}),
          bio: '',
          role: 'Embedded Systems Engineer',
          accountRole: 'student',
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
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      };
    });
  }

  async updateUserProfileTransactional(input: {
    uid: string;
    patch: ProfileUpdatePatch;
    expectedProfileVersion?: number;
    authEmail: string;
    authEmailVerified: boolean;
  }): Promise<
    | { ok: true; profile: UserProfileDocument; changedFields: string[] }
    | { ok: false; code: 'NOT_FOUND' | 'VERSION_CONFLICT' | 'ACCOUNT_LOCKED'; currentVersion?: number; message: string }
  > {
    const docRef = this.db.collection(FIRESTORE_COLLECTIONS.USERS).doc(input.uid);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          message: 'User profile not found.',
        };
      }

      const existing = mapFirestoreDocToUserProfile(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (existing.accountStatus !== 'ACTIVE') {
        return {
          ok: false,
          code: 'ACCOUNT_LOCKED',
          message: `Account is currently ${existing.accountStatus} and cannot be updated.`,
        };
      }

      if (
        typeof input.expectedProfileVersion === 'number' &&
        input.expectedProfileVersion !== existing.profileVersion
      ) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          currentVersion: existing.profileVersion,
          message: `Profile version conflict: expected v${input.expectedProfileVersion}, but server is at v${existing.profileVersion}.`,
        };
      }

      const changedFields: string[] = [];
      const updates: Record<string, unknown> = {
        email: input.authEmail,
        emailVerified: input.authEmailVerified,
      };

      const nextProfile: UserProfileDocument = {
        ...existing,
        email: input.authEmail,
        emailVerified: input.authEmailVerified,
      };

      if (input.patch.displayName !== undefined && input.patch.displayName !== existing.displayName) {
        updates.displayName = input.patch.displayName;
        updates.name = input.patch.displayName;
        nextProfile.displayName = input.patch.displayName;
        nextProfile.name = input.patch.displayName;
        changedFields.push('displayName');
      }

      if (input.patch.bio !== undefined && input.patch.bio !== existing.bio) {
        updates.bio = input.patch.bio;
        nextProfile.bio = input.patch.bio;
        changedFields.push('bio');
      }

      if (input.patch.role !== undefined && input.patch.role !== existing.role) {
        updates.role = input.patch.role;
        nextProfile.role = input.patch.role;
        changedFields.push('role');
      }

      if (input.patch.organization !== undefined && input.patch.organization !== existing.organization) {
        updates.organization = input.patch.organization;
        nextProfile.organization = input.patch.organization;
        changedFields.push('organization');
      }

      if (input.patch.photoURL !== undefined && input.patch.photoURL !== existing.photoURL) {
        updates.photoURL = input.patch.photoURL;
        updates.avatarUrl = input.patch.photoURL ?? FieldValue.delete();
        nextProfile.photoURL = input.patch.photoURL;
        if (input.patch.photoURL) {
          nextProfile.avatarUrl = input.patch.photoURL;
        } else {
          delete nextProfile.avatarUrl;
        }
        changedFields.push('photoURL');
      }

      if (input.patch.preferences !== undefined) {
        const merged = mergeUserPreferences(existing.preferences, input.patch.preferences);
        updates.preferences = merged;
        nextProfile.preferences = merged;
        changedFields.push('preferences');
      }

      const nextVersion = existing.profileVersion + 1;
      const nowIso = new Date().toISOString();
      updates.profileVersion = nextVersion;
      updates.updatedAt = FieldValue.serverTimestamp();

      tx.update(docRef, updates);

      nextProfile.profileVersion = nextVersion;
      nextProfile.updatedAt = nowIso;

      return {
        ok: true,
        profile: nextProfile,
        changedFields,
      };
    });
  }

  async getRoleAssignment(uid: string): Promise<RoleAssignmentRecord | null> {
    const snap = await this.db.collection(FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS).doc(uid).get();
    if (!snap.exists) return null;
    const data = (snap.data() ?? {}) as Record<string, unknown>;
    const role = normalizeSystemRole(data.role, null);
    return {
      uid,
      role,
      assignedBy: typeof data.assignedBy === 'string' ? data.assignedBy : 'system',
      previousRole:
        data.previousRole === 'SUPER_ADMIN' ||
        data.previousRole === 'ADMIN' ||
        data.previousRole === 'USER'
          ? data.previousRole
          : null,
      reason: typeof data.reason === 'string' ? data.reason : '',
      bootstrap: Boolean(data.bootstrap),
      assignedAt: toIsoString(data.assignedAt),
      updatedAt: toIsoString(data.updatedAt),
    };
  }

  async countSuperAdmins(excludeUid?: string): Promise<number> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS)
      .where('role', '==', 'SUPER_ADMIN')
      .get();

    let count = 0;
    for (const docSnap of snap.docs) {
      if (excludeUid && docSnap.id === excludeUid) continue;
      const userSnap = await this.db.collection(FIRESTORE_COLLECTIONS.USERS).doc(docSnap.id).get();
      const status = userSnap.exists ? normalizeAccountStatus(userSnap.data()?.accountStatus) : 'ACTIVE';
      if (status === 'ACTIVE') {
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
  }): Promise<
    | { ok: true; assignment: RoleAssignmentRecord; previousRole: SystemRole }
    | { ok: false; code: 'TARGET_NOT_FOUND' | 'LAST_SUPER_ADMIN' | 'ALREADY_HAS_ROLE'; message: string }
  > {
    const userRef = this.db.collection(FIRESTORE_COLLECTIONS.USERS).doc(input.targetUid);
    const roleRef = this.db.collection(FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS).doc(input.targetUid);
    const superAdminsQuery = this.db
      .collection(FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS)
      .where('role', '==', 'SUPER_ADMIN');

    return this.db.runTransaction(async (tx) => {
      const [userSnap, roleSnap, superAdminSnaps] = await Promise.all([
        tx.get(userRef),
        tx.get(roleRef),
        tx.get(superAdminsQuery),
      ]);

      if (!userSnap.exists) {
        return {
          ok: false,
          code: 'TARGET_NOT_FOUND',
          message: 'Target user profile does not exist.',
        };
      }

      const userData = (userSnap.data() ?? {}) as Record<string, unknown>;
      const previousRole: SystemRole = roleSnap.exists
        ? normalizeSystemRole(roleSnap.data()?.role, userData.accountRole)
        : normalizeSystemRole(userData.systemRole, userData.accountRole);

      if (previousRole === input.newRole) {
        return {
          ok: false,
          code: 'ALREADY_HAS_ROLE',
          message: `User already holds role ${input.newRole}.`,
        };
      }

      // Atomic last-SUPER_ADMIN check inside the same transaction
      if (previousRole === 'SUPER_ADMIN' && input.newRole !== 'SUPER_ADMIN') {
        const otherSuperAdmins = superAdminSnaps.docs.filter((d) => d.id !== input.targetUid);
        if (otherSuperAdmins.length === 0) {
          return {
            ok: false,
            code: 'LAST_SUPER_ADMIN',
            message: 'Conflict: cannot demote the last remaining SUPER_ADMIN account.',
          };
        }
      }

      const nowIso = new Date().toISOString();
      const nextAccountRole =
        input.newRole === 'SUPER_ADMIN' || input.newRole === 'ADMIN'
          ? 'admin'
          : userData.accountRole === 'teacher' || userData.accountRole === 'engineer'
            ? userData.accountRole
            : 'student';

      tx.set(roleRef, {
        uid: input.targetUid,
        role: input.newRole,
        assignedBy: input.actorUid,
        previousRole,
        reason: input.reason,
        bootstrap: Boolean(input.bootstrap),
        assignedAt: roleSnap.exists ? roleSnap.data()?.assignedAt ?? FieldValue.serverTimestamp() : FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.update(userRef, {
        systemRole: input.newRole,
        accountRole: nextAccountRole,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true,
        previousRole,
        assignment: {
          uid: input.targetUid,
          role: input.newRole,
          assignedBy: input.actorUid,
          previousRole,
          reason: input.reason,
          bootstrap: Boolean(input.bootstrap),
          assignedAt: roleSnap.exists ? toIsoString(roleSnap.data()?.assignedAt) : nowIso,
          updatedAt: nowIso,
        },
      };
    });
  }

  async updateAccountStatusTransactional(input: {
    targetUid: string;
    newStatus: AccountStatus;
    actorUid: string;
    reason: string;
  }): Promise<
    | { ok: true; profile: UserProfileDocument; previousStatus: AccountStatus }
    | { ok: false; code: 'TARGET_NOT_FOUND' | 'LAST_SUPER_ADMIN' | 'INVALID_TRANSITION'; message: string }
  > {
    const userRef = this.db.collection(FIRESTORE_COLLECTIONS.USERS).doc(input.targetUid);
    const roleRef = this.db.collection(FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS).doc(input.targetUid);
    const superAdminsQuery = this.db
      .collection(FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS)
      .where('role', '==', 'SUPER_ADMIN');

    return this.db.runTransaction(async (tx) => {
      const [userSnap, roleSnap, superAdminSnaps] = await Promise.all([
        tx.get(userRef),
        tx.get(roleRef),
        tx.get(superAdminsQuery),
      ]);

      if (!userSnap.exists) {
        return {
          ok: false,
          code: 'TARGET_NOT_FOUND',
          message: 'Target user account does not exist.',
        };
      }

      const existing = mapFirestoreDocToUserProfile(
        userSnap.id,
        (userSnap.data() ?? {}) as Record<string, unknown>
      );
      const effectiveRole = roleSnap.exists
        ? normalizeSystemRole(roleSnap.data()?.role, existing.accountRole)
        : existing.systemRole;

      if (existing.accountStatus === 'DELETED') {
        return {
          ok: false,
          code: 'INVALID_TRANSITION',
          message: 'Deleted accounts cannot transition status.',
        };
      }

      if (existing.accountStatus === input.newStatus) {
        return {
          ok: false,
          code: 'INVALID_TRANSITION',
          message: `Account is already in ${input.newStatus} status.`,
        };
      }

      if (
        effectiveRole === 'SUPER_ADMIN' &&
        (input.newStatus === 'SUSPENDED' || input.newStatus === 'PENDING_DELETION')
      ) {
        const otherSuperAdmins = superAdminSnaps.docs.filter((d) => d.id !== input.targetUid);
        if (otherSuperAdmins.length === 0) {
          return {
            ok: false,
            code: 'LAST_SUPER_ADMIN',
            message: 'Conflict: cannot suspend or deactivate the last remaining SUPER_ADMIN account.',
          };
        }
      }

      const nowIso = new Date().toISOString();
      const updates: Record<string, unknown> = {
        accountStatus: input.newStatus,
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (input.newStatus === 'SUSPENDED') {
        updates.suspendedAt = FieldValue.serverTimestamp();
        updates.suspendedReason = input.reason;
        updates.suspendedBy = input.actorUid;
      } else if (input.newStatus === 'ACTIVE') {
        updates.suspendedAt = null;
        updates.suspendedReason = null;
        updates.suspendedBy = null;
      }

      tx.update(userRef, updates);

      return {
        ok: true,
        previousStatus: existing.accountStatus,
        profile: {
          ...existing,
          systemRole: effectiveRole,
          accountStatus: input.newStatus,
          suspendedAt: input.newStatus === 'SUSPENDED' ? nowIso : null,
          suspendedReason: input.newStatus === 'SUSPENDED' ? input.reason : null,
          suspendedBy: input.newStatus === 'SUSPENDED' ? input.actorUid : null,
          updatedAt: nowIso,
        },
      };
    });
  }

  async listUsers(input: {
    limit: number;
    cursor?: string;
    status?: AccountStatus;
    role?: SystemRole;
    search?: string;
  }): Promise<PaginatedResponse<AdminUserSummary>> {
    const pageSize = Math.max(1, Math.min(50, input.limit));
    let query: FirebaseFirestore.Query = this.db.collection(FIRESTORE_COLLECTIONS.USERS);

    if (input.status) {
      query = query.where('accountStatus', '==', input.status);
    }

    query = query.orderBy(FieldPath.documentId());

    if (input.cursor) {
      query = query.startAfter(input.cursor);
    }

    // Fetch a bounded scan window when post-filtering by search/role to avoid full-collection scans
    const fetchLimit = input.search || input.role ? Math.min(200, pageSize * 4 + 1) : pageSize + 1;
    const snapshot = await query.limit(fetchLimit).get();

    const searchLower = input.search?.trim().toLowerCase() ?? '';
    const matched: AdminUserSummary[] = [];
    let lastScannedDocId: string | null = null;
    let reachedExtraItem = false;

    for (const docSnap of snapshot.docs) {
      const profile = mapFirestoreDocToUserProfile(
        docSnap.id,
        (docSnap.data() ?? {}) as Record<string, unknown>
      );

      if (input.role && profile.systemRole !== input.role) {
        lastScannedDocId = docSnap.id;
        continue;
      }

      if (searchLower) {
        const hay = `${profile.uid} ${profile.displayName} ${profile.email}`.toLowerCase();
        if (!hay.includes(searchLower)) {
          lastScannedDocId = docSnap.id;
          continue;
        }
      }

      if (matched.length < pageSize) {
        matched.push(toAdminSummary(profile));
        lastScannedDocId = docSnap.id;
      } else {
        reachedExtraItem = true;
        break;
      }
    }

    const hasMore = reachedExtraItem || (snapshot.docs.length === fetchLimit && Boolean(lastScannedDocId));
    return {
      items: matched,
      nextCursor: hasMore ? (matched[matched.length - 1]?.uid ?? lastScannedDocId) : null,
      hasMore,
      count: matched.length,
    };
  }

  async appendActivity(input: {
    eventType: UserActivityEventType;
    actorUid: string;
    targetUid: string;
    actorRole: SystemRole;
    metadata: Record<string, string | number | boolean | null>;
  }): Promise<UserActivityRecord> {
    const activityId = `act_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const nowIso = new Date().toISOString();

    await this.db
      .collection(FIRESTORE_COLLECTIONS.USER_ACTIVITY)
      .doc(activityId)
      .set({
        activityId,
        eventType: input.eventType,
        actorUid: input.actorUid,
        targetUid: input.targetUid,
        actorRole: input.actorRole,
        metadata: input.metadata,
        createdAt: FieldValue.serverTimestamp(),
      });

    return {
      activityId,
      eventType: input.eventType,
      actorUid: input.actorUid,
      targetUid: input.targetUid,
      actorRole: input.actorRole,
      createdAt: nowIso,
      metadata: input.metadata,
    };
  }

  async listActivity(input: {
    targetUid: string;
    limit: number;
    cursor?: string;
    eventType?: UserActivityEventType;
  }): Promise<PaginatedResponse<UserActivityRecord>> {
    const pageSize = Math.max(1, Math.min(50, input.limit));
    let query: FirebaseFirestore.Query = this.db
      .collection(FIRESTORE_COLLECTIONS.USER_ACTIVITY)
      .where('targetUid', '==', input.targetUid);

    if (input.eventType) {
      query = query.where('eventType', '==', input.eventType);
    }

    query = query.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc');

    if (input.cursor) {
      const cursorSnap = await this.db
        .collection(FIRESTORE_COLLECTIONS.USER_ACTIVITY)
        .doc(input.cursor)
        .get();
      if (cursorSnap.exists) {
        query = query.startAfter(cursorSnap);
      }
    }

    const snap = await query.limit(pageSize + 1).get();
    const hasMore = snap.docs.length > pageSize;
    const docs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;

    const items: UserActivityRecord[] = docs.map((docSnap) => {
      const d = (docSnap.data() ?? {}) as Record<string, unknown>;
      return {
        activityId: docSnap.id,
        eventType: d.eventType as UserActivityEventType,
        actorUid: String(d.actorUid ?? ''),
        targetUid: String(d.targetUid ?? input.targetUid),
        actorRole: normalizeSystemRole(d.actorRole, null),
        createdAt: toIsoString(d.createdAt),
        metadata:
          typeof d.metadata === 'object' && d.metadata !== null
            ? (d.metadata as Record<string, string | number | boolean | null>)
            : {},
      };
    });

    return {
      items,
      nextCursor: hasMore ? (items[items.length - 1]?.activityId ?? null) : null,
      hasMore,
      count: items.length,
    };
  }

  async getDeletionJob(jobId: string): Promise<AccountDeletionJob | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.USER_DELETION_JOBS)
      .doc(jobId)
      .get();
    if (!snap.exists) return null;
    return snap.data() as AccountDeletionJob;
  }

  async getLatestDeletionJobForUser(targetUid: string): Promise<AccountDeletionJob | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.USER_DELETION_JOBS)
      .where('targetUid', '==', targetUid)
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get();

    if (snap.empty) return null;
    return snap.docs[0].data() as AccountDeletionJob;
  }

  async saveDeletionJob(job: AccountDeletionJob): Promise<void> {
    await this.db
      .collection(FIRESTORE_COLLECTIONS.USER_DELETION_JOBS)
      .doc(job.jobId)
      .set(job, { merge: false });
  }

  async inspectSharedClassroomsOwnedByUser(uid: string): Promise<{
    blocked: DeletionBlockedResource[];
    emptyOwnedClassroomIds: string[];
  }> {
    const ownedSnap = await this.db
      .collection(FIRESTORE_COLLECTIONS.CLASSROOMS)
      .where('instructorId', '==', uid)
      .limit(50)
      .get();

    const blocked: DeletionBlockedResource[] = [];
    const emptyOwnedClassroomIds: string[] = [];

    for (const cDoc of ownedSnap.docs) {
      const membersSnap = await this.db
        .collection(FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS)
        .where('classroomId', '==', cDoc.id)
        .limit(50)
        .get();
      const otherMembers = membersSnap.docs.filter((m) => m.data()?.userId !== uid);
      if (otherMembers.length > 0) {
        blocked.push({
          collection: FIRESTORE_COLLECTIONS.CLASSROOMS,
          resourceId: cDoc.id,
          reason:
            'Shared classroom has other enrolled members; transfer instructor ownership before deleting account.',
          otherMemberCount: otherMembers.length,
        });
      } else {
        emptyOwnedClassroomIds.push(cDoc.id);
      }
    }

    return { blocked, emptyOwnedClassroomIds };
  }

  async listOwnedProjectIds(uid: string): Promise<string[]> {
    const projectIds = new Set<string>();
    const [byOwnerId, byOwnerUid] = await Promise.all([
      this.db
        .collection(FIRESTORE_COLLECTIONS.PROJECTS)
        .where('ownerId', '==', uid)
        .limit(500)
        .get(),
      this.db
        .collection(FIRESTORE_COLLECTIONS.PROJECTS)
        .where('ownerUid', '==', uid)
        .limit(500)
        .get(),
    ]);
    for (const docSnap of byOwnerId.docs) projectIds.add(docSnap.id);
    for (const docSnap of byOwnerUid.docs) projectIds.add(docSnap.id);
    return Array.from(projectIds);
  }

  async inspectWorkspaceAndProjectDependencies(uid: string): Promise<{
    blocked: DeletionBlockedResource[];
  }> {
    const blocked: DeletionBlockedResource[] = [];

    // 1. Check owned workspaces for projects owned by another user
    const workspacesSnap = await this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .where('ownerUid', '==', uid)
      .limit(100)
      .get();

    for (const wsDoc of workspacesSnap.docs) {
      const wsProjectsSnap = await this.db
        .collection(FIRESTORE_COLLECTIONS.PROJECTS)
        .where('workspaceId', '==', wsDoc.id)
        .limit(50)
        .get();

      const foreignProjects = wsProjectsSnap.docs.filter((pDoc) => {
        const data = pDoc.data() ?? {};
        const pOwner =
          typeof data.ownerUid === 'string' && data.ownerUid
            ? data.ownerUid
            : String(data.ownerId ?? '');
        return pOwner !== '' && pOwner !== uid;
      });

      if (foreignProjects.length > 0) {
        blocked.push({
          collection: FIRESTORE_COLLECTIONS.WORKSPACES,
          resourceId: wsDoc.id,
          reason:
            'Owned workspace contains project(s) belonging to another user; detach or transfer before deleting account.',
          otherMemberCount: foreignProjects.length,
        });
      }
    }

    // 2. Check owned projects for foreign-user classroom submissions or community publications
    const ownedProjectIds = await this.listOwnedProjectIds(uid);
    for (const projectId of ownedProjectIds) {
      const [submissionsSnap, communitySnap] = await Promise.all([
        this.db
          .collection(FIRESTORE_COLLECTIONS.SUBMISSIONS)
          .where('projectId', '==', projectId)
          .limit(20)
          .get(),
        this.db
          .collection(FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS)
          .doc(projectId)
          .get(),
      ]);

      const foreignSubmissions = submissionsSnap.docs.filter(
        (sDoc) => String(sDoc.data()?.studentId ?? '') !== uid
      );
      if (foreignSubmissions.length > 0) {
        blocked.push({
          collection: FIRESTORE_COLLECTIONS.PROJECTS,
          resourceId: projectId,
          reason:
            'Owned project is referenced by another student submission; resolve classroom dependency before deleting account.',
          otherMemberCount: foreignSubmissions.length,
        });
      }

      if (
        communitySnap.exists &&
        String(communitySnap.data()?.ownerId ?? '') !== '' &&
        String(communitySnap.data()?.ownerId ?? '') !== uid
      ) {
        blocked.push({
          collection: FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS,
          resourceId: projectId,
          reason:
            'Owned project has a community listing owned by another account; resolve ownership before deleting account.',
          otherMemberCount: 1,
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
    let deletedTotal = 0;
    while (true) {
      const snap = await this.db
        .collection(collectionName)
        .where(ownerField, '==', uid)
        .limit(200)
        .get();
      if (snap.empty) break;

      const batch = this.db.batch();
      for (const docSnap of snap.docs) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
      deletedTotal += snap.docs.length;
      if (snap.docs.length < 200) break;
    }
    return deletedTotal;
  }

  async deleteAssignmentsForClassroom(classroomId: string): Promise<number> {
    return this.deleteOwnedDocumentsByField(
      FIRESTORE_COLLECTIONS.ASSIGNMENTS,
      'classroomId',
      classroomId
    );
  }

  async deleteDocumentById(collectionName: string, docId: string): Promise<boolean> {
    const ref = this.db.collection(collectionName).doc(docId);
    const snap = await ref.get();
    if (!snap.exists) return false;
    await ref.delete();
    return true;
  }

  async findRemainingUserOwnedReferences(
    uid: string
  ): Promise<Array<{ collection: string; resourceId: string }>> {
    const remaining: Array<{ collection: string; resourceId: string }> = [];
    const seen = new Set<string>();
    const pushUnique = (collection: string, resourceId: string) => {
      const key = `${collection}:${resourceId}`;
      if (!seen.has(key)) {
        seen.add(key);
        remaining.push({ collection, resourceId });
      }
    };

    const checks: Array<{ collection: string; field: string }> = [
      { collection: FIRESTORE_COLLECTIONS.WORKSPACES, field: 'ownerUid' },
      { collection: FIRESTORE_COLLECTIONS.PROJECTS, field: 'ownerId' },
      { collection: FIRESTORE_COLLECTIONS.PROJECTS, field: 'ownerUid' },
      { collection: FIRESTORE_COLLECTIONS.PROJECT_VERSIONS, field: 'ownerId' },
      { collection: FIRESTORE_COLLECTIONS.PROJECT_REVISIONS, field: 'ownerUid' },
      { collection: FIRESTORE_COLLECTIONS.PROJECT_DIRECTORIES, field: 'ownerUid' },
      { collection: FIRESTORE_COLLECTIONS.PROJECT_FILES, field: 'ownerUid' },
      { collection: FIRESTORE_COLLECTIONS.EDITOR_SESSIONS, field: 'ownerUid' },
      { collection: FIRESTORE_COLLECTIONS.BUILDS, field: 'userId' },
      { collection: FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS, field: 'ownerId' },
      { collection: FIRESTORE_COLLECTIONS.COMMENTS, field: 'authorId' },
      { collection: FIRESTORE_COLLECTIONS.SUBMISSIONS, field: 'studentId' },
      { collection: FIRESTORE_COLLECTIONS.CLASSROOM_MEMBERS, field: 'userId' },
      { collection: FIRESTORE_COLLECTIONS.CLASSROOMS, field: 'instructorId' },
      { collection: FIRESTORE_COLLECTIONS.NOTIFICATIONS, field: 'userId' },
    ];

    for (const check of checks) {
      const snap = await this.db
        .collection(check.collection)
        .where(check.field, '==', uid)
        .limit(10)
        .get();
      for (const docSnap of snap.docs) {
        pushUnique(check.collection, docSnap.id);
      }
    }

    for (const directCol of [
      FIRESTORE_COLLECTIONS.USERS,
      FIRESTORE_COLLECTIONS.ROLE_ASSIGNMENTS,
      FIRESTORE_COLLECTIONS.USAGE_RECORDS,
    ]) {
      const snap = await this.db.collection(directCol).doc(uid).get();
      if (snap.exists) {
        pushUnique(directCol, uid);
      }
    }

    return remaining;
  }
}

export class FirebaseAdminUsersAuthProvider implements UsersAuthProvider {
  constructor(private readonly auth: Auth) {}

  async revokeRefreshTokens(uid: string): Promise<void> {
    try {
      await this.auth.revokeRefreshTokens(uid);
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code === 'auth/user-not-found') return;
      throw err;
    }
  }

  async setUserDisabled(uid: string, disabled: boolean): Promise<void> {
    try {
      await this.auth.updateUser(uid, { disabled });
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code === 'auth/user-not-found') return;
      throw err;
    }
  }

  async deleteUser(uid: string): Promise<void> {
    try {
      await this.auth.deleteUser(uid);
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (code === 'auth/user-not-found') return;
      throw err;
    }
  }
}

export function createProductionUsersAdapters(): {
  store: UsersDataStore | null;
  authProvider: UsersAuthProvider | null;
} {
  const db = getFirebaseAdminDb();
  const auth = getFirebaseAdminAuth();
  return {
    store: db ? new FirestoreUsersDataStore(db) : null,
    authProvider: auth ? new FirebaseAdminUsersAuthProvider(auth) : null,
  };
}
