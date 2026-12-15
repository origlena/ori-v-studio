import type { ProjectsDataStore } from '@/server/projects/types';
import {
  DEFAULT_VFS_CONFIG,
  type VfsActor,
  type VfsConfig,
  type VfsContentStorageAdapter,
  type VfsDataStore,
  type VfsDirectoryDocument,
  type VfsFileDocument,
  type VfsOperationRecord,
} from './types';
import { authorizeProjectVfsAccess } from './permissions.service';
import {
  collectSubtreeDirectoryIds,
  computeDirectoryDepth,
  computeSubtreeHeight,
  updateDirectory,
} from './directory.service';
import { updateFileMetadata } from './file.service';
import {
  assertSafeVfsStorageKey,
  buildVfsStorageKey,
  computeSha256Hex,
  generateContentRevisionId,
  generateDirectoryId,
  generateFileId,
  generateVfsOperationId,
  validateEntryName,
} from './path-utils';
import {
  findImmutableVfsFields,
  vfsCopyRequestSchema,
  vfsMoveRequestSchema,
} from './validation';

export type VfsCopyOutcome =
  | {
      ok: true;
      operation: VfsOperationRecord;
      idempotentReplay: boolean;
      copiedRootId: string | null;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 413 | 500;
      code: string;
      error: string;
      operation?: VfsOperationRecord;
    };

export type VfsMoveOutcome =
  | {
      ok: true;
      kind: 'file' | 'directory';
      movedId: string;
      path: string;
      version: number;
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

async function copySingleFilePayload(input: {
  vfsStore: VfsDataStore;
  storage: VfsContentStorageAdapter;
  sourceFile: VfsFileDocument;
  targetProjectId: string;
  targetOwnerUid: string;
  targetDirectoryId: string | null;
  targetName: string;
  targetNormalizedName: string;
  config: VfsConfig;
}): Promise<
  | { ok: true; copiedFile: VfsFileDocument; verifiedHash: string }
  | { ok: false; code: string; status: 404 | 409 | 413 | 500; error: string }
> {
  const {
    vfsStore,
    storage,
    sourceFile,
    targetProjectId,
    targetOwnerUid,
    targetDirectoryId,
    targetName,
    targetNormalizedName,
    config,
  } = input;

  assertSafeVfsStorageKey(sourceFile.storageKey, sourceFile.projectId);

  const [siblingFile, siblingDir] = await Promise.all([
    vfsStore.findSiblingFile(targetProjectId, targetDirectoryId, targetNormalizedName),
    vfsStore.findSiblingDirectory(targetProjectId, targetDirectoryId, targetNormalizedName),
  ]);
  if (siblingFile) {
    return {
      ok: false,
      status: 409,
      code: 'DUPLICATE_FILE_NAME',
      error: `A file named "${targetName}" already exists in the target directory.`,
    };
  }
  if (siblingDir) {
    return {
      ok: false,
      status: 409,
      code: 'NAME_COLLISION_WITH_DIRECTORY',
      error: `A directory named "${targetName}" already exists in the target location.`,
    };
  }

  const stored = await storage.getObject({
    projectId: sourceFile.projectId,
    storageKey: sourceFile.storageKey,
  });
  if (!stored) {
    return {
      ok: false,
      status: 404,
      code: 'SOURCE_CONTENT_MISSING',
      error: `Source file content for "${sourceFile.name}" was not found in storage.`,
    };
  }

  const sourceActualHash = computeSha256Hex(stored.content);
  if (sourceActualHash !== sourceFile.contentHash) {
    return {
      ok: false,
      status: 500,
      code: 'SOURCE_INTEGRITY_MISMATCH',
      error: `Source file "${sourceFile.name}" failed SHA-256 verification before copy.`,
    };
  }

  const currentTargetBytes = await vfsStore.getProjectTotalBytes(targetProjectId);
  if (currentTargetBytes + stored.content.byteLength > config.maxProjectQuotaBytes) {
    return {
      ok: false,
      status: 413,
      code: 'PROJECT_STORAGE_QUOTA_EXCEEDED',
      error: `Copying "${sourceFile.name}" would exceed target project storage quota (${config.maxProjectQuotaBytes} bytes).`,
    };
  }

  const newFileId = generateFileId();
  const newContentRevisionId = generateContentRevisionId();
  const newStorageKey = buildVfsStorageKey(targetProjectId, newFileId, newContentRevisionId);

  // Copy bytes into an independent Buffer and persist to an independent storageKey
  const independentCopy = Buffer.from(stored.content);
  const copiedHash = computeSha256Hex(independentCopy);
  if (copiedHash !== sourceActualHash) {
    return {
      ok: false,
      status: 500,
      code: 'COPY_HASH_VERIFICATION_FAILED',
      error: `Copied file "${sourceFile.name}" failed SHA-256 verification.`,
    };
  }

  await storage.putObject({
    projectId: targetProjectId,
    storageKey: newStorageKey,
    content: independentCopy,
    mimeType: sourceFile.mimeType,
    contentHash: copiedHash,
    metadata: {
      projectId: targetProjectId,
      fileId: newFileId,
      contentRevisionId: newContentRevisionId,
      ownerUid: targetOwnerUid,
      contentHash: copiedHash,
      copiedFromProjectId: sourceFile.projectId,
      copiedFromFileId: sourceFile.fileId,
    },
  });

  // Read-back hash check on destination storage object to guarantee persistence integrity
  const verifyStored = await storage.getObject({
    projectId: targetProjectId,
    storageKey: newStorageKey,
  });
  if (!verifyStored || computeSha256Hex(verifyStored.content) !== copiedHash) {
    await storage.deleteObject({ projectId: targetProjectId, storageKey: newStorageKey }).catch(() => {});
    return {
      ok: false,
      status: 500,
      code: 'COPY_VERIFICATION_FAILED',
      error: `Target storage verification failed for "${sourceFile.name}".`,
    };
  }

  const nowIso = new Date().toISOString();
  const newFileDoc: VfsFileDocument = {
    fileId: newFileId,
    projectId: targetProjectId,
    ownerUid: targetOwnerUid,
    directoryId: targetDirectoryId,
    name: targetName,
    normalizedName: targetNormalizedName,
    extension: sourceFile.extension,
    category: sourceFile.category,
    mimeType: sourceFile.mimeType,
    isBinary: sourceFile.isBinary,
    size: independentCopy.byteLength,
    storageKey: newStorageKey,
    contentHash: copiedHash,
    contentEncoding: sourceFile.contentEncoding,
    contentRevisionId: newContentRevisionId,
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  try {
    const created = await vfsStore.createFile(newFileDoc);
    return { ok: true, copiedFile: created, verifiedHash: copiedHash };
  } catch (err) {
    await storage.deleteObject({ projectId: targetProjectId, storageKey: newStorageKey }).catch(() => {});
    return {
      ok: false,
      status: 500,
      code: 'COPY_METADATA_FAILED',
      error:
        err instanceof Error
          ? `Failed to create copied file metadata: ${err.message}`
          : 'Failed to create copied file metadata.',
    };
  }
}

/**
 * Copies a single file or recursively copies a directory (including all nested
 * directories and file contents) within the same project or across authorized
 * projects owned by the same actor.
 *
 * Guarantees:
 * - Independent IDs and independent storageKeys (zero shared mutable references).
 * - Full SHA-256 verification before and after copying bytes.
 * - Checkpointed in `filesystemOperations` with idempotencyKey replay & retryOperationId resume.
 */
export async function copyEntry(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: VfsActor,
  sourceProjectId: string,
  rawBody: unknown,
  configOverride?: Partial<VfsConfig>
): Promise<VfsCopyOutcome> {
  const immutable = findImmutableVfsFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = vfsCopyRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_COPY_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid copy request payload.',
    };
  }

  const targetProjectId = parsed.data.targetProjectId ?? sourceProjectId;

  // Enforce strict ownership on BOTH source and target projects so cross-project copy
  // can never exfiltrate foreign data or inject files into another user's project.
  const sourceAccess = await authorizeProjectVfsAccess(projectsStore, actor, sourceProjectId, 'READ');
  if (!sourceAccess.ok) return sourceAccess;
  if (sourceAccess.accessLevel !== 'OWNER') {
    return {
      ok: false,
      status: 403,
      code: 'PROJECT_ACCESS_DENIED',
      error: 'Forbidden: only the project owner can copy files out of this project.',
    };
  }

  const targetAccess = await authorizeProjectVfsAccess(projectsStore, actor, targetProjectId, 'WRITE');
  if (!targetAccess.ok) return targetAccess;

  const config = resolveConfig(configOverride);

  // Check retryOperationId or idempotencyKey
  let operation: VfsOperationRecord | null = null;
  if (parsed.data.retryOperationId) {
    operation = await vfsStore.getOperationById(parsed.data.retryOperationId);
    if (!operation) {
      return {
        ok: false,
        status: 404,
        code: 'OPERATION_NOT_FOUND',
        error: 'Specified copy operation was not found.',
      };
    }
    if (operation.projectId !== sourceProjectId || operation.ownerUid !== actor.uid) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_ACCESS_DENIED',
        error: 'Forbidden: operation does not belong to this project or owner.',
      };
    }
    if (operation.status === 'COMPLETED') {
      const rootId =
        parsed.data.kind === 'file'
          ? operation.copiedFileIdMap[parsed.data.sourceId] ?? null
          : operation.directoryIdMap[parsed.data.sourceId] ?? null;
      return {
        ok: true,
        operation,
        idempotentReplay: true,
        copiedRootId: rootId,
      };
    }
  } else if (parsed.data.idempotencyKey) {
    const existing = await vfsStore.findOperationByIdempotencyKey(
      sourceProjectId,
      actor.uid,
      parsed.data.idempotencyKey
    );
    if (existing) {
      if (existing.status === 'COMPLETED') {
        const rootId =
          parsed.data.kind === 'file'
            ? existing.copiedFileIdMap[parsed.data.sourceId] ?? null
            : existing.directoryIdMap[parsed.data.sourceId] ?? null;
        return {
          ok: true,
          operation: existing,
          idempotentReplay: true,
          copiedRootId: rootId,
        };
      }
      operation = existing;
    }
  }

  // Validate targetDirectoryId belongs to targetProjectId
  const targetDirectoryId = parsed.data.targetDirectoryId ?? null;
  const targetDirs = await vfsStore.listDirectoriesByProject(targetProjectId);
  const targetDirsById = new Map(targetDirs.map((d) => [d.directoryId, d]));
  if (targetDirectoryId !== null) {
    const targetDir = targetDirsById.get(targetDirectoryId);
    if (!targetDir || targetDir.projectId !== targetProjectId) {
      return {
        ok: false,
        status: 404,
        code: 'TARGET_DIRECTORY_NOT_FOUND',
        error: 'Target directory not found in the destination project.',
      };
    }
  }

  const nowIso = new Date().toISOString();

  // --- SINGLE FILE COPY ---
  if (parsed.data.kind === 'file') {
    const sourceFile = await vfsStore.getFileById(parsed.data.sourceId);
    if (!sourceFile || sourceFile.projectId !== sourceProjectId) {
      return {
        ok: false,
        status: 404,
        code: 'FILE_NOT_FOUND',
        error: 'Source file not found in this project.',
      };
    }

    const desiredRawName = parsed.data.newName ?? sourceFile.name;
    const nameCheck = validateEntryName(desiredRawName, { maxLength: config.maxSegmentLength });
    if (!nameCheck.ok) {
      return { ok: false, status: 400, code: nameCheck.code, error: nameCheck.error };
    }

    const op: VfsOperationRecord = operation
      ? {
          ...operation,
          status: 'IN_PROGRESS',
          attempts: operation.attempts + 1,
          failedItems: [],
          updatedAt: nowIso,
        }
      : {
          operationId: generateVfsOperationId(),
          projectId: sourceProjectId,
          targetProjectId,
          ownerUid: actor.uid,
          operationType: 'COPY_FILE',
          status: 'IN_PROGRESS',
          idempotencyKey: parsed.data.idempotencyKey ?? null,
          attempts: 1,
          directoryIdMap: {},
          copiedFileIdMap: {},
          verifiedFileHashes: {},
          failedItems: [],
          copiedDirectoriesCount: 0,
          copiedFilesCount: 0,
          copiedBytes: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          completedAt: null,
        };

    await vfsStore.saveOperation(op);

    try {
      const res = await copySingleFilePayload({
        vfsStore,
        storage,
        sourceFile,
        targetProjectId,
        targetOwnerUid: targetAccess.project.ownerUid,
        targetDirectoryId,
        targetName: nameCheck.name,
        targetNormalizedName: nameCheck.normalizedName,
        config,
      });

      if (!res.ok) {
        if (res.status === 409 || res.status === 413 || res.status === 404) {
          op.status = 'PARTIAL_FAILURE';
          op.failedItems = [
            {
              sourceId: sourceFile.fileId,
              kind: 'file',
              name: sourceFile.name,
              message: res.error,
              failedAt: new Date().toISOString(),
            },
          ];
          op.updatedAt = new Date().toISOString();
          await vfsStore.saveOperation(op);
          return {
            ok: false,
            status: res.status,
            code: res.code,
            error: res.error,
            operation: op,
          };
        }
        throw new Error(res.error);
      }

      op.copiedFileIdMap[sourceFile.fileId] = res.copiedFile.fileId;
      op.verifiedFileHashes[res.copiedFile.fileId] = res.verifiedHash;
      op.copiedFilesCount = 1;
      op.copiedBytes = res.copiedFile.size;
      op.status = 'COMPLETED';
      op.completedAt = new Date().toISOString();
      op.updatedAt = op.completedAt;
      await vfsStore.saveOperation(op);

      return {
        ok: true,
        operation: op,
        idempotentReplay: false,
        copiedRootId: res.copiedFile.fileId,
      };
    } catch (err) {
      op.status = 'PARTIAL_FAILURE';
      op.failedItems = [
        {
          sourceId: sourceFile.fileId,
          kind: 'file',
          name: sourceFile.name,
          message: err instanceof Error ? err.message : 'File copy failed.',
          failedAt: new Date().toISOString(),
        },
      ];
      op.updatedAt = new Date().toISOString();
      await vfsStore.saveOperation(op);
      return {
        ok: true,
        operation: op,
        idempotentReplay: false,
        copiedRootId: null,
      };
    }
  }

  // --- RECURSIVE DIRECTORY COPY ---
  const sourceDirs = await vfsStore.listDirectoriesByProject(sourceProjectId);
  const sourceDirsById = new Map(sourceDirs.map((d) => [d.directoryId, d]));
  const sourceRootDir = sourceDirsById.get(parsed.data.sourceId);

  if (!sourceRootDir || sourceRootDir.projectId !== sourceProjectId) {
    return {
      ok: false,
      status: 404,
      code: 'DIRECTORY_NOT_FOUND',
      error: 'Source directory not found in this project.',
    };
  }

  // Guard against copying a directory into itself or its own descendant in the same project
  if (targetProjectId === sourceProjectId && targetDirectoryId !== null) {
    const subtreeIds = new Set(collectSubtreeDirectoryIds(sourceRootDir.directoryId, sourceDirs));
    if (subtreeIds.has(targetDirectoryId)) {
      return {
        ok: false,
        status: 409,
        code: 'CIRCULAR_DIRECTORY_COPY',
        error: 'Cannot copy a directory into itself or one of its descendants.',
      };
    }
  }

  const desiredRootRawName = parsed.data.newName ?? sourceRootDir.name;
  const rootNameCheck = validateEntryName(desiredRootRawName, {
    maxLength: config.maxSegmentLength,
  });
  if (!rootNameCheck.ok) {
    return { ok: false, status: 400, code: rootNameCheck.code, error: rootNameCheck.error };
  }

  // Depth check at target location
  const subtreeHeight = computeSubtreeHeight(sourceRootDir.directoryId, sourceDirs);
  if (targetDirectoryId !== null) {
    const targetDepth = computeDirectoryDepth(targetDirectoryId, targetDirsById, config.maxPathDepth);
    if (!targetDepth.ok) {
      return { ok: false, status: 400, code: targetDepth.code, error: targetDepth.error };
    }
    if (targetDepth.depth - 1 + subtreeHeight > config.maxPathDepth) {
      return {
        ok: false,
        status: 400,
        code: 'PATH_DEPTH_EXCEEDED',
        error: `Copying this directory would exceed the maximum depth of ${config.maxPathDepth} levels.`,
      };
    }
  }

  const op: VfsOperationRecord = operation
    ? {
        ...operation,
        status: 'IN_PROGRESS',
        attempts: operation.attempts + 1,
        failedItems: [],
        updatedAt: nowIso,
      }
    : {
        operationId: generateVfsOperationId(),
        projectId: sourceProjectId,
        targetProjectId,
        ownerUid: actor.uid,
        operationType: 'COPY_DIRECTORY',
        status: 'IN_PROGRESS',
        idempotencyKey: parsed.data.idempotencyKey ?? null,
        attempts: 1,
        directoryIdMap: {},
        copiedFileIdMap: {},
        verifiedFileHashes: {},
        failedItems: [],
        copiedDirectoriesCount: 0,
        copiedFilesCount: 0,
        copiedBytes: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

  // Validate root collision only if root hasn't already been created in an earlier attempt
  if (!op.directoryIdMap[sourceRootDir.directoryId]) {
    const [existingDir, existingFile] = await Promise.all([
      vfsStore.findSiblingDirectory(targetProjectId, targetDirectoryId, rootNameCheck.normalizedName),
      vfsStore.findSiblingFile(targetProjectId, targetDirectoryId, rootNameCheck.normalizedName),
    ]);
    if (existingDir) {
      return {
        ok: false,
        status: 409,
        code: 'DUPLICATE_DIRECTORY_NAME',
        error: `A directory named "${rootNameCheck.name}" already exists in the target location.`,
      };
    }
    if (existingFile) {
      return {
        ok: false,
        status: 409,
        code: 'NAME_COLLISION_WITH_FILE',
        error: `A file named "${rootNameCheck.name}" already exists in the target location.`,
      };
    }
  }

  await vfsStore.saveOperation(op);

  const subtreeDirIds = collectSubtreeDirectoryIds(sourceRootDir.directoryId, sourceDirs);
  const subtreeDirSet = new Set(subtreeDirIds);
  const sourceFiles = (await vfsStore.listFilesByProject(sourceProjectId)).filter(
    (f) => f.directoryId !== null && subtreeDirSet.has(f.directoryId)
  );

  // 1. Copy directories top-down (BFS order guarantees parent exists before child)
  for (const srcDirId of subtreeDirIds) {
    if (op.directoryIdMap[srcDirId]) continue;
    const srcDir = sourceDirsById.get(srcDirId);
    if (!srcDir) continue;

    const isRoot = srcDirId === sourceRootDir.directoryId;
    const mappedParentId = isRoot
      ? targetDirectoryId
      : srcDir.parentDirectoryId
        ? op.directoryIdMap[srcDir.parentDirectoryId] ?? null
        : null;

    const newDirId = generateDirectoryId();
    const ts = new Date().toISOString();
    const newDir: VfsDirectoryDocument = {
      directoryId: newDirId,
      projectId: targetProjectId,
      ownerUid: targetAccess.project.ownerUid,
      parentDirectoryId: mappedParentId,
      name: isRoot ? rootNameCheck.name : srcDir.name,
      normalizedName: isRoot ? rootNameCheck.normalizedName : srcDir.normalizedName,
      createdAt: ts,
      updatedAt: ts,
      version: 1,
    };

    try {
      await vfsStore.createDirectory(newDir);
      op.directoryIdMap[srcDirId] = newDirId;
      op.copiedDirectoriesCount += 1;
      op.updatedAt = new Date().toISOString();
      await vfsStore.saveOperation(op);
    } catch (err) {
      op.failedItems.push({
        sourceId: srcDirId,
        kind: 'directory',
        name: srcDir.name,
        message: err instanceof Error ? err.message : 'Failed to create target directory.',
        failedAt: new Date().toISOString(),
      });
      op.status = 'PARTIAL_FAILURE';
      op.updatedAt = new Date().toISOString();
      await vfsStore.saveOperation(op);
      return {
        ok: true,
        operation: op,
        idempotentReplay: false,
        copiedRootId: op.directoryIdMap[sourceRootDir.directoryId] ?? null,
      };
    }
  }

  // 2. Copy files inside copied directories with SHA-256 verification
  for (const srcFile of sourceFiles) {
    if (op.copiedFileIdMap[srcFile.fileId]) continue;
    const mappedDirId = srcFile.directoryId ? op.directoryIdMap[srcFile.directoryId] ?? null : null;

    try {
      const res = await copySingleFilePayload({
        vfsStore,
        storage,
        sourceFile: srcFile,
        targetProjectId,
        targetOwnerUid: targetAccess.project.ownerUid,
        targetDirectoryId: mappedDirId,
        targetName: srcFile.name,
        targetNormalizedName: srcFile.normalizedName,
        config,
      });

      if (!res.ok) {
        op.failedItems.push({
          sourceId: srcFile.fileId,
          kind: 'file',
          name: srcFile.name,
          message: res.error,
          failedAt: new Date().toISOString(),
        });
        continue;
      }

      op.copiedFileIdMap[srcFile.fileId] = res.copiedFile.fileId;
      op.verifiedFileHashes[res.copiedFile.fileId] = res.verifiedHash;
      op.copiedFilesCount += 1;
      op.copiedBytes += res.copiedFile.size;
      op.updatedAt = new Date().toISOString();
      await vfsStore.saveOperation(op);
    } catch (err) {
      op.failedItems.push({
        sourceId: srcFile.fileId,
        kind: 'file',
        name: srcFile.name,
        message: err instanceof Error ? err.message : 'Unexpected file copy failure.',
        failedAt: new Date().toISOString(),
      });
    }
  }

  if (op.failedItems.length > 0) {
    op.status = 'PARTIAL_FAILURE';
    op.updatedAt = new Date().toISOString();
    await vfsStore.saveOperation(op);
  } else {
    op.status = 'COMPLETED';
    op.completedAt = new Date().toISOString();
    op.updatedAt = op.completedAt;
    await vfsStore.saveOperation(op);
  }

  return {
    ok: true,
    operation: op,
    idempotentReplay: false,
    copiedRootId: op.directoryIdMap[sourceRootDir.directoryId] ?? null,
  };
}

/**
 * Module H helper: Deep-copies an entire source project's VFS hierarchy and
 * file contents into a newly created duplicate or forked project with full
 * SHA-256 hash verification and checkpointed partial-failure recovery.
 */
export async function copyProjectFilesystem(
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  input: {
    sourceProjectId: string;
    targetProjectId: string;
    targetOwnerUid: string;
    idempotencyKey?: string | null;
    retryOperationId?: string;
    config?: Partial<VfsConfig>;
  }
): Promise<{
  ok: true;
  hasVfsData: boolean;
  operation: VfsOperationRecord | null;
  copiedDirectoriesCount: number;
  copiedFilesCount: number;
  copiedBytes: number;
  verifiedFileHashes: boolean;
} | {
  ok: false;
  code: string;
  error: string;
  operation: VfsOperationRecord;
}> {
  const config = resolveConfig(input.config);
  const [sourceDirs, sourceFiles] = await Promise.all([
    vfsStore.listDirectoriesByProject(input.sourceProjectId),
    vfsStore.listFilesByProject(input.sourceProjectId),
  ]);

  if (sourceDirs.length === 0 && sourceFiles.length === 0) {
    return {
      ok: true,
      hasVfsData: false,
      operation: null,
      copiedDirectoriesCount: 0,
      copiedFilesCount: 0,
      copiedBytes: 0,
      verifiedFileHashes: true,
    };
  }

  const nowIso = new Date().toISOString();
  let op: VfsOperationRecord | null = null;
  if (input.retryOperationId) {
    op = await vfsStore.getOperationById(input.retryOperationId);
  } else if (input.idempotencyKey) {
    op = await vfsStore.findOperationByIdempotencyKey(
      input.sourceProjectId,
      input.targetOwnerUid,
      input.idempotencyKey
    );
  }

  if (op && op.status === 'COMPLETED') {
    return {
      ok: true,
      hasVfsData: true,
      operation: op,
      copiedDirectoriesCount: op.copiedDirectoriesCount,
      copiedFilesCount: op.copiedFilesCount,
      copiedBytes: op.copiedBytes,
      verifiedFileHashes:
        Object.keys(op.verifiedFileHashes).length === op.copiedFilesCount,
    };
  }

  op = op
    ? {
        ...op,
        status: 'IN_PROGRESS',
        attempts: op.attempts + 1,
        failedItems: [],
        updatedAt: nowIso,
      }
    : {
        operationId: generateVfsOperationId(),
        projectId: input.sourceProjectId,
        targetProjectId: input.targetProjectId,
        ownerUid: input.targetOwnerUid,
        operationType: 'COPY_PROJECT_VFS',
        status: 'IN_PROGRESS',
        idempotencyKey: input.idempotencyKey ?? null,
        attempts: 1,
        directoryIdMap: {},
        copiedFileIdMap: {},
        verifiedFileHashes: {},
        failedItems: [],
        copiedDirectoriesCount: 0,
        copiedFilesCount: 0,
        copiedBytes: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };

  await vfsStore.saveOperation(op);

  // Order directories topologically (roots first, then children BFS)
  const childrenByParent = new Map<string | null, VfsDirectoryDocument[]>();
  for (const dir of sourceDirs) {
    const bucket = childrenByParent.get(dir.parentDirectoryId) ?? [];
    bucket.push(dir);
    childrenByParent.set(dir.parentDirectoryId, bucket);
  }
  const orderedDirs: VfsDirectoryDocument[] = [];
  const visited = new Set<string>();
  const queue: VfsDirectoryDocument[] = [
    ...(childrenByParent.get(null) ?? []).sort((a, b) =>
      a.normalizedName.localeCompare(b.normalizedName)
    ),
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.directoryId)) continue;
    visited.add(current.directoryId);
    orderedDirs.push(current);
    const children = (childrenByParent.get(current.directoryId) ?? []).sort((a, b) =>
      a.normalizedName.localeCompare(b.normalizedName)
    );
    for (const child of children) {
      if (!visited.has(child.directoryId)) queue.push(child);
    }
  }

  // Copy directories
  for (const srcDir of orderedDirs) {
    if (op.directoryIdMap[srcDir.directoryId]) continue;
    const mappedParentId = srcDir.parentDirectoryId
      ? op.directoryIdMap[srcDir.parentDirectoryId] ?? null
      : null;

    const newDirId = generateDirectoryId();
    const ts = new Date().toISOString();
    try {
      await vfsStore.createDirectory({
        directoryId: newDirId,
        projectId: input.targetProjectId,
        ownerUid: input.targetOwnerUid,
        parentDirectoryId: mappedParentId,
        name: srcDir.name,
        normalizedName: srcDir.normalizedName,
        createdAt: ts,
        updatedAt: ts,
        version: 1,
      });
      op.directoryIdMap[srcDir.directoryId] = newDirId;
      op.copiedDirectoriesCount += 1;
      op.updatedAt = new Date().toISOString();
      await vfsStore.saveOperation(op);
    } catch (err) {
      op.failedItems.push({
        sourceId: srcDir.directoryId,
        kind: 'directory',
        name: srcDir.name,
        message: err instanceof Error ? err.message : 'Failed to copy directory.',
        failedAt: new Date().toISOString(),
      });
      op.status = 'PARTIAL_FAILURE';
      op.updatedAt = new Date().toISOString();
      await vfsStore.saveOperation(op);
      return {
        ok: false,
        code: 'VFS_PROJECT_COPY_PARTIAL_FAILURE',
        error: `Directory copy failed for "${srcDir.name}". Operation ${op.operationId} may be safely retried.`,
        operation: op,
      };
    }
  }

  // Copy all files + verify SHA-256 hashes
  for (const srcFile of sourceFiles) {
    if (op.copiedFileIdMap[srcFile.fileId]) continue;
    const mappedDirId = srcFile.directoryId
      ? op.directoryIdMap[srcFile.directoryId] ?? null
      : null;

    try {
      const res = await copySingleFilePayload({
        vfsStore,
        storage,
        sourceFile: srcFile,
        targetProjectId: input.targetProjectId,
        targetOwnerUid: input.targetOwnerUid,
        targetDirectoryId: mappedDirId,
        targetName: srcFile.name,
        targetNormalizedName: srcFile.normalizedName,
        config,
      });

      if (!res.ok) {
        op.failedItems.push({
          sourceId: srcFile.fileId,
          kind: 'file',
          name: srcFile.name,
          message: res.error,
          failedAt: new Date().toISOString(),
        });
        continue;
      }

      op.copiedFileIdMap[srcFile.fileId] = res.copiedFile.fileId;
      op.verifiedFileHashes[res.copiedFile.fileId] = res.verifiedHash;
      op.copiedFilesCount += 1;
      op.copiedBytes += res.copiedFile.size;
      op.updatedAt = new Date().toISOString();
      await vfsStore.saveOperation(op);
    } catch (err) {
      op.failedItems.push({
        sourceId: srcFile.fileId,
        kind: 'file',
        name: srcFile.name,
        message: err instanceof Error ? err.message : 'Unexpected file copy error.',
        failedAt: new Date().toISOString(),
      });
    }
  }

  if (op.failedItems.length > 0) {
    op.status = 'PARTIAL_FAILURE';
    op.updatedAt = new Date().toISOString();
    await vfsStore.saveOperation(op);
    return {
      ok: false,
      code: 'VFS_PROJECT_COPY_PARTIAL_FAILURE',
      error: `Failed to copy ${op.failedItems.length} VFS item(s). Operation ${op.operationId} can be safely retried.`,
      operation: op,
    };
  }

  op.status = 'COMPLETED';
  op.completedAt = new Date().toISOString();
  op.updatedAt = op.completedAt;
  await vfsStore.saveOperation(op);

  return {
    ok: true,
    hasVfsData: true,
    operation: op,
    copiedDirectoriesCount: op.copiedDirectoriesCount,
    copiedFilesCount: op.copiedFilesCount,
    copiedBytes: op.copiedBytes,
    verifiedFileHashes:
      Object.keys(op.verifiedFileHashes).length === op.copiedFilesCount,
  };
}

/**
 * Safe move operation for a file or directory within the same project.
 * Reuses directory/file update services with full cycle and collision protection.
 */
export async function moveEntry(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  rawBody: unknown,
  configOverride?: Partial<VfsConfig>
): Promise<VfsMoveOutcome> {
  const immutable = findImmutableVfsFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = vfsMoveRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_MOVE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid move payload.',
    };
  }

  if (parsed.data.kind === 'file') {
    const res = await updateFileMetadata(
      projectsStore,
      vfsStore,
      actor,
      projectId,
      parsed.data.sourceId,
      {
        directoryId: parsed.data.targetDirectoryId,
        ...(parsed.data.newName !== undefined ? { name: parsed.data.newName } : {}),
        ...(parsed.data.expectedVersion !== undefined
          ? { expectedVersion: parsed.data.expectedVersion }
          : {}),
      },
      configOverride
    );
    if (!res.ok) return res;
    return {
      ok: true,
      kind: 'file',
      movedId: res.file.fileId,
      path: res.file.path,
      version: res.file.version,
    };
  }

  const res = await updateDirectory(
    projectsStore,
    vfsStore,
    actor,
    projectId,
    parsed.data.sourceId,
    {
      parentDirectoryId: parsed.data.targetDirectoryId,
      ...(parsed.data.newName !== undefined ? { name: parsed.data.newName } : {}),
      ...(parsed.data.expectedVersion !== undefined
        ? { expectedVersion: parsed.data.expectedVersion }
        : {}),
    },
    configOverride
  );
  if (!res.ok) return res;
  return {
    ok: true,
    kind: 'directory',
    movedId: res.directory.directoryId,
    path: res.directory.path,
    version: res.directory.version,
  };
}

export async function getFilesystemOperation(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  operationId: string
): Promise<
  | { ok: true; operation: VfsOperationRecord }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string }
> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const operation = await vfsStore.getOperationById(operationId);
  if (
    !operation ||
    (operation.projectId !== projectId && operation.targetProjectId !== projectId)
  ) {
    return {
      ok: false,
      status: 404,
      code: 'OPERATION_NOT_FOUND',
      error: 'Filesystem operation not found in this project.',
    };
  }

  return { ok: true, operation };
}
