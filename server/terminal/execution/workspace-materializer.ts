import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildVirtualPathForDirectory,
  buildVirtualPathForFile,
  computeSha256Hex,
} from '@/server/filesystem/path-utils';
import type {
  VfsContentStorageAdapter,
  VfsDataStore,
} from '@/server/filesystem/types';
import type { ProjectDocument } from '@/server/projects/types';
import { TERMINAL_LIMITS } from '../types';
import {
  assertNoSymlinksInDirectory,
  resolveConfinedWorkspacePath,
  validateRelativeWorkspacePath,
  WorkspacePathSecurityError,
} from '../security/workspace-path-validator';

export class WorkspaceMaterializationError extends Error {
  readonly status: 400 | 404 | 413 | 500;
  readonly code: string;

  constructor(
    status: 400 | 404 | 413 | 500,
    code: string,
    message: string
  ) {
    super(message);
    this.name = 'WorkspaceMaterializationError';
    this.status = status;
    this.code = code;
  }
}

export interface MaterializedWorkspace {
  workspaceHostDir: string;
  cwdHostDir: string;
  cwdRelative: string;
  fileCount: number;
  directoryCount: number;
  totalBytes: number;
  source: 'vfs' | 'project_files' | 'empty';
  cleanup: () => Promise<void>;
}

export interface MaterializeWorkspaceOptions {
  executionId: string;
  project: ProjectDocument;
  vfsStore: VfsDataStore;
  storage: VfsContentStorageAdapter;
  cwdRelative?: string;
  baseTempDir?: string;
  maxWorkspaceBytes?: number;
  maxFiles?: number;
  maxSingleFileBytes?: number;
}

const DEFAULT_MAX_WORKSPACE_FILES = 500;
const DEFAULT_MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024;

export async function materializeProjectWorkspace(
  options: MaterializeWorkspaceOptions
): Promise<MaterializedWorkspace> {
  const safeExecutionId = options.executionId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeExecutionId) {
    throw new WorkspaceMaterializationError(400, 'INVALID_EXECUTION_ID', 'Invalid execution identifier.');
  }

  const baseRoot = options.baseTempDir ?? path.join(os.tmpdir(), 'oriv-terminal-ws');
  await fs.mkdir(baseRoot, { recursive: true, mode: 0o700 });

  const workspaceHostDir = path.join(
    baseRoot,
    `${safeExecutionId}-${Math.random().toString(36).slice(2, 8)}`
  );
  await fs.mkdir(workspaceHostDir, { recursive: false, mode: 0o700 });

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await fs.rm(workspaceHostDir, { recursive: true, force: true }).catch(() => undefined);
  };

  const maxWorkspaceBytes =
    options.maxWorkspaceBytes ?? TERMINAL_LIMITS.DEFAULT_WORKSPACE_DISK_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_WORKSPACE_FILES;
  const maxSingleFileBytes = options.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES;

  try {
    const cwdRelative = validateRelativeWorkspacePath(options.cwdRelative ?? '.', {
      allowDot: true,
    });

    const [allDirs, allFiles] = await Promise.all([
      options.vfsStore.listDirectoriesByProject(options.project.projectId),
      options.vfsStore.listFilesByProject(options.project.projectId),
    ]);

    let fileCount = 0;
    let directoryCount = 0;
    let totalBytes = 0;
    let source: MaterializedWorkspace['source'] = 'empty';

    if (allDirs.length > 0 || allFiles.length > 0) {
      source = 'vfs';
      const dirsById = new Map(allDirs.map((d) => [d.directoryId, d]));

      // Materialize directories first (sorted shallow -> deep)
      const dirPaths = allDirs
        .map((dir) => buildVirtualPathForDirectory(dir.directoryId, dirsById, 20))
        .filter((p) => p.length > 0)
        .sort((a, b) => a.split('/').length - b.split('/').length);

      for (const relDir of dirPaths) {
        const confined = await resolveConfinedWorkspacePath(workspaceHostDir, relDir);
        await fs.mkdir(confined.hostPath, { recursive: true, mode: 0o755 });
        directoryCount += 1;
      }

      if (allFiles.length > maxFiles) {
        throw new WorkspaceMaterializationError(
          413,
          'WORKSPACE_FILE_LIMIT_EXCEEDED',
          `Project contains ${allFiles.length} files, exceeding terminal workspace cap of ${maxFiles}.`
        );
      }

      for (const file of allFiles) {
        const relFile = buildVirtualPathForFile(file.name, file.directoryId, dirsById, 20);
        const confined = await resolveConfinedWorkspacePath(workspaceHostDir, relFile);

        const stored = await options.storage.getObject({
          projectId: options.project.projectId,
          storageKey: file.storageKey,
        });
        if (!stored) {
          throw new WorkspaceMaterializationError(
            500,
            'WORKSPACE_MATERIALIZATION_MISSING_BLOB',
            `VFS storage object missing for "${relFile}".`
          );
        }

        const actualHash = computeSha256Hex(stored.content);
        if (actualHash !== file.contentHash) {
          throw new WorkspaceMaterializationError(
            500,
            'WORKSPACE_INTEGRITY_MISMATCH',
            `Integrity verification failed for "${relFile}".`
          );
        }

        const size = stored.content.byteLength;
        if (size > maxSingleFileBytes) {
          throw new WorkspaceMaterializationError(
            413,
            'WORKSPACE_FILE_TOO_LARGE',
            `File "${relFile}" exceeds single-file materialization limit (${maxSingleFileBytes} bytes).`
          );
        }

        totalBytes += size;
        if (totalBytes > maxWorkspaceBytes) {
          throw new WorkspaceMaterializationError(
            413,
            'TERMINAL_WORKSPACE_QUOTA_EXCEEDED',
            `Materialized workspace exceeds ${maxWorkspaceBytes} byte limit.`
          );
        }

        await fs.mkdir(path.dirname(confined.hostPath), { recursive: true, mode: 0o755 });
        await fs.writeFile(confined.hostPath, stored.content, { flag: 'wx', mode: 0o644 });
        fileCount += 1;
      }
    } else if (options.project.files.length > 0) {
      source = 'project_files';
      if (options.project.files.length > maxFiles) {
        throw new WorkspaceMaterializationError(
          413,
          'WORKSPACE_FILE_LIMIT_EXCEEDED',
          `Project contains ${options.project.files.length} files, exceeding terminal workspace cap of ${maxFiles}.`
        );
      }

      for (const pf of options.project.files) {
        const confined = await resolveConfinedWorkspacePath(workspaceHostDir, pf.name);
        const buf = Buffer.from(pf.content, 'utf8');
        if (buf.byteLength > maxSingleFileBytes) {
          throw new WorkspaceMaterializationError(
            413,
            'WORKSPACE_FILE_TOO_LARGE',
            `File "${pf.name}" exceeds single-file materialization limit.`
          );
        }
        totalBytes += buf.byteLength;
        if (totalBytes > maxWorkspaceBytes) {
          throw new WorkspaceMaterializationError(
            413,
            'TERMINAL_WORKSPACE_QUOTA_EXCEEDED',
            `Materialized workspace exceeds ${maxWorkspaceBytes} byte limit.`
          );
        }

        await fs.mkdir(path.dirname(confined.hostPath), { recursive: true, mode: 0o755 });
        await fs.writeFile(confined.hostPath, buf, { flag: 'wx', mode: 0o644 });
        fileCount += 1;
      }
    }

    await assertNoSymlinksInDirectory(workspaceHostDir);

    const confinedCwd = await resolveConfinedWorkspacePath(workspaceHostDir, cwdRelative, {
      allowDot: true,
    });
    const cwdStat = await fs.lstat(confinedCwd.hostPath).catch(() => null);
    if (!cwdStat || !cwdStat.isDirectory() || cwdStat.isSymbolicLink()) {
      throw new WorkspaceMaterializationError(
        404,
        'WORKDIR_NOT_FOUND',
        `Working directory "${cwdRelative}" does not exist in this project workspace.`
      );
    }

    return {
      workspaceHostDir,
      cwdHostDir: confinedCwd.hostPath,
      cwdRelative: confinedCwd.relativePath,
      fileCount,
      directoryCount,
      totalBytes,
      source,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    if (err instanceof WorkspaceMaterializationError) {
      throw err;
    }
    if (err instanceof WorkspacePathSecurityError) {
      throw new WorkspaceMaterializationError(400, err.code, err.message);
    }
    throw new WorkspaceMaterializationError(
      500,
      'WORKSPACE_MATERIALIZATION_FAILED',
      err instanceof Error ? err.message : 'Failed to materialize project workspace.'
    );
  }
}
