import type { ProjectsDataStore } from '@/server/projects/types';
import {
  DEFAULT_VFS_CONFIG,
  type VfsActor,
  type VfsConfig,
  type VfsDataStore,
  type VfsDirectoryDocument,
  type VfsFileDocument,
  type VfsTreeDirectoryNode,
  type VfsTreeFileNode,
  type VfsTreeNode,
} from './types';
import { authorizeProjectVfsAccess } from './permissions.service';
import { buildVirtualPathForDirectory } from './path-utils';

export interface VfsTreeQueryOptions {
  directoryId?: string | null;
  maxDepth?: number;
  includeHidden?: boolean;
  limit?: number;
  cursor?: string;
  config?: Partial<VfsConfig>;
}

export type VfsTreeOutcome =
  | {
      ok: true;
      projectId: string;
      rootDirectoryId: string | null;
      nodes: VfsTreeNode[];
      pagination: {
        nextCursor: string | null;
        hasMore: boolean;
        count: number;
        limit: number;
      };
      stats: {
        totalDirectories: number;
        totalFiles: number;
        totalBytes: number;
        maxDepthApplied: number;
        truncatedBranches: number;
        cyclesDetected: number;
      };
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
    };

function isHiddenName(name: string): boolean {
  return name.startsWith('.');
}

function getNodeCursorKey(node: VfsTreeNode): string {
  return node.kind === 'directory' ? `d:${node.directoryId}` : `f:${node.fileId}`;
}

/**
 * Generates a deterministic, project-scoped file tree with:
 * - Stable ordering: directories first, then files, lexicographically by normalizedName.
 * - Configurable max depth (supporting lazy single-level listing with `maxDepth=1`).
 * - Hidden-file filtering (`includeHidden`, default true).
 * - Empty directory flagging (`isEmpty`).
 * - Top-level pagination (`limit`, `cursor`).
 * - Cycle protection via ancestor path visited set.
 */
export async function generateProjectFileTree(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: VfsActor,
  projectId: string,
  options?: VfsTreeQueryOptions
): Promise<VfsTreeOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const config: VfsConfig = { ...DEFAULT_VFS_CONFIG, ...options?.config };
  const includeHidden = options?.includeHidden !== false;
  const maxDepth = Math.min(Math.max(options?.maxDepth ?? config.maxTreeDepth, 1), config.maxPathDepth);
  const limit = Math.min(Math.max(options?.limit ?? 100, 1), 200);
  const rootDirectoryId = options?.directoryId ?? null;

  const [allDirs, allFiles] = await Promise.all([
    vfsStore.listDirectoriesByProject(projectId),
    vfsStore.listFilesByProject(projectId),
  ]);

  const dirsById = new Map<string, VfsDirectoryDocument>(
    allDirs.map((d) => [d.directoryId, d])
  );

  if (rootDirectoryId !== null && !dirsById.has(rootDirectoryId)) {
    return {
      ok: false,
      status: 404,
      code: 'DIRECTORY_NOT_FOUND',
      error: 'Root directory for tree query not found in this project.',
    };
  }

  const dirsByParent = new Map<string | null, VfsDirectoryDocument[]>();
  for (const dir of allDirs) {
    const list = dirsByParent.get(dir.parentDirectoryId) ?? [];
    list.push(dir);
    dirsByParent.set(dir.parentDirectoryId, list);
  }
  for (const list of dirsByParent.values()) {
    list.sort((a, b) => a.normalizedName.localeCompare(b.normalizedName));
  }

  const filesByDir = new Map<string | null, VfsFileDocument[]>();
  for (const file of allFiles) {
    const list = filesByDir.get(file.directoryId) ?? [];
    list.push(file);
    filesByDir.set(file.directoryId, list);
  }
  for (const list of filesByDir.values()) {
    list.sort((a, b) => a.normalizedName.localeCompare(b.normalizedName));
  }

  let truncatedBranches = 0;
  let cyclesDetected = 0;

  function buildChildrenForParent(
    parentId: string | null,
    parentPath: string,
    depth: number,
    ancestors: Set<string>
  ): VfsTreeNode[] {
    const childDirs = (dirsByParent.get(parentId) ?? []).filter(
      (d) => includeHidden || !isHiddenName(d.name)
    );
    const childFiles = (filesByDir.get(parentId) ?? []).filter(
      (f) => includeHidden || !isHiddenName(f.name)
    );

    const nodes: VfsTreeNode[] = [];

    for (const dir of childDirs) {
      const dirPath = parentPath ? `${parentPath}/${dir.name}` : dir.name;
      const rawChildDirs = dirsByParent.get(dir.directoryId) ?? [];
      const rawChildFiles = filesByDir.get(dir.directoryId) ?? [];
      const isEmpty = rawChildDirs.length === 0 && rawChildFiles.length === 0;

      if (ancestors.has(dir.directoryId)) {
        cyclesDetected += 1;
        const cycleNode: VfsTreeDirectoryNode = {
          kind: 'directory',
          directoryId: dir.directoryId,
          parentDirectoryId: dir.parentDirectoryId,
          name: dir.name,
          path: dirPath,
          isEmpty,
          isHidden: isHiddenName(dir.name),
          depth,
          version: dir.version,
          updatedAt: dir.updatedAt,
          cycleDetected: true,
          children: [],
        };
        nodes.push(cycleNode);
        continue;
      }

      if (depth >= maxDepth) {
        if (!isEmpty) {
          truncatedBranches += 1;
        }
        const leafDirNode: VfsTreeDirectoryNode = {
          kind: 'directory',
          directoryId: dir.directoryId,
          parentDirectoryId: dir.parentDirectoryId,
          name: dir.name,
          path: dirPath,
          isEmpty,
          isHidden: isHiddenName(dir.name),
          depth,
          version: dir.version,
          updatedAt: dir.updatedAt,
          truncated: !isEmpty,
          children: [],
        };
        nodes.push(leafDirNode);
        continue;
      }

      const nextAncestors = new Set(ancestors);
      nextAncestors.add(dir.directoryId);

      const dirNode: VfsTreeDirectoryNode = {
        kind: 'directory',
        directoryId: dir.directoryId,
        parentDirectoryId: dir.parentDirectoryId,
        name: dir.name,
        path: dirPath,
        isEmpty,
        isHidden: isHiddenName(dir.name),
        depth,
        version: dir.version,
        updatedAt: dir.updatedAt,
        children: buildChildrenForParent(dir.directoryId, dirPath, depth + 1, nextAncestors),
      };
      nodes.push(dirNode);
    }

    for (const file of childFiles) {
      const filePath = parentPath ? `${parentPath}/${file.name}` : file.name;
      const fileNode: VfsTreeFileNode = {
        kind: 'file',
        fileId: file.fileId,
        directoryId: file.directoryId,
        name: file.name,
        path: filePath,
        extension: file.extension,
        category: file.category,
        mimeType: file.mimeType,
        isBinary: file.isBinary,
        isHidden: isHiddenName(file.name),
        size: file.size,
        contentHash: file.contentHash,
        depth,
        version: file.version,
        updatedAt: file.updatedAt,
      };
      nodes.push(fileNode);
    }

    return nodes;
  }

  const rootPath = buildVirtualPathForDirectory(rootDirectoryId, dirsById, config.maxPathDepth);
  const initialAncestors = new Set<string>();
  if (rootDirectoryId) {
    initialAncestors.add(rootDirectoryId);
  }

  // Also detect any standalone cyclic directory components when scanning from root
  if (rootDirectoryId === null) {
    for (const dir of allDirs) {
      let cur = dir.parentDirectoryId;
      const seen = new Set<string>([dir.directoryId]);
      while (cur) {
        if (seen.has(cur)) {
          cyclesDetected += 1;
          break;
        }
        seen.add(cur);
        cur = dirsById.get(cur)?.parentDirectoryId ?? null;
      }
    }
  }

  const allRootNodes = buildChildrenForParent(rootDirectoryId, rootPath, 1, initialAncestors);

  let startIndex = 0;
  if (options?.cursor) {
    const idx = allRootNodes.findIndex((n) => getNodeCursorKey(n) === options.cursor);
    if (idx >= 0) startIndex = idx + 1;
  }

  const pageNodes = allRootNodes.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + limit < allRootNodes.length;
  const nextCursor =
    hasMore && pageNodes.length > 0
      ? getNodeCursorKey(pageNodes[pageNodes.length - 1]!)
      : null;

  const totalBytes = allFiles.reduce((acc, f) => acc + f.size, 0);

  return {
    ok: true,
    projectId,
    rootDirectoryId,
    nodes: pageNodes,
    pagination: {
      nextCursor,
      hasMore,
      count: pageNodes.length,
      limit,
    },
    stats: {
      totalDirectories: allDirs.length,
      totalFiles: allFiles.length,
      totalBytes,
      maxDepthApplied: maxDepth,
      truncatedBranches,
      cyclesDetected,
    },
  };
}
