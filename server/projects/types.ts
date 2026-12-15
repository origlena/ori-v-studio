import type {
  CircuitComponentNode,
  CircuitWire,
  ProjectFile,
  ProjectLibrarySpec,
  ProjectTemplateId,
  ProjectVisibility,
  TargetBoard,
} from '@/types';
import type { AccountStatus, SystemRole } from '@/server/users/types';
import type { WorkspaceDocument } from '@/server/workspaces/types';

export type ProjectStatus = 'ACTIVE' | 'ARCHIVED' | 'PENDING_DELETION' | 'DELETED';

export type ProjectType =
  | 'embedded-firmware'
  | 'hardware-circuit'
  | 'robotics'
  | 'iot-telemetry'
  | 'sensor-node'
  | 'general';

export type ProjectLanguage = 'cpp' | 'python' | 'c' | 'ino';

export type ProjectFramework =
  | 'arduino'
  | 'esp-idf'
  | 'micropython'
  | 'pico-sdk'
  | 'stm32-hal'
  | 'custom';

export type ProjectAccessLevel = 'OWNER' | 'ADMIN_READ';

export type ProjectAction =
  | 'READ'
  | 'UPDATE'
  | 'ARCHIVE'
  | 'RESTORE'
  | 'DELETE'
  | 'DUPLICATE'
  | 'FORK'
  | 'CREATE_REVISION'
  | 'LIST_REVISIONS'
  | 'ROLLBACK';

export type ProjectProvenanceKind = 'DUPLICATE' | 'FORK';

export interface ProjectProvenance {
  kind: ProjectProvenanceKind;
  sourceProjectId: string;
  sourceOwnerUid: string;
  sourceVersion: number;
  rootProjectId: string;
  ancestryIds: string[];
  copiedMetadataOnly: boolean;
  fileCopyBoundary: 'METADATA_ONLY_PHASE_04' | 'VFS_DEEP_COPY_PHASE_05';
  copiedDirectoriesCount?: number;
  copiedFilesCount?: number;
  copiedBytes?: number;
  verifiedFileHashes?: boolean;
  vfsOperationId?: string | null;
  forkNote?: string | null;
  createdAt: string;
}

export interface ProjectDocument {
  id: string;
  projectId: string;
  ownerUid: string;
  ownerId: string;
  ownerName: string;
  workspaceId: string | null;
  name: string;
  description: string;
  projectType: ProjectType;
  language: ProjectLanguage;
  framework: ProjectFramework;
  board: TargetBoard;
  templateId: ProjectTemplateId;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  tags: string[];
  files: ProjectFile[];
  libraries?: ProjectLibrarySpec[];
  mainFile?: string;
  circuitNodes: CircuitComponentNode[];
  wires: CircuitWire[];
  provenance: ProjectProvenance | null;
  operationKey: string | null;
  latestRevisionNumber: number;
  revisionCount: number;
  archivedAt: string | null;
  archivedBy: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  isDemoData: false;
}

export interface ProjectSummary {
  id: string;
  projectId: string;
  ownerUid: string;
  ownerId: string;
  ownerName: string;
  workspaceId: string | null;
  name: string;
  description: string;
  projectType: ProjectType;
  language: ProjectLanguage;
  framework: ProjectFramework;
  board: TargetBoard;
  templateId: ProjectTemplateId;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  tags: string[];
  provenance: ProjectProvenance | null;
  latestRevisionNumber: number;
  revisionCount: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  isDemoData: false;
}

export interface ProjectMetadataSnapshot {
  name: string;
  description: string;
  projectType: ProjectType;
  language: ProjectLanguage;
  framework: ProjectFramework;
  board: TargetBoard;
  visibility: ProjectVisibility;
  workspaceId: string | null;
  tags: string[];
  mainFile: string | null;
}

export interface ProjectRevisionRecord {
  revisionId: string;
  projectId: string;
  ownerUid: string;
  authorUid: string;
  revisionNumber: number;
  projectVersionAtCapture: number;
  label: string;
  notes: string;
  snapshot: ProjectMetadataSnapshot;
  integrityHash: string;
  retentionStatus: 'ACTIVE' | 'RETAINED_AFTER_DELETE';
  createdAt: string;
}

export type ProjectActivityEventType =
  | 'PROJECT_CREATED'
  | 'PROJECT_UPDATED'
  | 'PROJECT_ARCHIVED'
  | 'PROJECT_RESTORED'
  | 'PROJECT_DUPLICATED'
  | 'PROJECT_FORKED'
  | 'PROJECT_REVISION_CREATED'
  | 'PROJECT_ROLLED_BACK'
  | 'PROJECT_DELETION_BLOCKED'
  | 'PROJECT_DELETION_FAILED'
  | 'PROJECT_DELETED'
  | 'PROJECT_AUTOSAVED'
  | 'PROJECT_SNAPSHOT_CREATED'
  | 'PROJECT_SNAPSHOT_RESTORED'
  | 'PROJECT_SYNCED'
  | 'PROJECT_CONFLICT_DETECTED'
  | 'PROJECT_CONFLICT_RESOLVED'
  | 'PROJECT_RETENTION_CLEANUP'
  | 'PROJECT_RECOVERY_EXECUTED'
  | 'TERMINAL_EXECUTION_FINISHED';

export interface ProjectActivityRecord {
  activityId: string;
  projectId: string;
  ownerUid: string;
  actorUid: string;
  actorRole: SystemRole;
  eventType: ProjectActivityEventType;
  metadata: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export type ProjectDeletionStepName =
  | 'preflight_dependency_check'
  | 'mark_pending_deletion'
  | 'cleanup_project_filesystem'
  | 'apply_revision_policy'
  | 'delete_project_document'
  | 'verify_project_removed';

export type ProjectDeletionJobStatus =
  | 'IN_PROGRESS'
  | 'BLOCKED'
  | 'PARTIAL_FAILURE'
  | 'COMPLETED';

export type ProjectRevisionDeletionPolicy = 'DELETE_REVISIONS' | 'RETAIN_AUDIT_SUMMARY';

export interface ProjectDependencyBlock {
  collection: string;
  resourceId: string;
  ownerUid: string | null;
  belongsToAnotherUser: boolean;
  reason: string;
}

export interface ProjectDeletionFailedStep {
  step: ProjectDeletionStepName;
  message: string;
  failedAt: string;
}

export interface ProjectDeletionJob {
  jobId: string;
  projectId: string;
  ownerUid: string;
  requestedByUid: string;
  status: ProjectDeletionJobStatus;
  revisionPolicy: ProjectRevisionDeletionPolicy;
  reason: string;
  attempts: number;
  completedSteps: ProjectDeletionStepName[];
  failedSteps: ProjectDeletionFailedStep[];
  blockedDependencies: ProjectDependencyBlock[];
  deletedRevisionsCount: number;
  retainedRevisionsCount: number;
  vfsDeletionJobId?: string | null;
  deletedVfsFilesCount?: number;
  deletedVfsDirectoriesCount?: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ProjectActor {
  uid: string;
  email: string | null;
  name?: string | null;
  systemRole: SystemRole;
  accountStatus: AccountStatus;
}

export interface ProjectPaginatedResponse<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  count: number;
}

export interface ProjectUpdatePatch {
  name?: string;
  description?: string;
  workspaceId?: string | null;
  projectType?: ProjectType;
  language?: ProjectLanguage;
  framework?: ProjectFramework;
  board?: TargetBoard;
  visibility?: ProjectVisibility;
  tags?: string[];
  files?: ProjectFile[];
  libraries?: ProjectLibrarySpec[];
  mainFile?: string;
  circuitNodes?: CircuitComponentNode[];
  wires?: CircuitWire[];
}

export const MAX_REVISIONS_PER_PROJECT = 50;
export const MAX_FORK_ANCESTRY_DEPTH = 32;
export const MAX_PROJECT_TAGS = 10;

export interface ProjectsDataStore {
  createProject(project: ProjectDocument): Promise<ProjectDocument>;
  getProjectById(projectId: string): Promise<ProjectDocument | null>;
  findProjectByOperationKey(
    ownerUid: string,
    operationKey: string
  ): Promise<ProjectDocument | null>;
  listProjectsByOwner(input: {
    ownerUid: string;
    limit: number;
    cursor?: string;
    workspaceId?: string;
    status?: ProjectStatus;
    includeArchived?: boolean;
    projectType?: ProjectType;
    language?: ProjectLanguage;
    search?: string;
  }): Promise<ProjectPaginatedResponse<ProjectSummary>>;
  updateProjectTransactional(input: {
    projectId: string;
    patch: ProjectUpdatePatch;
    expectedVersion?: number;
  }): Promise<
    | { ok: true; project: ProjectDocument; changedFields: string[] }
    | {
        ok: false;
        code: 'NOT_FOUND' | 'INVALID_STATE' | 'VERSION_CONFLICT';
        message: string;
        currentVersion?: number;
      }
  >;
  archiveProjectTransactional(input: {
    projectId: string;
    actorUid: string;
  }): Promise<
    | { ok: true; project: ProjectDocument; alreadyArchived: boolean }
    | { ok: false; code: 'NOT_FOUND' | 'INVALID_STATE'; message: string }
  >;
  restoreProjectTransactional(input: {
    projectId: string;
    actorUid: string;
  }): Promise<
    | { ok: true; project: ProjectDocument; alreadyActive: boolean }
    | { ok: false; code: 'NOT_FOUND' | 'INVALID_STATE'; message: string }
  >;
  markProjectPendingDeletionTransactional(input: {
    projectId: string;
    actorUid: string;
  }): Promise<
    | { ok: true; project: ProjectDocument }
    | { ok: false; code: 'NOT_FOUND'; message: string }
  >;
  deleteProjectDocument(projectId: string): Promise<boolean>;

  // Workspace integration
  getWorkspaceById(workspaceId: string): Promise<WorkspaceDocument | null>;

  // Revisions & Rollback
  createRevisionTransactional(input: {
    projectId: string;
    revisionId: string;
    authorUid: string;
    label: string;
    notes: string;
    retentionLimit: number;
    computeHash: (snapshot: ProjectMetadataSnapshot) => string;
  }): Promise<
    | {
        ok: true;
        revision: ProjectRevisionRecord;
        project: ProjectDocument;
        prunedRevisionIds: string[];
      }
    | { ok: false; code: 'NOT_FOUND' | 'INVALID_STATE'; message: string }
  >;
  getRevisionById(revisionId: string): Promise<ProjectRevisionRecord | null>;
  listRevisions(input: {
    projectId: string;
    limit: number;
    cursor?: string;
  }): Promise<ProjectPaginatedResponse<ProjectRevisionRecord>>;
  rollbackProjectTransactional(input: {
    projectId: string;
    snapshot: ProjectMetadataSnapshot;
    expectedVersion: number;
  }): Promise<
    | {
        ok: true;
        project: ProjectDocument;
        previousVersion: number;
        restoredFields: string[];
      }
    | {
        ok: false;
        code: 'NOT_FOUND' | 'INVALID_STATE' | 'VERSION_CONFLICT';
        message: string;
        currentVersion?: number;
      }
  >;
  applyRevisionDeletionPolicy(input: {
    projectId: string;
    ownerUid: string;
    policy: ProjectRevisionDeletionPolicy;
  }): Promise<{ deletedCount: number; retainedCount: number }>;
  countRevisionsForProject(projectId: string): Promise<number>;

  // Activity & Deletion Jobs
  recordProjectActivity(activity: ProjectActivityRecord): Promise<void>;
  listProjectActivity(input: {
    projectId: string;
    limit: number;
  }): Promise<ProjectActivityRecord[]>;
  findProjectDeletionDependencies(
    projectId: string,
    ownerUid: string
  ): Promise<ProjectDependencyBlock[]>;
  getProjectDeletionJob(jobId: string): Promise<ProjectDeletionJob | null>;
  getLatestDeletionJobForProject(projectId: string): Promise<ProjectDeletionJob | null>;
  saveProjectDeletionJob(job: ProjectDeletionJob): Promise<void>;
}
