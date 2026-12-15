import type { ProjectsDataStore } from '@/server/projects/types';
import {
  DEFAULT_VFS_CONFIG,
  type VfsActor,
  type VfsConfig,
  type VfsContentEncoding,
  type VfsContentStorageAdapter,
  type VfsDataStore,
  type VfsFileSummary,
} from './types';
import { authorizeProjectVfsAccess } from './permissions.service';
import {
  assertSafeVfsStorageKey,
  buildVfsStorageKey,
  buildVirtualPathForFile,
  computeSha256Hex,
  generateContentRevisionId,
} from './path-utils';
import {
  decodeFileContentPayload,
  findImmutableVfsFields,
  updateFileContentRequestSchema,
} from './validation';

export type VfsContentReadOutcome =
  | {
      ok: true;
      file: VfsFileSummary;
      content: string;
      contentEncoding: VfsContentEncoding;
      contentHash: string;
      integrityVerified: true;
      signedDownloadUrl: string | null;
    }
  | {
      ok: false;
      status: 403 | 404 | 409 | 500;
      code: string;
      error: string;
    };

export type VfsContentWriteOutcome =
  | {
      ok: true;
      file: VfsFileSummary;
      previousVersion: number;
      contentHash: string;
      size: number;
      cleanedUpSupersededKey: boolean;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 413 | 500;
      code: string;
      error: string;
      currentVersion?: number;
    };

function resolveConfig(override?: Partial<VfsConfig>): VfsConfig {
  return { ...DEFAULT_VFS_CONFIG, ...override };
}

/**
 * Reads a file's persisted content from Firebase Storage (via adapter),
 * verifies project storage confinement, and validates its SHA-256 hash against
 * the authoritative Firestore metadata.
 */
export async function readFileContent(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: VfsActor,
  projectId: string,
  fileId: string,
  options?: { includeSignedUrl?: boolean; config?: Partial<VfsConfig> }
): Promise<VfsContentReadOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const file = await vfsStore.getFileById(fileId);
  if (!file || file.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: 'File not found in this project.',
    };
  }

  try {
    assertSafeVfsStorageKey(file.storageKey, projectId);
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: 'UNSAFE_STORAGE_KEY',
      error: err instanceof Error ? err.message : 'Unsafe storage key detected.',
    };
  }

  const stored = await storage.getObject({
    projectId,
    storageKey: file.storageKey,
  });

  if (!stored) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_CONTENT_MISSING',
      error: 'Persisted file content object was not found in storage.',
    };
  }

  const actualHash = computeSha256Hex(stored.content);
  if (actualHash !== file.contentHash) {
    return {
      ok: false,
      status: 500,
      code: 'FILE_INTEGRITY_MISMATCH',
      error: 'Stored file content failed SHA-256 integrity verification.',
    };
  }

  const config = resolveConfig(options?.config);
  const allDirs = await vfsStore.listDirectoriesByProject(projectId);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  const encodedContent = file.isBinary
    ? stored.content.toString('base64')
    : stored.content.toString('utf8');

  let signedDownloadUrl: string | null = null;
  if (options?.includeSignedUrl && storage.getSignedDownloadUrl) {
    signedDownloadUrl = await storage.getSignedDownloadUrl({
      projectId,
      storageKey: file.storageKey,
      expiresInSeconds: 300,
    });
  }

  return {
    ok: true,
    file: {
      ...file,
      path: buildVirtualPathForFile(
        file.name,
        file.directoryId,
        dirsById,
        config.maxPathDepth
      ),
    },
    content: encodedContent,
    contentEncoding: file.contentEncoding,
    contentHash: actualHash,
    integrityVerified: true,
    signedDownloadUrl,
  };
}

/**
 * Updates a file's content atomically with optimistic concurrency control
 * (`expectedVersion`), file size & project quota enforcement, SHA-256 hashing,
 * immutable content revision object keys, and reference-safe cleanup of the
 * superseded storage object.
 */
export async function updateFileContent(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: VfsActor,
  projectId: string,
  fileId: string,
  rawBody: unknown,
  configOverride?: Partial<VfsConfig>,
  isStorageKeyProtected?: (projectId: string, storageKey: string) => Promise<boolean>
): Promise<VfsContentWriteOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const immutable = findImmutableVfsFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = updateFileContentRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CONTENT_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid file content payload.',
    };
  }

  const existing = await vfsStore.getFileById(fileId);
  if (!existing || existing.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: 'File not found in this project.',
    };
  }

  if (
    parsed.data.expectedVersion !== undefined &&
    parsed.data.expectedVersion !== existing.version
  ) {
    return {
      ok: false,
      status: 409,
      code: 'FILE_VERSION_CONFLICT',
      error: `Version conflict: expected v${parsed.data.expectedVersion}, current file is v${existing.version}.`,
      currentVersion: existing.version,
    };
  }

  const decoded = decodeFileContentPayload({
    content: parsed.data.content,
    isBinary: existing.isBinary,
    encoding: parsed.data.contentEncoding,
  });
  if (!decoded.ok) {
    return {
      ok: false,
      status: 400,
      code: decoded.code,
      error: decoded.error,
    };
  }

  const config = resolveConfig(configOverride);
  const maxAllowedBytes = existing.isBinary
    ? config.maxBinaryFileBytes
    : config.maxTextFileBytes;
  if (decoded.buffer.byteLength > maxAllowedBytes) {
    return {
      ok: false,
      status: 413,
      code: 'FILE_TOO_LARGE',
      error: `File size (${decoded.buffer.byteLength} bytes) exceeds maximum allowed limit (${maxAllowedBytes} bytes).`,
    };
  }

  const currentProjectBytes = await vfsStore.getProjectTotalBytes(projectId);
  const projectedBytes = Math.max(0, currentProjectBytes - existing.size) + decoded.buffer.byteLength;
  if (projectedBytes > config.maxProjectQuotaBytes) {
    return {
      ok: false,
      status: 413,
      code: 'PROJECT_STORAGE_QUOTA_EXCEEDED',
      error: `Updating this file would exceed the project storage quota (${config.maxProjectQuotaBytes} bytes).`,
    };
  }

  const newContentRevisionId = generateContentRevisionId();
  const newStorageKey = buildVfsStorageKey(projectId, fileId, newContentRevisionId);
  const newHash = computeSha256Hex(decoded.buffer);

  await storage.putObject({
    projectId,
    storageKey: newStorageKey,
    content: decoded.buffer,
    mimeType: existing.mimeType,
    contentHash: newHash,
    metadata: {
      projectId,
      fileId,
      contentRevisionId: newContentRevisionId,
      ownerUid: existing.ownerUid,
      contentHash: newHash,
    },
  });

  const txResult = await vfsStore.updateFileContentMetadataTransactional({
    fileId,
    size: decoded.buffer.byteLength,
    storageKey: newStorageKey,
    contentHash: newHash,
    contentEncoding: decoded.encoding,
    contentRevisionId: newContentRevisionId,
    expectedVersion: parsed.data.expectedVersion,
  });

  if (!txResult.ok) {
    // Clean up newly uploaded unreferenced blob on conflict/failure
    await storage.deleteObject({ projectId, storageKey: newStorageKey }).catch(() => {});
    return {
      ok: false,
      status: txResult.code === 'VERSION_CONFLICT' ? 409 : 404,
      code:
        txResult.code === 'VERSION_CONFLICT'
          ? 'FILE_VERSION_CONFLICT'
          : 'FILE_NOT_FOUND',
      error: txResult.message,
      currentVersion: txResult.currentVersion,
    };
  }

  // Safely delete superseded storage key ONLY if neither another file nor an active snapshot references it
  let cleanedUpSupersededKey = false;
  if (txResult.previousStorageKey && txResult.previousStorageKey !== newStorageKey) {
    const [refCount, protectedBySnapshot] = await Promise.all([
      vfsStore.countFilesByStorageKey(txResult.previousStorageKey),
      isStorageKeyProtected
        ? isStorageKeyProtected(projectId, txResult.previousStorageKey)
        : Promise.resolve(false),
    ]);
    if (refCount === 0 && !protectedBySnapshot) {
      try {
        assertSafeVfsStorageKey(txResult.previousStorageKey, projectId);
        const delRes = await storage.deleteObject({
          projectId,
          storageKey: txResult.previousStorageKey,
        });
        cleanedUpSupersededKey = delRes.deleted;
      } catch {
        // Best-effort cleanup of superseded revision; orphan detector can reconcile later
      }
    }
  }

  const allDirs = await vfsStore.listDirectoriesByProject(projectId);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  return {
    ok: true,
    file: {
      ...txResult.file,
      path: buildVirtualPathForFile(
        txResult.file.name,
        txResult.file.directoryId,
        dirsById,
        config.maxPathDepth
      ),
    },
    previousVersion: existing.version,
    contentHash: newHash,
    size: decoded.buffer.byteLength,
    cleanedUpSupersededKey,
  };
}
