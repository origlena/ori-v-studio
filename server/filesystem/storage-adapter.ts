import {
  getFirebaseAdminStorage,
  type FirebaseAdminBucket,
} from '@/lib/firebase/admin';
import type { VfsContentStorageAdapter } from './types';
import { assertSafeVfsStorageKey } from './path-utils';

/**
 * Production Firebase Storage adapter for Virtual File System file contents.
 * Strictly confines all reads, writes, listings, and deletions to
 * `projects/{projectId}/vfs/{fileId}/{contentRevisionId}`.
 */
export class FirebaseAdminVfsStorageAdapter implements VfsContentStorageAdapter {
  constructor(private readonly bucket: FirebaseAdminBucket) {}

  async putObject(input: {
    projectId: string;
    storageKey: string;
    content: Buffer;
    mimeType: string;
    contentHash: string;
    metadata?: Record<string, string>;
  }): Promise<{ bytesWritten: number; storageKey: string }> {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    const fileRef = this.bucket.file(input.storageKey);
    await fileRef.save(input.content, {
      resumable: false,
      contentType: input.mimeType,
      metadata: {
        cacheControl: 'private, no-store, max-age=0',
        metadata: {
          projectId: input.projectId,
          contentHash: input.contentHash,
          ...(input.metadata ?? {}),
        },
      },
    });
    return {
      bytesWritten: input.content.byteLength,
      storageKey: input.storageKey,
    };
  }

  async getObject(input: {
    projectId: string;
    storageKey: string;
  }): Promise<{ content: Buffer; mimeType?: string } | null> {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    const fileRef = this.bucket.file(input.storageKey);
    const [exists] = await fileRef.exists();
    if (!exists) return null;

    const [content] = await fileRef.download();
    const [meta] = await fileRef.getMetadata().catch(() => [undefined]);
    return {
      content,
      mimeType: typeof meta?.contentType === 'string' ? meta.contentType : undefined,
    };
  }

  async deleteObject(input: {
    projectId: string;
    storageKey: string;
  }): Promise<{ deleted: boolean }> {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    const fileRef = this.bucket.file(input.storageKey);
    const [exists] = await fileRef.exists();
    if (!exists) return { deleted: false };
    await fileRef.delete({ ignoreNotFound: true });
    return { deleted: true };
  }

  async objectExists(input: {
    projectId: string;
    storageKey: string;
  }): Promise<boolean> {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    const fileRef = this.bucket.file(input.storageKey);
    const [exists] = await fileRef.exists();
    return Boolean(exists);
  }

  async listProjectObjectKeys(projectId: string): Promise<string[]> {
    const prefix = `projects/${projectId}/vfs/`;
    const [files] = await this.bucket.getFiles({ prefix });
    return files
      .map((f) => f.name)
      .filter((name) => {
        try {
          assertSafeVfsStorageKey(name, projectId);
          return true;
        } catch {
          return false;
        }
      });
  }

  async getSignedDownloadUrl(input: {
    projectId: string;
    storageKey: string;
    expiresInSeconds?: number;
  }): Promise<string | null> {
    assertSafeVfsStorageKey(input.storageKey, input.projectId);
    const ttlSec = Math.min(Math.max(input.expiresInSeconds ?? 300, 30), 900);
    const fileRef = this.bucket.file(input.storageKey);
    const [url] = await fileRef.getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + ttlSec * 1000,
    });
    return url;
  }
}

export function createProductionVfsStorageAdapter(): VfsContentStorageAdapter | null {
  const bucket = getFirebaseAdminStorage();
  if (!bucket) return null;
  return new FirebaseAdminVfsStorageAdapter(bucket);
}
