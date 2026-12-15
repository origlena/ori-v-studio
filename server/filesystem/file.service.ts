import type { ProjectsDataStore } from '@/server/projects/types';
import {
  DEFAULT_VFS_CONFIG,
  type VfsActor,
  type VfsConfig,
  type VfsContentStorageAdapter,
  type VfsDataStore,
  type VfsFileDocument,
  type VfsFileSummary,
  type VfsPaginatedList,
} from './types';
import { authorizeProjectVfsAccess } from './permissions.service';
import {
  buildVfsStorageKey,
  buildVirtualPathForFile,
  computeSha256Hex,
  generateContentRevisionId,
  generateFileId,
  validateEntryName,
} from './path-utils';
import {
  createFileRequestSchema,
  decodeFileContentPayload,
  findImmutableVfsFields,
  resolveFileType,
  updateFileMetadataRequestSchema,
} from './validation';

export type VfsFileOutcome<T> =
  | ({ ok: true } & T)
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

export async function createFile(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: VfsActor,
  projectId: string,
  rawBody: unknown,
  configOverride?: Partial<VfsConfig>
): Promise<VfsFileOutcome<{ file: VfsFileSummary }>> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const immutable = findImmutableVfsFields(rawBody, ['directoryId']);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = createFileRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FILE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid file payload.',
    };
  }

  const config = resolveConfig(configOverride);
  const nameCheck = validateEntryName(parsed.data.name, {
    maxLength: config.maxSegmentLength,
  });
  if (!nameCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: nameCheck.code,
      error: nameCheck.error,
    };
  }

  const typeInfo = resolveFileType(nameCheck.name, {
    requestedMimeType: parsed.data.mimeType,
    requestedIsBinary: parsed.data.isBinary,
  });
  if (!typeInfo.ok) {
    return {
      ok: false,
      status: 400,
      code: typeInfo.code,
      error: typeInfo.error,
    };
  }

  const directoryId = parsed.data.directoryId ?? null;
  const allDirs = await vfsStore.listDirectoriesByProject(projectId);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  if (directoryId !== null) {
    const parent = dirsById.get(directoryId);
    if (!parent || parent.projectId !== projectId) {
      return {
        ok: false,
        status: 404,
        code: 'DIRECTORY_NOT_FOUND',
        error: 'Target directory not found in this project.',
      };
    }
  }

  const [existingFile, existingDir] = await Promise.all([
    vfsStore.findSiblingFile(projectId, directoryId, nameCheck.normalizedName),
    vfsStore.findSiblingDirectory(projectId, directoryId, nameCheck.normalizedName),
  ]);

  if (existingFile) {
    return {
      ok: false,
      status: 409,
      code: 'DUPLICATE_FILE_NAME',
      error: `A file named "${nameCheck.name}" already exists in this directory.`,
    };
  }

  if (existingDir) {
    return {
      ok: false,
      status: 409,
      code: 'NAME_COLLISION_WITH_DIRECTORY',
      error: `A directory named "${nameCheck.name}" already exists in this location.`,
    };
  }

  const decoded = decodeFileContentPayload({
    content: parsed.data.content ?? '',
    isBinary: typeInfo.isBinary,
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

  const maxAllowedBytes = typeInfo.isBinary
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
  if (currentProjectBytes + decoded.buffer.byteLength > config.maxProjectQuotaBytes) {
    return {
      ok: false,
      status: 413,
      code: 'PROJECT_STORAGE_QUOTA_EXCEEDED',
      error: `Creating this file would exceed the project storage quota (${config.maxProjectQuotaBytes} bytes).`,
    };
  }

  const fileId = generateFileId();
  const contentRevisionId = generateContentRevisionId();
  const storageKey = buildVfsStorageKey(projectId, fileId, contentRevisionId);
  const contentHash = computeSha256Hex(decoded.buffer);
  const nowIso = new Date().toISOString();

  await storage.putObject({
    projectId,
    storageKey,
    content: decoded.buffer,
    mimeType: typeInfo.mimeType,
    contentHash,
    metadata: {
      projectId,
      fileId,
      contentRevisionId,
      ownerUid: access.project.ownerUid,
      contentHash,
    },
  });

  const fileDoc: VfsFileDocument = {
    fileId,
    projectId,
    ownerUid: access.project.ownerUid,
    directoryId,
    name: nameCheck.name,
    normalizedName: nameCheck.normalizedName,
    extension: typeInfo.extension,
    category: typeInfo.category,
    mimeType: typeInfo.mimeType,
    isBinary: typeInfo.isBinary,
    size: decoded.buffer.byteLength,
    storageKey,
    contentHash,
    contentEncoding: decoded.encoding,
    contentRevisionId,
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  try {
    const created = await vfsStore.createFile(fileDoc);
    return {
      ok: true,
      file: {
        ...created,
        path: buildVirtualPathForFile(
          created.name,
          created.directoryId,
          dirsById,
          config.maxPathDepth
        ),
      },
    };
  } catch (err) {
    // Roll back orphaned storage object if metadata creation failed
    await storage.deleteObject({ projectId, storageKey }).catch(() => {});
    return {
      ok: false,
      status: 500,
      code: 'FILE_CREATE_FAILED',
      error:
        err instanceof Error
          ? `Failed to persist file metadata: ${err.message}`
          : 'Failed to persist file metadata.',
    };
  }
}

export async function getFileMetadata(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  fileId: string,
  configOverride?: Partial<VfsConfig>
): Promise<VfsFileOutcome<{ file: VfsFileSummary }>> {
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

  const config = resolveConfig(configOverride);
  const allDirs = await vfsStore.listDirectoriesByProject(projectId);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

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
  };
}

export async function listFiles(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  options?: {
    directoryId?: string | 'root';
    search?: string;
    extension?: string;
    limit?: number;
    cursor?: string;
    config?: Partial<VfsConfig>;
  }
): Promise<VfsFileOutcome<{ page: VfsPaginatedList<VfsFileSummary>; limit: number }>> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const config = resolveConfig(options?.config);
  const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
  const [allDirs, allFiles] = await Promise.all([
    vfsStore.listDirectoriesByProject(projectId),
    vfsStore.listFilesByProject(projectId),
  ]);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  if (options?.directoryId && options.directoryId !== 'root' && !dirsById.has(options.directoryId)) {
    return {
      ok: false,
      status: 404,
      code: 'DIRECTORY_NOT_FOUND',
      error: 'Directory not found in this project.',
    };
  }

  const searchLower = options?.search?.trim().toLowerCase() ?? '';
  const extLower = options?.extension?.trim().toLowerCase().replace(/^\./, '') ?? '';

  const filtered = allFiles
    .filter((f) => {
      if (options?.directoryId === 'root' && f.directoryId !== null) return false;
      if (options?.directoryId && options.directoryId !== 'root' && f.directoryId !== options.directoryId) {
        return false;
      }
      if (extLower && f.extension !== extLower) return false;
      return true;
    })
    .map<VfsFileSummary>((f) => ({
      ...f,
      path: buildVirtualPathForFile(f.name, f.directoryId, dirsById, config.maxPathDepth),
    }))
    .filter((f) => {
      if (!searchLower) return true;
      return (
        f.name.toLowerCase().includes(searchLower) ||
        f.path.toLowerCase().includes(searchLower)
      );
    })
    .sort((a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()));

  let startIndex = 0;
  if (options?.cursor) {
    const idx = filtered.findIndex((item) => item.fileId === options.cursor);
    if (idx >= 0) startIndex = idx + 1;
  }

  const slice = filtered.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + limit < filtered.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1]!.fileId : null;

  return {
    ok: true,
    limit,
    page: {
      items: slice,
      nextCursor,
      hasMore,
      count: slice.length,
    },
  };
}

export async function updateFileMetadata(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  fileId: string,
  rawBody: unknown,
  configOverride?: Partial<VfsConfig>
): Promise<VfsFileOutcome<{ file: VfsFileSummary }>> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const immutable = findImmutableVfsFields(rawBody, ['directoryId']);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = updateFileMetadataRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FILE_UPDATE',
      error: parsed.error.issues[0]?.message ?? 'Invalid file update payload.',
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

  const config = resolveConfig(configOverride);
  const allDirs = await vfsStore.listDirectoriesByProject(projectId);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  let nextName = existing.name;
  let nextNormalized = existing.normalizedName;
  let nextTypePatch: {
    extension?: string;
    category?: VfsFileDocument['category'];
    mimeType?: string;
  } = {};

  if (parsed.data.name !== undefined) {
    const nameCheck = validateEntryName(parsed.data.name, {
      maxLength: config.maxSegmentLength,
    });
    if (!nameCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: nameCheck.code,
        error: nameCheck.error,
      };
    }

    const typeCheck = resolveFileType(nameCheck.name, {
      requestedIsBinary: existing.isBinary,
      requestedMimeType: existing.isBinary ? existing.mimeType : undefined,
    });
    if (!typeCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: typeCheck.code,
        error: typeCheck.error,
      };
    }

    nextName = nameCheck.name;
    nextNormalized = nameCheck.normalizedName;
    nextTypePatch = {
      extension: typeCheck.extension,
      category: typeCheck.category,
      mimeType: typeCheck.mimeType,
    };
  }

  const nextDirectoryId =
    parsed.data.directoryId !== undefined
      ? parsed.data.directoryId
      : existing.directoryId;

  if (nextDirectoryId !== null) {
    const targetDir = dirsById.get(nextDirectoryId);
    if (!targetDir || targetDir.projectId !== projectId) {
      return {
        ok: false,
        status: 404,
        code: 'DIRECTORY_NOT_FOUND',
        error: 'Target directory not found in this project.',
      };
    }
  }

  const locationChanged = nextDirectoryId !== existing.directoryId;
  const nameChanged = nextNormalized !== existing.normalizedName;

  if (locationChanged || nameChanged) {
    const [siblingFile, siblingDir] = await Promise.all([
      vfsStore.findSiblingFile(projectId, nextDirectoryId, nextNormalized),
      vfsStore.findSiblingDirectory(projectId, nextDirectoryId, nextNormalized),
    ]);

    if (siblingFile && siblingFile.fileId !== fileId) {
      return {
        ok: false,
        status: 409,
        code: 'DUPLICATE_FILE_NAME',
        error: `A file named "${nextName}" already exists in the target directory.`,
      };
    }

    if (siblingDir) {
      return {
        ok: false,
        status: 409,
        code: 'NAME_COLLISION_WITH_DIRECTORY',
        error: `A directory named "${nextName}" already exists in the target location.`,
      };
    }
  }

  const updateRes = await vfsStore.updateFileMetadataTransactional({
    fileId,
    patch: {
      ...(parsed.data.name !== undefined
        ? { name: nextName, normalizedName: nextNormalized, ...nextTypePatch }
        : {}),
      ...(parsed.data.directoryId !== undefined ? { directoryId: nextDirectoryId } : {}),
    },
    expectedVersion: parsed.data.expectedVersion,
  });

  if (!updateRes.ok) {
    return {
      ok: false,
      status: updateRes.code === 'VERSION_CONFLICT' ? 409 : 404,
      code:
        updateRes.code === 'VERSION_CONFLICT'
          ? 'FILE_VERSION_CONFLICT'
          : 'FILE_NOT_FOUND',
      error: updateRes.message,
      currentVersion: updateRes.currentVersion,
    };
  }

  return {
    ok: true,
    file: {
      ...updateRes.file,
      path: buildVirtualPathForFile(
        updateRes.file.name,
        updateRes.file.directoryId,
        dirsById,
        config.maxPathDepth
      ),
    },
  };
}
