import type {
  CircuitComponentNode,
  CircuitWire,
  ProjectLibrarySpec,
  ProjectVisibility,
  TargetBoard,
} from '@/types';
import type {
  ProjectActor,
  ProjectFramework,
  ProjectLanguage,
  ProjectMetadataSnapshot,
  ProjectType,
} from '@/server/projects/types';
import type {
  VfsContentEncoding,
  VfsFileCategory,
} from '@/server/filesystem/types';

export type PersistenceActor = ProjectActor;

export const SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_JOB_LEASE_MS = 30_000;
export const DEFAULT_JOB_MAX_ATTEMPTS = 5;
export const DEFAULT_RETENTION_MAX_SNAPSHOTS = 25;
export const DEFAULT_RETENTION_TTL_DAYS = 30;

// ============================================================
// Module A — Autosave Engine Types
// ============================================================

export type SaveStatus = 'SAVED' | 'PENDING' | 'SAVING' | 'FAILED' | 'CONFLICT';

export type SaveMode = 'AUTOSAVE' | 'MANUAL';

export interface AutosavePolicy {
  enabled: boolean;
  minIntervalMs: number;
  maxPendingOperations: number;
  createSnapshotEveryNSaves: number;
}

export const DEFAULT_AUTOSAVE_POLICY: AutosavePolicy = {
  enabled: true,
  minIntervalMs: 3_000,
  maxPendingOperations: 20,
  createSnapshotEveryNSaves: 0,
};

export interface SaveFileRevisionReference {
  fileId: string;
  contentRevisionId: string;
  storageKey: string;
  contentHash: string;
  version: number;
}

export interface SaveDirectoryStateReference {
  directoryId: string;
  parentDirectoryId: string | null;
  name: string;
  version: number;
}

export interface SaveOperationRecord {
  operationId: string;
  idempotencyKey: string | null;
  mode: SaveMode;
  status: SaveStatus;
  expectedVersion: number;
  committedVersion: number | null;
  changedFields: string[];
  verifiedFileCount: number;
  verifiedDirectoryCount: number;
  attempts: number;
  jobId: string | null;
  conflictId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// ============================================================
// Module B — Immutable Snapshot Engine Types
// ============================================================

export type SnapshotStatus =
  | 'PENDING'
  | 'CREATING'
  | 'COMPLETE'
  | 'FAILED'
  | 'CORRUPTED';

export type SnapshotTrigger = 'MANUAL' | 'SCHEDULED' | 'PRE_RESTORE' | 'AUTOSAVE';

export interface SnapshotDirectoryManifestEntry {
  directoryId: string;
  parentDirectoryId: string | null;
  name: string;
  normalizedName: string;
  path: string;
  version: number;
}

export interface SnapshotFileManifestEntry {
  fileId: string;
  directoryId: string | null;
  name: string;
  normalizedName: string;
  path: string;
  extension: string;
  category: VfsFileCategory;
  mimeType: string;
  isBinary: boolean;
  size: number;
  storageKey: string;
  contentHash: string;
  contentEncoding: VfsContentEncoding;
  contentRevisionId: string;
  version: number;
}

export interface SnapshotProjectConfig {
  board: TargetBoard;
  framework: ProjectFramework;
  language: ProjectLanguage;
  projectType: ProjectType;
  visibility: ProjectVisibility;
  workspaceId: string | null;
  mainFile: string | null;
  libraries: ProjectLibrarySpec[];
  circuitNodes: CircuitComponentNode[];
  wires: CircuitWire[];
}

export interface ProjectSnapshotDocument {
  snapshotId: string;
  projectId: string;
  ownerUid: string;
  schemaVersion: number;
  projectVersion: number;
  trigger: SnapshotTrigger;
  label: string;
  notes: string;
  metadata: ProjectMetadataSnapshot;
  projectConfig: SnapshotProjectConfig;
  directories: SnapshotDirectoryManifestEntry[];
  files: SnapshotFileManifestEntry[];
  fileCount: number;
  directoryCount: number;
  totalBytes: number;
  authorUid: string;
  status: SnapshotStatus;
  integrityChecksum: string;
  protected: boolean;
  retentionTag: string | null;
  expiresAt: string | null;
  idempotencyKey: string | null;
  jobId: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// ============================================================
// Module C — Version History Engine Types
// ============================================================

export type HistoryEntryKind = 'SNAPSHOT' | 'METADATA_REVISION';

export interface HistoryTimelineEntry {
  kind: HistoryEntryKind;
  id: string;
  projectId: string;
  label: string;
  notes: string;
  authorUid: string;
  projectVersion: number;
  status: string;
  protected: boolean;
  expiresAt: string | null;
  fileCount: number | null;
  directoryCount: number | null;
  integrityChecksum: string;
  createdAt: string;
}

export type FileChangeKind = 'ADDED' | 'DELETED' | 'MODIFIED' | 'UNCHANGED';

export interface SnapshotFileComparisonEntry {
  path: string;
  fileId: string;
  changeKind: FileChangeKind;
  isBinary: boolean;
  beforeHash: string | null;
  afterHash: string | null;
  beforeSize: number | null;
  afterSize: number | null;
  beforeRevisionId: string | null;
  afterRevisionId: string | null;
  lineDiffSummary?: {
    added: number;
    removed: number;
    modified: number;
    unchanged: number;
  } | null;
}

export interface SnapshotComparisonResult {
  projectId: string;
  sourceRef: { kind: 'SNAPSHOT' | 'LIVE'; id: string; projectVersion: number; label: string };
  targetRef: { kind: 'SNAPSHOT' | 'LIVE'; id: string; projectVersion: number; label: string };
  metadataChanges: Array<{ field: string; before: unknown; after: unknown }>;
  addedDirectories: string[];
  deletedDirectories: string[];
  addedFiles: SnapshotFileComparisonEntry[];
  deletedFiles: SnapshotFileComparisonEntry[];
  modifiedFiles: SnapshotFileComparisonEntry[];
  unchangedFileCount: number;
  summary: {
    metadataChangedCount: number;
    directoriesAdded: number;
    directoriesDeleted: number;
    filesAdded: number;
    filesDeleted: number;
    filesModified: number;
    filesUnchanged: number;
  };
}

// ============================================================
// Module D — Safe Restore Engine Types
// ============================================================

export type RestoreStepName =
  | 'verify_snapshot_integrity'
  | 'verify_file_revisions_and_storage'
  | 'create_pre_restore_snapshot'
  | 'stage_restored_state'
  | 'verify_staged_state'
  | 'switch_active_project_pointer'
  | 'record_restore_activity'
  | 'verify_final_state';

// ============================================================
// Module E — Synchronization Engine Types
// ============================================================

export type SyncStatus = 'SYNCED' | 'PENDING' | 'SYNCING' | 'CONFLICT' | 'FAILED';

export type SyncOperationType =
  | 'UPDATE_METADATA'
  | 'UPSERT_FILE_CONTENT'
  | 'CREATE_DIRECTORY'
  | 'DELETE_FILE'
  | 'REQUEST_SNAPSHOT';

export interface SyncOperationInput {
  operationId: string;
  type: SyncOperationType;
  expectedFileVersion?: number;
  payload: Record<string, unknown>;
}

export interface SyncOperationOutcomeRecord {
  operationId: string;
  type: SyncOperationType;
  status: 'APPLIED' | 'REPLAYED' | 'CONFLICT' | 'FAILED';
  appliedAt: string | null;
  resultVersion?: number;
  contentRevisionId?: string;
  snapshotId?: string;
  conflictId?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface SyncHistoryEntry {
  syncId: string;
  status: SyncStatus;
  clientVersion: number;
  serverVersionBefore: number;
  serverVersionAfter: number;
  appliedCount: number;
  failedCount: number;
  conflictCount: number;
  jobId: string | null;
  startedAt: string;
  completedAt: string;
}

export interface ProjectSyncStateDocument {
  projectId: string;
  ownerUid: string;
  saveStatus: SaveStatus;
  syncStatus: SyncStatus;
  localVersion: number;
  serverVersion: number;
  activeSnapshotId: string | null;
  lastSavedAt: string | null;
  lastSyncedAt: string | null;
  lastSaveAttemptAt: string | null;
  lastSyncAttemptAt: string | null;
  saveCountSinceSnapshot: number;
  autosavePolicy: AutosavePolicy;
  pendingSaveOperationIds: string[];
  pendingSyncOperationIds: string[];
  appliedOperationIds: string[];
  recentSaveOperations: SaveOperationRecord[];
  failedOperations: SyncOperationOutcomeRecord[];
  syncHistory: SyncHistoryEntry[];
  retryCount: number;
  lastError: string | null;
  updatedAt: string;
  createdAt: string;
}

// ============================================================
// Module F — Conflict Resolution Engine Types
// ============================================================

export type ConflictType =
  | 'STALE_PROJECT_VERSION'
  | 'CONCURRENT_METADATA_UPDATE'
  | 'CONCURRENT_FILE_UPDATE'
  | 'SNAPSHOT_RESTORE_CONFLICT'
  | 'SYNC_CONFLICT'
  | 'DUPLICATE_OPERATION';

export type ConflictStatus = 'OPEN' | 'RESOLVED' | 'DISMISSED';

export type ConflictResolutionStrategy =
  | 'ACCEPT_SERVER'
  | 'ACCEPT_CLIENT'
  | 'MANUAL_MERGE';

export interface ConflictAuditEntry {
  action: 'DETECTED' | 'RESOLVED' | 'DISMISSED';
  actorUid: string;
  strategy?: ConflictResolutionStrategy;
  note?: string;
  timestamp: string;
}

export interface ProjectConflictDocument {
  conflictId: string;
  projectId: string;
  ownerUid: string;
  type: ConflictType;
  status: ConflictStatus;
  expectedVersion: number;
  actualServerVersion: number;
  fileId: string | null;
  filePath: string | null;
  operationId: string | null;
  snapshotId: string | null;
  clientPayload: Record<string, unknown>;
  serverPayload: Record<string, unknown>;
  diffSummary: {
    added: number;
    removed: number;
    modified: number;
    unchanged: number;
  } | null;
  resolutionStrategy: ConflictResolutionStrategy | null;
  resolvedByUid: string | null;
  resolvedAt: string | null;
  resolvedVersion: number | null;
  resolvedContentRevisionId: string | null;
  auditHistory: ConflictAuditEntry[];
  createdAt: string;
  updatedAt: string;
}

// ============================================================
// Module G — Durable Persistence Job Queue Types
// ============================================================

export type PersistenceJobType =
  | 'AUTOSAVE'
  | 'SNAPSHOT'
  | 'RESTORE'
  | 'SYNC'
  | 'RETENTION'
  | 'INTEGRITY_CHECK'
  | 'RECOVERY';

export type PersistenceJobStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'RETRY_WAIT'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface PersistenceJobCheckpoint {
  step: string;
  completedAt: string;
  detail?: Record<string, string | number | boolean | null>;
}

export interface PersistenceJobErrorRecord {
  attempt: number;
  code: string;
  message: string;
  step?: string;
  occurredAt: string;
}

export interface PersistenceJobDocument {
  jobId: string;
  projectId: string;
  ownerUid: string;
  requestedByUid: string;
  jobType: PersistenceJobType;
  status: PersistenceJobStatus;
  idempotencyKey: string | null;
  priority: number;
  attemptCount: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseAcquiredAt: string | null;
  leaseExpiresAt: string | null;
  nextRetryAt: string | null;
  checkpoints: PersistenceJobCheckpoint[];
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  lastError: PersistenceJobErrorRecord | null;
  errorHistory: PersistenceJobErrorRecord[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// ============================================================
// Module H — Backup, Scheduling & Retention Types
// ============================================================

export interface SnapshotRetentionPolicyDocument {
  projectId: string;
  ownerUid: string;
  maxSnapshots: number;
  retentionDays: number;
  minRetainedSnapshots: number;
  autoSnapshotEnabled: boolean;
  autoSnapshotIntervalMinutes: number;
  protectPreRestoreSnapshots: boolean;
  lastCleanupAt: string | null;
  lastCleanupDeletedCount: number;
  updatedAt: string;
  createdAt: string;
}

export type SnapshotScheduleStatus = 'ACTIVE' | 'PAUSED' | 'DISABLED';

export interface SnapshotScheduleDocument {
  scheduleId: string;
  projectId: string;
  ownerUid: string;
  status: SnapshotScheduleStatus;
  intervalMinutes: number;
  nextRunAt: string;
  lastRunAt: string | null;
  lastSnapshotId: string | null;
  lastJobId: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface RetentionCleanupReport {
  projectId: string;
  jobId: string;
  evaluatedSnapshots: number;
  deletedSnapshotIds: string[];
  preservedProtectedSnapshotIds: string[];
  preservedActiveSnapshotIds: string[];
  deletedStorageKeys: string[];
  preservedStorageKeys: string[];
  verifiedIntegrityCount: number;
  corruptedSnapshotIds: string[];
  executedAt: string;
}

// ============================================================
// Module I — Crash & Failure Recovery Types
// ============================================================

export type RecoveryIssueKind =
  | 'EXPIRED_JOB_LEASE'
  | 'INTERRUPTED_SNAPSHOT'
  | 'INTERRUPTED_RESTORE'
  | 'INTERRUPTED_AUTOSAVE'
  | 'INTERRUPTED_SYNC'
  | 'CORRUPT_SNAPSHOT_MANIFEST'
  | 'MISSING_STORAGE_OBJECT'
  | 'HASH_MISMATCH_STORAGE_OBJECT'
  | 'ORPHANED_STORAGE_OBJECT'
  | 'DUPLICATE_ACTIVE_JOB';

export interface RecoveryDiagnosticItem {
  kind: RecoveryIssueKind;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  resourceId: string;
  actionTaken: string;
  recovered: boolean;
  detail: string;
}

export interface RecoveryReport {
  projectId: string;
  recoveryJobId: string;
  status: 'CLEAN' | 'RECOVERED' | 'ATTENTION_REQUIRED';
  reclaimedJobIds: string[];
  failedInterruptedSnapshotIds: string[];
  quarantinedCorruptSnapshotIds: string[];
  missingStorageKeys: string[];
  orphanedStorageKeys: string[];
  diagnostics: RecoveryDiagnosticItem[];
  activeProjectStatePreserved: boolean;
  executedAt: string;
}

// ============================================================
// Pagination & Store Contract
// ============================================================

export interface PersistencePaginatedResponse<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  count: number;
}

export interface PersistenceDataStore {
  // Snapshots
  createSnapshot(snapshot: ProjectSnapshotDocument): Promise<ProjectSnapshotDocument>;
  getSnapshotById(snapshotId: string): Promise<ProjectSnapshotDocument | null>;
  findSnapshotByIdempotencyKey(
    projectId: string,
    idempotencyKey: string
  ): Promise<ProjectSnapshotDocument | null>;
  listSnapshotsByProject(input: {
    projectId: string;
    limit: number;
    cursor?: string;
    status?: SnapshotStatus;
    includeFailed?: boolean;
  }): Promise<PersistencePaginatedResponse<ProjectSnapshotDocument>>;
  listAllSnapshotsByProject(projectId: string): Promise<ProjectSnapshotDocument[]>;
  updateSnapshotTransactional(input: {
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
  }): Promise<
    | { ok: true; snapshot: ProjectSnapshotDocument }
    | { ok: false; code: 'NOT_FOUND' | 'INVALID_TRANSITION'; message: string }
  >;
  deleteSnapshotDocument(snapshotId: string): Promise<boolean>;
  countActiveSnapshotsReferencingStorageKey(
    projectId: string,
    storageKey: string,
    excludeSnapshotIds?: string[]
  ): Promise<number>;

  // Sync & Autosave State
  getSyncState(projectId: string): Promise<ProjectSyncStateDocument | null>;
  saveSyncState(state: ProjectSyncStateDocument): Promise<ProjectSyncStateDocument>;

  // Conflicts
  createConflict(conflict: ProjectConflictDocument): Promise<ProjectConflictDocument>;
  getConflictById(conflictId: string): Promise<ProjectConflictDocument | null>;
  listConflictsByProject(input: {
    projectId: string;
    status?: ConflictStatus;
    limit: number;
    cursor?: string;
  }): Promise<PersistencePaginatedResponse<ProjectConflictDocument>>;
  updateConflict(conflict: ProjectConflictDocument): Promise<ProjectConflictDocument>;

  // Durable Job Queue (Transactional Leasing)
  createJob(job: PersistenceJobDocument): Promise<PersistenceJobDocument>;
  getJobById(jobId: string): Promise<PersistenceJobDocument | null>;
  findJobByIdempotencyKey(
    projectId: string,
    jobType: PersistenceJobType,
    idempotencyKey: string
  ): Promise<PersistenceJobDocument | null>;
  listJobsByProject(input: {
    projectId: string;
    jobType?: PersistenceJobType;
    status?: PersistenceJobStatus;
    limit: number;
  }): Promise<PersistenceJobDocument[]>;
  acquireJobLeaseTransactional(input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    leaseDurationMs: number;
    nowIso: string;
  }): Promise<
    | { ok: true; job: PersistenceJobDocument; reclaimedExpiredLease: boolean }
    | { ok: false; code: 'NOT_FOUND' | 'ALREADY_LEASED' | 'NOT_RUNNABLE'; message: string }
  >;
  updateJobWithLeaseCheckTransactional(input: {
    jobId: string;
    workerId: string;
    leaseToken: string;
    nowIso: string;
    mutate: (job: PersistenceJobDocument) => PersistenceJobDocument;
  }): Promise<
    | { ok: true; job: PersistenceJobDocument }
    | { ok: false; code: 'NOT_FOUND' | 'LEASE_LOST' | 'INVALID_STATE'; message: string }
  >;
  reclaimExpiredLeasesForProject(input: {
    projectId: string;
    nowIso: string;
  }): Promise<PersistenceJobDocument[]>;
  saveJobUnchecked(job: PersistenceJobDocument): Promise<PersistenceJobDocument>;

  // Retention Policies & Schedules
  getRetentionPolicy(projectId: string): Promise<SnapshotRetentionPolicyDocument | null>;
  saveRetentionPolicy(
    policy: SnapshotRetentionPolicyDocument
  ): Promise<SnapshotRetentionPolicyDocument>;
  getSnapshotSchedule(projectId: string): Promise<SnapshotScheduleDocument | null>;
  saveSnapshotSchedule(
    schedule: SnapshotScheduleDocument
  ): Promise<SnapshotScheduleDocument>;
  listDueSchedules(nowIso: string, limit: number): Promise<SnapshotScheduleDocument[]>;
}
