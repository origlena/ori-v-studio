import type { Firestore } from 'firebase-admin/firestore';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import type {
  VfsContentEncoding,
  VfsContext,
  VfsDataStore,
  VfsDeletionJob,
  VfsDeletionTargetType,
  VfsDirectoryDocument,
  VfsFileCategory,
  VfsFileDocument,
  VfsOperationRecord,
} from './types';
import { createProductionVfsStorageAdapter } from './storage-adapter';

export class FirestoreVfsDataStore implements VfsDataStore {
  constructor(private readonly db: Firestore) {}

  private directoriesCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.PROJECT_DIRECTORIES);
  }

  private filesCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.PROJECT_FILES);
  }

  private operationsCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.FILESYSTEM_OPERATIONS);
  }

  private deletionJobsCol() {
    return this.db.collection(FIRESTORE_COLLECTIONS.FILESYSTEM_DELETION_JOBS);
  }

  async createDirectory(directory: VfsDirectoryDocument): Promise<VfsDirectoryDocument> {
    await this.directoriesCol().doc(directory.directoryId).create(directory);
    return directory;
  }

  async getDirectoryById(directoryId: string): Promise<VfsDirectoryDocument | null> {
    const snap = await this.directoriesCol().doc(directoryId).get();
    if (!snap.exists) return null;
    return snap.data() as VfsDirectoryDocument;
  }

  async listDirectoriesByProject(projectId: string): Promise<VfsDirectoryDocument[]> {
    const snap = await this.directoriesCol()
      .where('projectId', '==', projectId)
      .get();
    return snap.docs.map((doc) => doc.data() as VfsDirectoryDocument);
  }

  async listChildDirectories(
    projectId: string,
    parentDirectoryId: string | null
  ): Promise<VfsDirectoryDocument[]> {
    const snap = await this.directoriesCol()
      .where('projectId', '==', projectId)
      .where('parentDirectoryId', '==', parentDirectoryId)
      .get();
    return snap.docs.map((doc) => doc.data() as VfsDirectoryDocument);
  }

  async findSiblingDirectory(
    projectId: string,
    parentDirectoryId: string | null,
    normalizedName: string
  ): Promise<VfsDirectoryDocument | null> {
    const snap = await this.directoriesCol()
      .where('projectId', '==', projectId)
      .where('parentDirectoryId', '==', parentDirectoryId)
      .where('normalizedName', '==', normalizedName)
      .limit(1)
      .get();
    if (snap.empty) return null;
    return snap.docs[0]!.data() as VfsDirectoryDocument;
  }

  async updateDirectoryTransactional(input: {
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
  > {
    const ref = this.directoriesCol().doc(input.directoryId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return { ok: false, code: 'NOT_FOUND', message: 'Directory not found.' } as const;
      }
      const existing = snap.data() as VfsDirectoryDocument;
      if (
        input.expectedVersion !== undefined &&
        existing.version !== input.expectedVersion
      ) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: `Directory version conflict: expected v${input.expectedVersion}, current is v${existing.version}.`,
          currentVersion: existing.version,
        } as const;
      }

      const updated: VfsDirectoryDocument = {
        ...existing,
        ...(input.patch.name !== undefined ? { name: input.patch.name } : {}),
        ...(input.patch.normalizedName !== undefined
          ? { normalizedName: input.patch.normalizedName }
          : {}),
        ...(input.patch.parentDirectoryId !== undefined
          ? { parentDirectoryId: input.patch.parentDirectoryId }
          : {}),
        updatedAt: new Date().toISOString(),
        version: existing.version + 1,
      };
      tx.set(ref, updated);
      return { ok: true, directory: updated } as const;
    });
  }

  async deleteDirectoryDocument(directoryId: string): Promise<boolean> {
    const ref = this.directoriesCol().doc(directoryId);
    const snap = await ref.get();
    if (!snap.exists) return false;
    await ref.delete();
    return true;
  }

  async createFile(file: VfsFileDocument): Promise<VfsFileDocument> {
    await this.filesCol().doc(file.fileId).create(file);
    return file;
  }

  async getFileById(fileId: string): Promise<VfsFileDocument | null> {
    const snap = await this.filesCol().doc(fileId).get();
    if (!snap.exists) return null;
    return snap.data() as VfsFileDocument;
  }

  async listFilesByProject(projectId: string): Promise<VfsFileDocument[]> {
    const snap = await this.filesCol().where('projectId', '==', projectId).get();
    return snap.docs.map((doc) => doc.data() as VfsFileDocument);
  }

  async listFilesInDirectory(
    projectId: string,
    directoryId: string | null
  ): Promise<VfsFileDocument[]> {
    const snap = await this.filesCol()
      .where('projectId', '==', projectId)
      .where('directoryId', '==', directoryId)
      .get();
    return snap.docs.map((doc) => doc.data() as VfsFileDocument);
  }

  async findSiblingFile(
    projectId: string,
    directoryId: string | null,
    normalizedName: string
  ): Promise<VfsFileDocument | null> {
    const snap = await this.filesCol()
      .where('projectId', '==', projectId)
      .where('directoryId', '==', directoryId)
      .where('normalizedName', '==', normalizedName)
      .limit(1)
      .get();
    if (snap.empty) return null;
    return snap.docs[0]!.data() as VfsFileDocument;
  }

  async updateFileMetadataTransactional(input: {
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
  > {
    const ref = this.filesCol().doc(input.fileId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return { ok: false, code: 'NOT_FOUND', message: 'File not found.' } as const;
      }
      const existing = snap.data() as VfsFileDocument;
      if (
        input.expectedVersion !== undefined &&
        existing.version !== input.expectedVersion
      ) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: `File version conflict: expected v${input.expectedVersion}, current is v${existing.version}.`,
          currentVersion: existing.version,
        } as const;
      }

      const updated: VfsFileDocument = {
        ...existing,
        ...input.patch,
        updatedAt: new Date().toISOString(),
        version: existing.version + 1,
      };
      tx.set(ref, updated);
      return { ok: true, file: updated } as const;
    });
  }

  async updateFileContentMetadataTransactional(input: {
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
  > {
    const ref = this.filesCol().doc(input.fileId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return { ok: false, code: 'NOT_FOUND', message: 'File not found.' } as const;
      }
      const existing = snap.data() as VfsFileDocument;
      if (
        input.expectedVersion !== undefined &&
        existing.version !== input.expectedVersion
      ) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: `File version conflict: expected v${input.expectedVersion}, current is v${existing.version}.`,
          currentVersion: existing.version,
        } as const;
      }

      const updated: VfsFileDocument = {
        ...existing,
        size: input.size,
        storageKey: input.storageKey,
        contentHash: input.contentHash,
        contentEncoding: input.contentEncoding,
        contentRevisionId: input.contentRevisionId,
        ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
        ...(input.isBinary !== undefined ? { isBinary: input.isBinary } : {}),
        updatedAt: new Date().toISOString(),
        version: existing.version + 1,
      };
      tx.set(ref, updated);
      return {
        ok: true,
        file: updated,
        previousStorageKey: existing.storageKey,
      } as const;
    });
  }

  async deleteFileDocument(fileId: string): Promise<boolean> {
    const ref = this.filesCol().doc(fileId);
    const snap = await ref.get();
    if (!snap.exists) return false;
    await ref.delete();
    return true;
  }

  async countFilesByStorageKey(storageKey: string): Promise<number> {
    const snap = await this.filesCol()
      .where('storageKey', '==', storageKey)
      .get();
    return snap.size;
  }

  async getProjectTotalBytes(projectId: string): Promise<number> {
    const files = await this.listFilesByProject(projectId);
    return files.reduce((sum, f) => sum + (typeof f.size === 'number' ? f.size : 0), 0);
  }

  async getOperationById(operationId: string): Promise<VfsOperationRecord | null> {
    const snap = await this.operationsCol().doc(operationId).get();
    if (!snap.exists) return null;
    return snap.data() as VfsOperationRecord;
  }

  async findOperationByIdempotencyKey(
    projectId: string,
    ownerUid: string,
    idempotencyKey: string
  ): Promise<VfsOperationRecord | null> {
    const snap = await this.operationsCol()
      .where('projectId', '==', projectId)
      .where('ownerUid', '==', ownerUid)
      .where('idempotencyKey', '==', idempotencyKey)
      .limit(1)
      .get();
    if (snap.empty) return null;
    return snap.docs[0]!.data() as VfsOperationRecord;
  }

  async saveOperation(operation: VfsOperationRecord): Promise<void> {
    await this.operationsCol().doc(operation.operationId).set(operation);
  }

  async getDeletionJobById(jobId: string): Promise<VfsDeletionJob | null> {
    const snap = await this.deletionJobsCol().doc(jobId).get();
    if (!snap.exists) return null;
    return snap.data() as VfsDeletionJob;
  }

  async getLatestDeletionJobForTarget(
    projectId: string,
    targetType: VfsDeletionTargetType,
    targetId: string
  ): Promise<VfsDeletionJob | null> {
    const snap = await this.deletionJobsCol()
      .where('projectId', '==', projectId)
      .where('targetType', '==', targetType)
      .where('targetId', '==', targetId)
      .get();
    if (snap.empty) return null;
    const jobs = snap.docs
      .map((doc) => doc.data() as VfsDeletionJob)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return jobs[0] ?? null;
  }

  async saveDeletionJob(job: VfsDeletionJob): Promise<void> {
    await this.deletionJobsCol().doc(job.jobId).set(job);
  }
}

export function createProductionVfsAdapters(): VfsContext | null {
  const db = getFirebaseAdminDb();
  const storage = createProductionVfsStorageAdapter();
  if (!db || !storage) return null;
  return {
    vfsStore: new FirestoreVfsDataStore(db),
    storage,
  };
}
