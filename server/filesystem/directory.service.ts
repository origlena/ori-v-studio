import type { ProjectsDataStore } from '@/server/projects/types';
import {
  DEFAULT_VFS_CONFIG,
  type VfsActor,
  type VfsConfig,
  type VfsDataStore,
  type VfsDirectoryDocument,
  type VfsDirectorySummary,
  type VfsPaginatedList,
} from './types';
import { authorizeProjectVfsAccess } from './permissions.service';
import {
  buildVirtualPathForDirectory,
  generateDirectoryId,
  validateEntryName,
} from './path-utils';
import {
  createDirectoryRequestSchema,
  findImmutableVfsFields,
  updateDirectoryRequestSchema,
} from './validation';

export type VfsDirectoryOutcome<T> =
  | ({ ok: true } & T)
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      currentVersion?: number;
    };

function resolveConfig(override?: Partial<VfsConfig>): VfsConfig {
  return { ...DEFAULT_VFS_CONFIG, ...override };
}

export function computeDirectoryDepth(
  parentDirectoryId: string | null,
  directoriesById: ReadonlyMap<string, VfsDirectoryDocument>,
  maxDepth: number
): { ok: true; depth: number } | { ok: false; code: 'CIRCULAR_DIRECTORY_HIERARCHY' | 'PATH_DEPTH_EXCEEDED'; error: string } {
  let depth = 1;
  let cursor = parentDirectoryId;
  const visited = new Set<string>();

  while (cursor) {
    if (visited.has(cursor)) {
      return {
        ok: false,
        code: 'CIRCULAR_DIRECTORY_HIERARCHY',
        error: 'Circular directory hierarchy detected.',
      };
    }
    visited.add(cursor);
    depth += 1;
    if (depth > maxDepth) {
      return {
        ok: false,
        code: 'PATH_DEPTH_EXCEEDED',
        error: `Directory nesting exceeds maximum allowed depth of ${maxDepth} levels.`,
      };
    }
    const dir = directoriesById.get(cursor);
    if (!dir) break;
    cursor = dir.parentDirectoryId;
  }

  return { ok: true, depth };
}

export function isDescendantDirectory(
  candidateTargetId: string | null,
  sourceDirectoryId: string,
  directoriesById: ReadonlyMap<string, VfsDirectoryDocument>
): boolean {
  if (!candidateTargetId) return false;
  if (candidateTargetId === sourceDirectoryId) return true;

  const visited = new Set<string>();
  let cursor: string | null = candidateTargetId;
  while (cursor) {
    if (cursor === sourceDirectoryId) return true;
    if (visited.has(cursor)) return true; // treat cycle conservatively as forbidden
    visited.add(cursor);
    cursor = directoriesById.get(cursor)?.parentDirectoryId ?? null;
  }
  return false;
}

export function collectSubtreeDirectoryIds(
  rootDirectoryId: string,
  allDirectories: readonly VfsDirectoryDocument[]
): string[] {
  const childrenByParent = new Map<string | null, VfsDirectoryDocument[]>();
  for (const dir of allDirectories) {
    const bucket = childrenByParent.get(dir.parentDirectoryId) ?? [];
    bucket.push(dir);
    childrenByParent.set(dir.parentDirectoryId, bucket);
  }

  const ordered: string[] = [];
  const visited = new Set<string>();
  const queue: string[] = [rootDirectoryId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    if (visited.has(currentId)) continue;
    visited.add(currentId);
    ordered.push(currentId);

    const children = (childrenByParent.get(currentId) ?? []).sort((a, b) =>
      a.normalizedName.localeCompare(b.normalizedName)
    );
    for (const child of children) {
      if (!visited.has(child.directoryId)) {
        queue.push(child.directoryId);
      }
    }
  }

  return ordered;
}

export function computeSubtreeHeight(
  rootDirectoryId: string,
  allDirectories: readonly VfsDirectoryDocument[]
): number {
  const childrenByParent = new Map<string, string[]>();
  for (const dir of allDirectories) {
    if (!dir.parentDirectoryId) continue;
    const list = childrenByParent.get(dir.parentDirectoryId) ?? [];
    list.push(dir.directoryId);
    childrenByParent.set(dir.parentDirectoryId, list);
  }

  const visited = new Set<string>();
  function dfs(dirId: string): number {
    if (visited.has(dirId)) return 0;
    visited.add(dirId);
    const children = childrenByParent.get(dirId) ?? [];
    let maxChild = 0;
    for (const childId of children) {
      maxChild = Math.max(maxChild, dfs(childId));
    }
    return 1 + maxChild;
  }

  return dfs(rootDirectoryId);
}

export async function createDirectory(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  rawBody: unknown,
  configOverride?: Partial<VfsConfig>
): Promise<VfsDirectoryOutcome<{ directory: VfsDirectorySummary }>> {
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

  const parsed = createDirectoryRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DIRECTORY_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid directory payload.',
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

  const parentDirectoryId = parsed.data.parentDirectoryId ?? null;
  const allDirs = await vfsStore.listDirectoriesByProject(projectId);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  if (parentDirectoryId !== null) {
    const parent = dirsById.get(parentDirectoryId);
    if (!parent || parent.projectId !== projectId) {
      return {
        ok: false,
        status: 404,
        code: 'PARENT_DIRECTORY_NOT_FOUND',
        error: 'Parent directory not found in this project.',
      };
    }

    const depthCheck = computeDirectoryDepth(parentDirectoryId, dirsById, config.maxPathDepth);
    if (!depthCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: depthCheck.code,
        error: depthCheck.error,
      };
    }
  }

  const existingDir = await vfsStore.findSiblingDirectory(
    projectId,
    parentDirectoryId,
    nameCheck.normalizedName
  );
  if (existingDir) {
    return {
      ok: false,
      status: 409,
      code: 'DUPLICATE_DIRECTORY_NAME',
      error: `A directory named "${nameCheck.name}" already exists in this location.`,
    };
  }

  const existingFile = await vfsStore.findSiblingFile(
    projectId,
    parentDirectoryId,
    nameCheck.normalizedName
  );
  if (existingFile) {
    return {
      ok: false,
      status: 409,
      code: 'NAME_COLLISION_WITH_FILE',
      error: `A file named "${nameCheck.name}" already exists in this location.`,
    };
  }

  const nowIso = new Date().toISOString();
  const directory: VfsDirectoryDocument = {
    directoryId: generateDirectoryId(),
    projectId,
    ownerUid: access.project.ownerUid,
    parentDirectoryId,
    name: nameCheck.name,
    normalizedName: nameCheck.normalizedName,
    createdAt: nowIso,
    updatedAt: nowIso,
    version: 1,
  };

  const created = await vfsStore.createDirectory(directory);
  dirsById.set(created.directoryId, created);

  return {
    ok: true,
    directory: {
      ...created,
      path: buildVirtualPathForDirectory(created.directoryId, dirsById, config.maxPathDepth),
      isEmpty: true,
      childDirectoryCount: 0,
      childFileCount: 0,
    },
  };
}

export async function getDirectory(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  directoryId: string,
  configOverride?: Partial<VfsConfig>
): Promise<VfsDirectoryOutcome<{ directory: VfsDirectorySummary }>> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const dir = await vfsStore.getDirectoryById(directoryId);
  if (!dir || dir.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'DIRECTORY_NOT_FOUND',
      error: 'Directory not found in this project.',
    };
  }

  const config = resolveConfig(configOverride);
  const [allDirs, childDirs, childFiles] = await Promise.all([
    vfsStore.listDirectoriesByProject(projectId),
    vfsStore.listChildDirectories(projectId, directoryId),
    vfsStore.listFilesInDirectory(projectId, directoryId),
  ]);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  return {
    ok: true,
    directory: {
      ...dir,
      path: buildVirtualPathForDirectory(dir.directoryId, dirsById, config.maxPathDepth),
      isEmpty: childDirs.length === 0 && childFiles.length === 0,
      childDirectoryCount: childDirs.length,
      childFileCount: childFiles.length,
    },
  };
}

export async function listDirectories(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  options?: {
    parentDirectoryId?: string | null | 'all';
    limit?: number;
    cursor?: string;
    config?: Partial<VfsConfig>;
  }
): Promise<VfsDirectoryOutcome<{ page: VfsPaginatedList<VfsDirectorySummary>; limit: number }>> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const config = resolveConfig(options?.config);
  const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
  const [allDirs, allFiles] = await Promise.all([
    vfsStore.listDirectoriesByProject(projectId),
    vfsStore.listFilesByProject(projectId),
  ]);

  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  if (
    options?.parentDirectoryId &&
    options.parentDirectoryId !== 'all' &&
    !dirsById.has(options.parentDirectoryId)
  ) {
    return {
      ok: false,
      status: 404,
      code: 'PARENT_DIRECTORY_NOT_FOUND',
      error: 'Parent directory not found in this project.',
    };
  }

  const childDirCounts = new Map<string, number>();
  for (const d of allDirs) {
    if (d.parentDirectoryId) {
      childDirCounts.set(d.parentDirectoryId, (childDirCounts.get(d.parentDirectoryId) ?? 0) + 1);
    }
  }
  const childFileCounts = new Map<string, number>();
  for (const f of allFiles) {
    if (f.directoryId) {
      childFileCounts.set(f.directoryId, (childFileCounts.get(f.directoryId) ?? 0) + 1);
    }
  }

  const filtered = allDirs
    .filter((d) => {
      if (options?.parentDirectoryId === undefined || options.parentDirectoryId === 'all') {
        return true;
      }
      return d.parentDirectoryId === options.parentDirectoryId;
    })
    .map<VfsDirectorySummary>((d) => {
      const childDirectoryCount = childDirCounts.get(d.directoryId) ?? 0;
      const childFileCount = childFileCounts.get(d.directoryId) ?? 0;
      return {
        ...d,
        path: buildVirtualPathForDirectory(d.directoryId, dirsById, config.maxPathDepth),
        isEmpty: childDirectoryCount === 0 && childFileCount === 0,
        childDirectoryCount,
        childFileCount,
      };
    })
    .sort((a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()));

  let startIndex = 0;
  if (options?.cursor) {
    const idx = filtered.findIndex((item) => item.directoryId === options.cursor);
    if (idx >= 0) startIndex = idx + 1;
  }

  const slice = filtered.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + limit < filtered.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1]!.directoryId : null;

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

export async function updateDirectory(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  directoryId: string,
  rawBody: unknown,
  configOverride?: Partial<VfsConfig>
): Promise<VfsDirectoryOutcome<{ directory: VfsDirectorySummary }>> {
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

  const parsed = updateDirectoryRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DIRECTORY_UPDATE',
      error: parsed.error.issues[0]?.message ?? 'Invalid directory update payload.',
    };
  }

  const existing = await vfsStore.getDirectoryById(directoryId);
  if (!existing || existing.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'DIRECTORY_NOT_FOUND',
      error: 'Directory not found in this project.',
    };
  }

  const config = resolveConfig(configOverride);
  const allDirs = await vfsStore.listDirectoriesByProject(projectId);
  const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

  let nextName = existing.name;
  let nextNormalized = existing.normalizedName;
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
    nextName = nameCheck.name;
    nextNormalized = nameCheck.normalizedName;
  }

  const nextParentId =
    parsed.data.parentDirectoryId !== undefined
      ? parsed.data.parentDirectoryId
      : existing.parentDirectoryId;

  if (nextParentId !== null) {
    const parent = dirsById.get(nextParentId);
    if (!parent || parent.projectId !== projectId) {
      return {
        ok: false,
        status: 404,
        code: 'PARENT_DIRECTORY_NOT_FOUND',
        error: 'Target parent directory not found in this project.',
      };
    }

    if (isDescendantDirectory(nextParentId, directoryId, dirsById)) {
      return {
        ok: false,
        status: 409,
        code: 'CIRCULAR_DIRECTORY_MOVE',
        error: 'Cannot move a directory into itself or one of its descendants.',
      };
    }

    const parentDepth = computeDirectoryDepth(nextParentId, dirsById, config.maxPathDepth);
    if (!parentDepth.ok) {
      return {
        ok: false,
        status: 400,
        code: parentDepth.code,
        error: parentDepth.error,
      };
    }
    const subtreeHeight = computeSubtreeHeight(directoryId, allDirs);
    if (parentDepth.depth - 1 + subtreeHeight > config.maxPathDepth) {
      return {
        ok: false,
        status: 400,
        code: 'PATH_DEPTH_EXCEEDED',
        error: `Moving this directory would exceed the maximum depth of ${config.maxPathDepth} levels.`,
      };
    }
  }

  const locationChanged = nextParentId !== existing.parentDirectoryId;
  const nameChanged = nextNormalized !== existing.normalizedName;
  if (locationChanged || nameChanged) {
    const siblingDir = await vfsStore.findSiblingDirectory(
      projectId,
      nextParentId,
      nextNormalized
    );
    if (siblingDir && siblingDir.directoryId !== directoryId) {
      return {
        ok: false,
        status: 409,
        code: 'DUPLICATE_DIRECTORY_NAME',
        error: `A directory named "${nextName}" already exists in the target location.`,
      };
    }

    const siblingFile = await vfsStore.findSiblingFile(
      projectId,
      nextParentId,
      nextNormalized
    );
    if (siblingFile) {
      return {
        ok: false,
        status: 409,
        code: 'NAME_COLLISION_WITH_FILE',
        error: `A file named "${nextName}" already exists in the target location.`,
      };
    }
  }

  const updateRes = await vfsStore.updateDirectoryTransactional({
    directoryId,
    patch: {
      ...(parsed.data.name !== undefined
        ? { name: nextName, normalizedName: nextNormalized }
        : {}),
      ...(parsed.data.parentDirectoryId !== undefined
        ? { parentDirectoryId: nextParentId }
        : {}),
    },
    expectedVersion: parsed.data.expectedVersion,
  });

  if (!updateRes.ok) {
    return {
      ok: false,
      status: updateRes.code === 'VERSION_CONFLICT' ? 409 : 404,
      code:
        updateRes.code === 'VERSION_CONFLICT'
          ? 'DIRECTORY_VERSION_CONFLICT'
          : 'DIRECTORY_NOT_FOUND',
      error: updateRes.message,
      currentVersion: updateRes.currentVersion,
    };
  }

  dirsById.set(updateRes.directory.directoryId, updateRes.directory);
  const [childDirs, childFiles] = await Promise.all([
    vfsStore.listChildDirectories(projectId, directoryId),
    vfsStore.listFilesInDirectory(projectId, directoryId),
  ]);

  return {
    ok: true,
    directory: {
      ...updateRes.directory,
      path: buildVirtualPathForDirectory(
        updateRes.directory.directoryId,
        dirsById,
        config.maxPathDepth
      ),
      isEmpty: childDirs.length === 0 && childFiles.length === 0,
      childDirectoryCount: childDirs.length,
      childFileCount: childFiles.length,
    },
  };
}
