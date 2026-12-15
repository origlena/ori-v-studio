import type { ProjectsDataStore } from '@/server/projects/types';
import { extractProjectMetadataSnapshot } from '@/server/projects/validation';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
} from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import {
  buildVirtualPathForDirectory,
  buildVirtualPathForFile,
} from '@/server/filesystem/path-utils';
import { computeTextLineDiff } from '@/server/filesystem/diff.service';
import type {
  HistoryTimelineEntry,
  PersistenceActor,
  PersistenceDataStore,
  PersistencePaginatedResponse,
  SnapshotComparisonResult,
  SnapshotFileComparisonEntry,
  SnapshotFileManifestEntry,
} from './types';
import {
  compareHistoryQuerySchema,
  listHistoryQuerySchema,
} from './validation';

export type HistoryListOutcome =
  | {
      ok: true;
      page: PersistencePaginatedResponse<HistoryTimelineEntry>;
      limit: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
    };

export type HistoryCompareOutcome =
  | {
      ok: true;
      comparison: SnapshotComparisonResult;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
    };

/**
 * Module C — Unified Version History Engine.
 * Integrates Phase 04 `projectRevisions`, Phase 05 VFS & diff engine, and
 * Phase 06 `projectSnapshots` into a single paginated, owner-isolated timeline.
 */
export async function listProjectVersionHistory(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  actor: PersistenceActor,
  projectId: string,
  rawQuery: Record<string, unknown>
): Promise<HistoryListOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = listHistoryQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_HISTORY_QUERY',
      error: parsed.error.issues[0]?.message ?? 'Invalid version history query parameters.',
    };
  }

  const [snapshots, revisionsPage] = await Promise.all([
    persistenceStore.listAllSnapshotsByProject(projectId),
    parsed.data.includeRevisions
      ? projectsStore.listRevisions({ projectId, limit: 100 })
      : Promise.resolve({ items: [], nextCursor: null, hasMore: false, count: 0 }),
  ]);

  const entries: HistoryTimelineEntry[] = [];

  for (const snap of snapshots) {
    if (!parsed.data.includeFailed && snap.status !== 'COMPLETE') {
      continue;
    }
    entries.push({
      kind: 'SNAPSHOT',
      id: snap.snapshotId,
      projectId: snap.projectId,
      label: snap.label,
      notes: snap.notes,
      authorUid: snap.authorUid,
      projectVersion: snap.projectVersion,
      status: snap.status,
      protected: snap.protected,
      expiresAt: snap.expiresAt,
      fileCount: snap.fileCount,
      directoryCount: snap.directoryCount,
      integrityChecksum: snap.integrityChecksum,
      createdAt: snap.createdAt,
    });
  }

  for (const rev of revisionsPage.items) {
    entries.push({
      kind: 'METADATA_REVISION',
      id: rev.revisionId,
      projectId: rev.projectId,
      label: rev.label,
      notes: rev.notes,
      authorUid: rev.authorUid,
      projectVersion: rev.projectVersionAtCapture,
      status: rev.retentionStatus,
      protected: false,
      expiresAt: null,
      fileCount: null,
      directoryCount: null,
      integrityChecksum: rev.integrityHash,
      createdAt: rev.createdAt,
    });
  }

  // Deterministic descending chronological order with ID tie-breaker
  entries.sort((a, b) => {
    const timeDiff = b.createdAt.localeCompare(a.createdAt);
    return timeDiff !== 0 ? timeDiff : b.id.localeCompare(a.id);
  });

  let startIdx = 0;
  if (parsed.data.cursor) {
    const idx = entries.findIndex((item) => item.id === parsed.data.cursor);
    startIdx = idx >= 0 ? idx + 1 : entries.length;
  }

  const slice = entries.slice(startIdx, startIdx + parsed.data.limit);
  const hasMore = startIdx + slice.length < entries.length;
  const nextCursor = hasMore && slice.length > 0 ? slice[slice.length - 1]!.id : null;

  return {
    ok: true,
    page: {
      items: slice,
      nextCursor,
      hasMore,
      count: slice.length,
    },
    limit: parsed.data.limit,
  };
}

/**
 * Compares two immutable snapshots (or a snapshot against LIVE project state),
 * detecting metadata changes, added/deleted directories, added/deleted/modified
 * files, and delegating line-level text comparison to Phase 05 `computeTextLineDiff`.
 */
export async function compareProjectHistoryStates(
  persistenceStore: PersistenceDataStore,
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: PersistenceActor,
  projectId: string,
  rawQuery: Record<string, unknown>
): Promise<HistoryCompareOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = compareHistoryQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_COMPARE_QUERY',
      error: parsed.error.issues[0]?.message ?? 'Invalid comparison query parameters.',
    };
  }

  const fromSnap = await persistenceStore.getSnapshotById(parsed.data.fromSnapshotId);
  if (!fromSnap || fromSnap.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'SOURCE_SNAPSHOT_NOT_FOUND',
      error: 'Source snapshot was not found in this project.',
    };
  }
  if (fromSnap.status !== 'COMPLETE') {
    return {
      ok: false,
      status: 409,
      code: 'SOURCE_SNAPSHOT_INCOMPLETE',
      error: `Source snapshot is in ${fromSnap.status} status and cannot be compared.`,
    };
  }

  let targetMeta: Record<string, unknown>;
  let targetDirs: string[];
  let targetFiles: SnapshotFileManifestEntry[];
  let targetRef: SnapshotComparisonResult['targetRef'];

  if (parsed.data.toSnapshotId === 'LIVE') {
    const project = access.project;
    const [liveDirs, liveFiles] = await Promise.all([
      vfsStore.listDirectoriesByProject(projectId),
      vfsStore.listFilesByProject(projectId),
    ]);
    const dirsById = new Map(liveDirs.map((d) => [d.directoryId, d]));
    targetMeta = extractProjectMetadataSnapshot(project) as unknown as Record<string, unknown>;
    targetDirs = liveDirs
      .map((d) => buildVirtualPathForDirectory(d.directoryId, dirsById))
      .sort();
    targetFiles = liveFiles.map((f) => ({
      fileId: f.fileId,
      directoryId: f.directoryId,
      name: f.name,
      normalizedName: f.normalizedName,
      path: buildVirtualPathForFile(f.name, f.directoryId, dirsById),
      extension: f.extension,
      category: f.category,
      mimeType: f.mimeType,
      isBinary: f.isBinary,
      size: f.size,
      storageKey: f.storageKey,
      contentHash: f.contentHash,
      contentEncoding: f.contentEncoding,
      contentRevisionId: f.contentRevisionId,
      version: f.version,
    }));
    targetRef = {
      kind: 'LIVE',
      id: 'LIVE',
      projectVersion: project.version,
      label: `Live State v${project.version}`,
    };
  } else {
    const toSnap = await persistenceStore.getSnapshotById(parsed.data.toSnapshotId);
    if (!toSnap || toSnap.projectId !== projectId) {
      return {
        ok: false,
        status: 404,
        code: 'TARGET_SNAPSHOT_NOT_FOUND',
        error: 'Target snapshot was not found in this project.',
      };
    }
    if (toSnap.status !== 'COMPLETE') {
      return {
        ok: false,
        status: 409,
        code: 'TARGET_SNAPSHOT_INCOMPLETE',
        error: `Target snapshot is in ${toSnap.status} status and cannot be compared.`,
      };
    }
    targetMeta = toSnap.metadata as unknown as Record<string, unknown>;
    targetDirs = toSnap.directories.map((d) => d.path).sort();
    targetFiles = toSnap.files;
    targetRef = {
      kind: 'SNAPSHOT',
      id: toSnap.snapshotId,
      projectVersion: toSnap.projectVersion,
      label: toSnap.label,
    };
  }

  // Metadata diff
  const sourceMeta = fromSnap.metadata as unknown as Record<string, unknown>;
  const metadataChanges: Array<{ field: string; before: unknown; after: unknown }> = [];
  const metaKeys = Array.from(
    new Set([...Object.keys(sourceMeta), ...Object.keys(targetMeta)])
  ).sort();
  for (const field of metaKeys) {
    if (JSON.stringify(sourceMeta[field]) !== JSON.stringify(targetMeta[field])) {
      metadataChanges.push({
        field,
        before: sourceMeta[field],
        after: targetMeta[field],
      });
    }
  }

  // Directory diff
  const sourceDirSet = new Set(fromSnap.directories.map((d) => d.path));
  const targetDirSet = new Set(targetDirs);
  const addedDirectories = targetDirs.filter((p) => !sourceDirSet.has(p));
  const deletedDirectories = fromSnap.directories
    .map((d) => d.path)
    .filter((p) => !targetDirSet.has(p))
    .sort();

  // File diff keyed by path
  const sourceFileByPath = new Map(fromSnap.files.map((f) => [f.path, f]));
  const targetFileByPath = new Map(targetFiles.map((f) => [f.path, f]));

  const addedFiles: SnapshotFileComparisonEntry[] = [];
  const deletedFiles: SnapshotFileComparisonEntry[] = [];
  const modifiedFiles: SnapshotFileComparisonEntry[] = [];
  let unchangedFileCount = 0;

  for (const [filePath, tgt] of targetFileByPath.entries()) {
    const src = sourceFileByPath.get(filePath);
    if (!src) {
      addedFiles.push({
        path: filePath,
        fileId: tgt.fileId,
        changeKind: 'ADDED',
        isBinary: tgt.isBinary,
        beforeHash: null,
        afterHash: tgt.contentHash,
        beforeSize: null,
        afterSize: tgt.size,
        beforeRevisionId: null,
        afterRevisionId: tgt.contentRevisionId,
        lineDiffSummary: null,
      });
      continue;
    }

    if (
      src.contentHash === tgt.contentHash &&
      src.contentRevisionId === tgt.contentRevisionId &&
      src.size === tgt.size
    ) {
      unchangedFileCount += 1;
      continue;
    }

    let lineDiffSummary: SnapshotFileComparisonEntry['lineDiffSummary'] = null;
    if (parsed.data.includeFileDiffs && !src.isBinary && !tgt.isBinary) {
      const [srcObj, tgtObj] = await Promise.all([
        storage.getObject({ projectId, storageKey: src.storageKey }),
        storage.getObject({ projectId, storageKey: tgt.storageKey }),
      ]);
      if (srcObj && tgtObj) {
        const computed = computeTextLineDiff(
          srcObj.content.toString('utf8'),
          tgtObj.content.toString('utf8')
        );
        lineDiffSummary = computed.summary;
      }
    }

    modifiedFiles.push({
      path: filePath,
      fileId: tgt.fileId,
      changeKind: 'MODIFIED',
      isBinary: src.isBinary || tgt.isBinary,
      beforeHash: src.contentHash,
      afterHash: tgt.contentHash,
      beforeSize: src.size,
      afterSize: tgt.size,
      beforeRevisionId: src.contentRevisionId,
      afterRevisionId: tgt.contentRevisionId,
      lineDiffSummary,
    });
  }

  for (const [filePath, src] of sourceFileByPath.entries()) {
    if (!targetFileByPath.has(filePath)) {
      deletedFiles.push({
        path: filePath,
        fileId: src.fileId,
        changeKind: 'DELETED',
        isBinary: src.isBinary,
        beforeHash: src.contentHash,
        afterHash: null,
        beforeSize: src.size,
        afterSize: null,
        beforeRevisionId: src.contentRevisionId,
        afterRevisionId: null,
        lineDiffSummary: null,
      });
    }
  }

  addedFiles.sort((a, b) => a.path.localeCompare(b.path));
  deletedFiles.sort((a, b) => a.path.localeCompare(b.path));
  modifiedFiles.sort((a, b) => a.path.localeCompare(b.path));

  return {
    ok: true,
    comparison: {
      projectId,
      sourceRef: {
        kind: 'SNAPSHOT',
        id: fromSnap.snapshotId,
        projectVersion: fromSnap.projectVersion,
        label: fromSnap.label,
      },
      targetRef,
      metadataChanges,
      addedDirectories,
      deletedDirectories,
      addedFiles,
      deletedFiles,
      modifiedFiles,
      unchangedFileCount,
      summary: {
        metadataChangedCount: metadataChanges.length,
        directoriesAdded: addedDirectories.length,
        directoriesDeleted: deletedDirectories.length,
        filesAdded: addedFiles.length,
        filesDeleted: deletedFiles.length,
        filesModified: modifiedFiles.length,
        filesUnchanged: unchangedFileCount,
      },
    },
  };
}
