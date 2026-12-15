import { STORAGE_LIMITS } from '@/lib/firebase/collections';
import type { ProjectActor } from '@/server/projects/types';

export type VfsActor = ProjectActor;

export type VfsFileCategory =
  | 'web'
  | 'script'
  | 'data'
  | 'documentation'
  | 'firmware'
  | 'config'
  | 'vector'
  | 'text'
  | 'binary';

export type VfsContentEncoding = 'utf-8' | 'base64';

export interface VfsDirectoryDocument {
  directoryId: string;
  projectId: string;
  ownerUid: string;
  parentDirectoryId: string | null;
  name: string;
  normalizedName: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface VfsFileDocument {
  fileId: string;
  projectId: string;
  ownerUid: string;
  directoryId: string | null;
  name: string;
  normalizedName: string;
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
  createdAt: string;
  updatedAt: string;
}

export interface VfsDirectorySummary extends VfsDirectoryDocument {
  path: string;
  isEmpty: boolean;
  childDirectoryCount?: number;
  childFileCount?: number;
}

export interface VfsFileSummary extends VfsFileDocument {
  path: string;
}

export interface VfsTreeDirectoryNode {
  kind: 'directory';
  directoryId: string;
  parentDirectoryId: string | null;
  name: string;
  path: string;
  isEmpty: boolean;
  isHidden: boolean;
  depth: number;
  version: number;
  updatedAt: string;
  truncated?: boolean;
  cycleDetected?: boolean;
  children: VfsTreeNode[];
}

export interface VfsTreeFileNode {
  kind: 'file';
  fileId: string;
  directoryId: string | null;
  name: string;
  path: string;
  extension: string;
  category: VfsFileCategory;
  mimeType: string;
  isBinary: boolean;
  isHidden: boolean;
  size: number;
  contentHash: string;
  depth: number;
  version: number;
  updatedAt: string;
}

export type VfsTreeNode = VfsTreeDirectoryNode | VfsTreeFileNode;

export interface VfsPaginatedList<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  count: number;
}

export type VfsOperationType =
  | 'COPY_FILE'
  | 'COPY_DIRECTORY'
  | 'COPY_PROJECT_VFS'
  | 'MOVE_FILE'
  | 'MOVE_DIRECTORY';

export type VfsOperationStatus =
  | 'IN_PROGRESS'
  | 'PARTIAL_FAILURE'
  | 'COMPLETED';

export interface VfsOperationFailedItem {
  sourceId: string;
  kind: 'file' | 'directory';
  name: string;
  message: string;
  failedAt: string;
}

export interface VfsOperationRecord {
  operationId: string;
  projectId: string;
  targetProjectId: string;
  ownerUid: string;
  operationType: VfsOperationType;
  status: VfsOperationStatus;
  idempotencyKey: string | null;
  attempts: number;
  directoryIdMap: Record<string, string>;
  copiedFileIdMap: Record<string, string>;
  verifiedFileHashes: Record<string, string>;
  failedItems: VfsOperationFailedItem[];
  copiedDirectoriesCount: number;
  copiedFilesCount: number;
  copiedBytes: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export type VfsDeletionTargetType = 'FILE' | 'DIRECTORY' | 'PROJECT_VFS';

export type VfsDeletionStepName =
  | 'plan_targets'
  | 'delete_metadata'
  | 'cleanup_storage_objects'
  | 'detect_orphans'
  | 'verify_cleanup';

export type VfsDeletionJobStatus =
  | 'IN_PROGRESS'
  | 'PARTIAL_FAILURE'
  | 'COMPLETED';

export interface VfsDeletionFailedStep {
  step: VfsDeletionStepName;
  message: string;
  failedAt: string;
}

export interface VfsDeletionJob {
  jobId: string;
  projectId: string;
  ownerUid: string;
  requestedByUid: string;
  targetType: VfsDeletionTargetType;
  targetId: string;
  status: VfsDeletionJobStatus;
  attempts: number;
  completedSteps: VfsDeletionStepName[];
  failedSteps: VfsDeletionFailedStep[];
  plannedDirectoryIds: string[];
  plannedFileIds: string[];
  plannedStorageKeys: string[];
  deletedDirectoryIds: string[];
  deletedFileIds: string[];
  deletedStorageKeys: string[];
  preservedStorageKeys: string[];
  orphanedStorageKeys: string[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface VfsConfig {
  maxTextFileBytes: number;
  maxBinaryFileBytes: number;
  maxProjectQuotaBytes: number;
  maxTreeDepth: number;
  maxDiffBytes: number;
  maxSegmentLength: number;
  maxPathDepth: number;
}

export const DEFAULT_VFS_CONFIG: VfsConfig = {
  maxTextFileBytes: STORAGE_LIMITS.VFS_TEXT_FILE_MAX_BYTES,
  maxBinaryFileBytes: STORAGE_LIMITS.VFS_BINARY_FILE_MAX_BYTES,
  maxProjectQuotaBytes: STORAGE_LIMITS.VFS_PROJECT_QUOTA_BYTES,
  maxTreeDepth: 16,
  maxDiffBytes: 512 * 1024,
  maxSegmentLength: 120,
  maxPathDepth: 20,
};

export interface VfsContentStorageAdapter {
  putObject(input: {
    projectId: string;
    storageKey: string;
    content: Buffer;
    mimeType: string;
    contentHash: string;
    metadata?: Record<string, string>;
  }): Promise<{ bytesWritten: number; storageKey: string }>;
  getObject(input: {
    projectId: string;
    storageKey: string;
  }): Promise<{ content: Buffer; mimeType?: string } | null>;
  deleteObject(input: {
    projectId: string;
    storageKey: string;
  }): Promise<{ deleted: boolean }>;
  objectExists(input: {
    projectId: string;
    storageKey: string;
  }): Promise<boolean>;
  listProjectObjectKeys(projectId: string): Promise<string[]>;
  getSignedDownloadUrl?(input: {
    projectId: string;
    storageKey: string;
    expiresInSeconds?: number;
  }): Promise<string | null>;
}

export interface VfsDataStore {
  // Directories
  createDirectory(directory: VfsDirectoryDocument): Promise<VfsDirectoryDocument>;
  getDirectoryById(directoryId: string): Promise<VfsDirectoryDocument | null>;
  listDirectoriesByProject(projectId: string): Promise<VfsDirectoryDocument[]>;
  listChildDirectories(
    projectId: string,
    parentDirectoryId: string | null
  ): Promise<VfsDirectoryDocument[]>;
  findSiblingDirectory(
    projectId: string,
    parentDirectoryId: string | null,
    normalizedName: string
  ): Promise<VfsDirectoryDocument | null>;
  updateDirectoryTransactional(input: {
    directoryId: string;
    patch: {
      name?: string;
      normalizedName?: string;
      parentDirectoryId?: string | null;
    };
    expectedVersion?: number;
  }): Promise<
    | { ok: true; directory: VfsDirectoryDocument }
    | {
        ok: false;
        code: 'NOT_FOUND' | 'VERSION_CONFLICT';
        message: string;
        currentVersion?: number;
      }
  >;
  deleteDirectoryDocument(directoryId: string): Promise<boolean>;

  // Files
  createFile(file: VfsFileDocument): Promise<VfsFileDocument>;
  getFileById(fileId: string): Promise<VfsFileDocument | null>;
  listFilesByProject(projectId: string): Promise<VfsFileDocument[]>;
  listFilesInDirectory(
    projectId: string,
    directoryId: string | null
  ): Promise<VfsFileDocument[]>;
  findSiblingFile(
    projectId: string,
    directoryId: string | null,
    normalizedName: string
  ): Promise<VfsFileDocument | null>;
  updateFileMetadataTransactional(input: {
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
  }): Promise<
    | { ok: true; file: VfsFileDocument }
    | {
        ok: false;
        code: 'NOT_FOUND' | 'VERSION_CONFLICT';
        message: string;
        currentVersion?: number;
      }
  >;
  updateFileContentMetadataTransactional(input: {
    fileId: string;
    size: number;
    storageKey: string;
    contentHash: string;
    contentEncoding: VfsContentEncoding;
    contentRevisionId: string;
    mimeType?: string;
    isBinary?: boolean;
    expectedVersion?: number;
  }): Promise<
    | { ok: true; file: VfsFileDocument; previousStorageKey: string }
    | {
        ok: false;
        code: 'NOT_FOUND' | 'VERSION_CONFLICT';
        message: string;
        currentVersion?: number;
      }
  >;
  deleteFileDocument(fileId: string): Promise<boolean>;
  countFilesByStorageKey(storageKey: string): Promise<number>;
  getProjectTotalBytes(projectId: string): Promise<number>;

  // Operations (copy/move checkpoints & idempotency)
  getOperationById(operationId: string): Promise<VfsOperationRecord | null>;
  findOperationByIdempotencyKey(
    projectId: string,
    ownerUid: string,
    idempotencyKey: string
  ): Promise<VfsOperationRecord | null>;
  saveOperation(operation: VfsOperationRecord): Promise<void>;

  // Deletion Jobs
  getDeletionJobById(jobId: string): Promise<VfsDeletionJob | null>;
  getLatestDeletionJobForTarget(
    projectId: string,
    targetType: VfsDeletionTargetType,
    targetId: string
  ): Promise<VfsDeletionJob | null>;
  saveDeletionJob(job: VfsDeletionJob): Promise<void>;
}

export interface VfsContext {
  vfsStore: VfsDataStore;
  storage: VfsContentStorageAdapter;
  config?: Partial<VfsConfig>;
}
