export const FIRESTORE_COLLECTIONS = {
  USERS: 'users',
  PROJECTS: 'projects',
  PROJECT_VERSIONS: 'projectVersions',
  CLASSROOMS: 'classrooms',
  CLASSROOM_MEMBERS: 'classroomMembers',
  ASSIGNMENTS: 'assignments',
  SUBMISSIONS: 'submissions',
  COMMUNITY_PROJECTS: 'communityProjects',
  COMMENTS: 'comments',
  NOTIFICATIONS: 'notifications',
  USAGE_RECORDS: 'usageRecords',
  BUILDS: 'builds',
  ROLE_ASSIGNMENTS: 'roleAssignments',
  USER_ACTIVITY: 'userActivity',
  USER_DELETION_JOBS: 'userDeletionJobs',
  WORKSPACES: 'workspaces',
  WORKSPACE_DELETION_JOBS: 'workspaceDeletionJobs',
  PROJECT_REVISIONS: 'projectRevisions',
  PROJECT_ACTIVITY: 'projectActivity',
  PROJECT_DELETION_JOBS: 'projectDeletionJobs',
  PROJECT_FILES: 'projectFiles',
  PROJECT_DIRECTORIES: 'projectDirectories',
  FILESYSTEM_OPERATIONS: 'filesystemOperations',
  FILESYSTEM_DELETION_JOBS: 'filesystemDeletionJobs',
  PROJECT_SNAPSHOTS: 'projectSnapshots',
  PROJECT_PERSISTENCE_JOBS: 'projectPersistenceJobs',
  PROJECT_SYNC_STATES: 'projectSyncStates',
  PROJECT_CONFLICTS: 'projectConflicts',
  SNAPSHOT_SCHEDULES: 'snapshotSchedules',
  SNAPSHOT_RETENTION_POLICIES: 'snapshotRetentionPolicies',
  EDITOR_SESSIONS: 'editorSessions',
} as const;

export type FirestoreCollectionName =
  (typeof FIRESTORE_COLLECTIONS)[keyof typeof FIRESTORE_COLLECTIONS];

function sanitizeStorageFilename(fileName: string): string {
  const cleaned = fileName
    .replace(/\.\.+/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[_./-]+/, '')
    .slice(0, 120);
  return cleaned || 'file';
}

export const STORAGE_PATHS = {
  userAvatar: (userId: string, fileName: string) =>
    `users/${userId}/avatars/${sanitizeStorageFilename(fileName)}`,
  projectAsset: (projectId: string, fileName: string) =>
    `projects/${projectId}/assets/${sanitizeStorageFilename(fileName)}`,
  projectExport: (projectId: string, fileName: string) =>
    `projects/${projectId}/exports/${sanitizeStorageFilename(fileName)}`,
  projectFirmware: (projectId: string, buildId: string, fileName: string) =>
    `projects/${projectId}/firmware/${sanitizeStorageFilename(buildId)}/${sanitizeStorageFilename(fileName)}`,
  projectVfsObject: (projectId: string, fileId: string, contentRevisionId: string) =>
    `projects/${projectId}/vfs/${fileId}/${contentRevisionId}`,
  communityThumbnail: (projectId: string, fileName: string) =>
    `community/${projectId}/thumbnails/${sanitizeStorageFilename(fileName)}`,
} as const;

export const STORAGE_LIMITS = {
  AVATAR_MAX_BYTES: 2 * 1024 * 1024,
  PROJECT_ASSET_MAX_BYTES: 10 * 1024 * 1024,
  PROJECT_EXPORT_MAX_BYTES: 5 * 1024 * 1024,
  FIRMWARE_ARTIFACT_MAX_BYTES: 8 * 1024 * 1024,
  COMMUNITY_THUMBNAIL_MAX_BYTES: 3 * 1024 * 1024,
  VFS_TEXT_FILE_MAX_BYTES: 1 * 1024 * 1024,
  VFS_BINARY_FILE_MAX_BYTES: 5 * 1024 * 1024,
  VFS_PROJECT_QUOTA_BYTES: 25 * 1024 * 1024,
} as const;

export const ALLOWED_MIME_TYPES: Record<string, readonly string[]> = {
  IMAGE: ['image/png', 'image/jpeg', 'image/webp'],
  PROJECT_ASSET: [
    'image/png',
    'image/jpeg',
    'image/webp',
    'application/json',
    'application/pdf',
    'text/plain',
  ],
  EXPORT: ['application/json'],
  FIRMWARE: ['application/octet-stream', 'application/x-elf', 'text/plain'],
  VFS_BINARY: [
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/x-icon',
    'application/pdf',
    'application/octet-stream',
    'application/wasm',
    'font/woff2',
    'font/woff',
  ],
};
