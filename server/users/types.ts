import type { AccountRole } from '@/server/auth/auth-guard';

export type SystemRole = 'SUPER_ADMIN' | 'ADMIN' | 'USER';

export type AccountStatus = 'ACTIVE' | 'SUSPENDED' | 'PENDING_DELETION' | 'DELETED';

export interface UserPreferences {
  theme: 'dark' | 'light' | 'system';
  locale: string;
  editorFontSize: number;
  compactConsole: boolean;
  emailDigest: boolean;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  theme: 'dark',
  locale: 'en-US',
  editorFontSize: 14,
  compactConsole: false,
  emailDigest: false,
};

export interface UserProfileDocument {
  uid: string;
  displayName: string;
  name: string;
  email: string;
  photoURL: string | null;
  avatarUrl?: string;
  bio: string;
  role: string;
  accountRole: AccountRole;
  systemRole: SystemRole;
  organization: string;
  plan: 'Student Free' | 'Pro Engineer' | 'Lab & Classroom';
  emailVerified: boolean;
  accountStatus: AccountStatus;
  preferences: UserPreferences;
  profileVersion: number;
  suspendedAt?: string | null;
  suspendedReason?: string | null;
  suspendedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoleAssignmentRecord {
  uid: string;
  role: SystemRole;
  assignedBy: string;
  previousRole: SystemRole | null;
  reason: string;
  bootstrap: boolean;
  assignedAt: string;
  updatedAt: string;
}

export type UserActivityEventType =
  | 'PROFILE_CREATED'
  | 'PROFILE_UPDATED'
  | 'ROLE_CHANGED'
  | 'SUPER_ADMIN_BOOTSTRAPPED'
  | 'ACCOUNT_SUSPENDED'
  | 'ACCOUNT_REACTIVATED'
  | 'ACCOUNT_DELETION_REQUESTED'
  | 'ACCOUNT_DELETION_BLOCKED'
  | 'ACCOUNT_DELETION_FAILED'
  | 'ACCOUNT_DELETION_COMPLETED'
  | 'SECURITY_SETTING_CHANGED';

export interface UserActivityRecord {
  activityId: string;
  eventType: UserActivityEventType;
  actorUid: string;
  targetUid: string;
  actorRole: SystemRole;
  createdAt: string;
  metadata: Record<string, string | number | boolean | null>;
}

export type DeletionJobStatus =
  | 'QUEUED'
  | 'IN_PROGRESS'
  | 'PARTIAL_FAILURE'
  | 'BLOCKED'
  | 'COMPLETED';

export type DeletionStepName =
  | 'preflight_checks'
  | 'mark_pending_deletion'
  | 'revoke_sessions'
  | 'cleanup_project_filesystems'
  | 'cleanup_project_revisions'
  | 'cleanup_projects'
  | 'cleanup_project_versions'
  | 'cleanup_workspaces'
  | 'cleanup_builds'
  | 'cleanup_community_projects'
  | 'cleanup_comments'
  | 'cleanup_submissions'
  | 'cleanup_classroom_memberships'
  | 'cleanup_owned_empty_classrooms'
  | 'cleanup_notifications'
  | 'cleanup_usage_records'
  | 'cleanup_role_assignment'
  | 'cleanup_user_profile'
  | 'delete_firebase_auth_user'
  | 'verify_no_orphans';

export interface AccountDeletionStorageSummary {
  deletedStorageKeys: string[];
  preservedStorageKeys: string[];
  orphanedStorageKeys: string[];
  vfsDeletionJobIds: Record<string, string>;
}

export interface DeletionBlockedResource {
  collection: string;
  resourceId: string;
  reason: string;
  otherMemberCount?: number;
}

export interface DeletionStepError {
  step: DeletionStepName;
  message: string;
  failedAt: string;
}

export interface AccountDeletionJob {
  jobId: string;
  targetUid: string;
  requestedByUid: string;
  requestedByRole: SystemRole;
  initiatedBy: 'SELF' | 'ADMIN';
  status: DeletionJobStatus;
  reason: string;
  attempts: number;
  completedSteps: DeletionStepName[];
  failedSteps: DeletionStepError[];
  blockedResources: DeletionBlockedResource[];
  preservedSharedResources: Array<{ collection: string; resourceId: string; reason: string }>;
  deletedCounts: Record<string, number>;
  ownedProjectIds?: string[];
  storageCleanup?: AccountDeletionStorageSummary;
  orphanCheck: {
    verified: boolean;
    remainingReferences: Array<{ collection: string; resourceId: string }>;
  };
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface AdminUserSummary {
  uid: string;
  displayName: string;
  email: string;
  photoURL: string | null;
  systemRole: SystemRole;
  accountRole: AccountRole;
  accountStatus: AccountStatus;
  emailVerified: boolean;
  profileVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface UserActivitySummary {
  totalRecordedInWindow: number;
  lastActivityAt: string | null;
  lastEventType: UserActivityEventType | null;
  recentEvents: UserActivityRecord[];
}

export interface PaginatedResponse<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  count: number;
}

export interface UsersAuthProvider {
  revokeRefreshTokens(uid: string): Promise<void>;
  setUserDisabled(uid: string, disabled: boolean): Promise<void>;
  deleteUser(uid: string): Promise<void>;
}

export interface ProfileUpdatePatch {
  displayName?: string;
  bio?: string;
  photoURL?: string | null;
  role?: string;
  organization?: string;
  preferences?: Partial<UserPreferences>;
}

export interface UsersDataStore {
  getUserProfile(uid: string): Promise<UserProfileDocument | null>;
  ensureUserProfile(input: {
    uid: string;
    email: string;
    displayName: string;
    photoURL: string | null;
    emailVerified: boolean;
  }): Promise<{ profile: UserProfileDocument; created: boolean }>;
  updateUserProfileTransactional(input: {
    uid: string;
    patch: ProfileUpdatePatch;
    expectedProfileVersion?: number;
    authEmail: string;
    authEmailVerified: boolean;
  }): Promise<
    | { ok: true; profile: UserProfileDocument; changedFields: string[] }
    | { ok: false; code: 'NOT_FOUND' | 'VERSION_CONFLICT' | 'ACCOUNT_LOCKED'; currentVersion?: number; message: string }
  >;

  getRoleAssignment(uid: string): Promise<RoleAssignmentRecord | null>;
  countSuperAdmins(excludeUid?: string): Promise<number>;
  assignRoleTransactional(input: {
    targetUid: string;
    newRole: SystemRole;
    actorUid: string;
    reason: string;
    bootstrap?: boolean;
  }): Promise<
    | { ok: true; assignment: RoleAssignmentRecord; previousRole: SystemRole }
    | { ok: false; code: 'TARGET_NOT_FOUND' | 'LAST_SUPER_ADMIN' | 'ALREADY_HAS_ROLE'; message: string }
  >;

  updateAccountStatusTransactional(input: {
    targetUid: string;
    newStatus: AccountStatus;
    actorUid: string;
    reason: string;
  }): Promise<
    | { ok: true; profile: UserProfileDocument; previousStatus: AccountStatus }
    | { ok: false; code: 'TARGET_NOT_FOUND' | 'LAST_SUPER_ADMIN' | 'INVALID_TRANSITION'; message: string }
  >;

  listUsers(input: {
    limit: number;
    cursor?: string;
    status?: AccountStatus;
    role?: SystemRole;
    search?: string;
  }): Promise<PaginatedResponse<AdminUserSummary>>;

  appendActivity(input: {
    eventType: UserActivityEventType;
    actorUid: string;
    targetUid: string;
    actorRole: SystemRole;
    metadata: Record<string, string | number | boolean | null>;
  }): Promise<UserActivityRecord>;
  listActivity(input: {
    targetUid: string;
    limit: number;
    cursor?: string;
    eventType?: UserActivityEventType;
  }): Promise<PaginatedResponse<UserActivityRecord>>;

  getDeletionJob(jobId: string): Promise<AccountDeletionJob | null>;
  getLatestDeletionJobForUser(targetUid: string): Promise<AccountDeletionJob | null>;
  saveDeletionJob(job: AccountDeletionJob): Promise<void>;

  inspectSharedClassroomsOwnedByUser(uid: string): Promise<{
    blocked: DeletionBlockedResource[];
    emptyOwnedClassroomIds: string[];
  }>;
  listOwnedProjectIds?(uid: string): Promise<string[]>;
  inspectWorkspaceAndProjectDependencies?(uid: string): Promise<{
    blocked: DeletionBlockedResource[];
  }>;
  deleteOwnedDocumentsByField(
    collectionName: string,
    ownerField: string,
    uid: string
  ): Promise<number>;
  deleteAssignmentsForClassroom(classroomId: string): Promise<number>;
  deleteDocumentById(collectionName: string, docId: string): Promise<boolean>;
  findRemainingUserOwnedReferences(
    uid: string
  ): Promise<Array<{ collection: string; resourceId: string }>>;
}
