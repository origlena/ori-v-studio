import type { ProjectsDataStore } from '@/server/projects/types';
import type { VfsContentStorageAdapter, VfsDataStore } from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import type {
  CompletionResult,
  EditorActor,
  HoverResult,
} from './types';
import { type EditorBufferManager, defaultEditorBufferManager } from './buffer.service';
import {
  LanguageProviderRegistry,
  defaultLanguageProviderRegistry,
  loadProjectVirtualFilesForAnalysis,
} from './providers';
import {
  completionRequestSchema,
  positionLookupRequestSchema,
} from './validation';
import { EDITOR_LIMITS } from './types';

export type EditorCompletionOutcome =
  | ({
      ok: true;
      fileId: string;
      virtualPath: string;
      languageId: string;
      providerId: string;
    } & CompletionResult)
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
    };

export type EditorHoverOutcome =
  | ({
      ok: true;
      fileId: string;
      virtualPath: string;
      languageId: string;
      providerId: string;
    } & HoverResult)
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
    };

export async function getEditorCompletions(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown,
  options?: {
    bufferManager?: EditorBufferManager;
    registry?: LanguageProviderRegistry;
  }
): Promise<EditorCompletionOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = completionRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_COMPLETION_REQUEST',
      error: parsed.error.issues[0]?.message ?? 'Invalid completion request.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const registry = options?.registry ?? defaultLanguageProviderRegistry;

  const allFiles = await loadProjectVirtualFilesForAnalysis({
    projectId,
    vfsStore,
    storage,
    bufferManager,
    focusFileId: parsed.data.fileId,
  });

  const targetFile = allFiles.find((f) => f.fileId === parsed.data.fileId);
  if (!targetFile) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: `Text file "${parsed.data.fileId}" not found in project "${projectId}".`,
    };
  }

  const provider = registry.getProviderForLanguage(targetFile.languageId);
  const res = provider.getCompletions({
    targetFile,
    allFiles,
    position: parsed.data.position,
    triggerCharacter: parsed.data.triggerCharacter,
  });

  const limit = parsed.data.limit ?? EDITOR_LIMITS.MAX_COMPLETION_ITEMS;
  const sortedItems = [...res.items]
    .sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label))
    .slice(0, limit);

  return {
    ok: true,
    fileId: targetFile.fileId,
    virtualPath: targetFile.virtualPath,
    languageId: targetFile.languageId,
    providerId: provider.id,
    supported: res.supported,
    capabilityStatus: res.capabilityStatus,
    ...(res.reason ? { reason: res.reason } : {}),
    isIncomplete: res.isIncomplete || res.items.length > limit,
    items: sortedItems,
  };
}

export async function getEditorHover(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown,
  options?: {
    bufferManager?: EditorBufferManager;
    registry?: LanguageProviderRegistry;
  }
): Promise<EditorHoverOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = positionLookupRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_HOVER_REQUEST',
      error: parsed.error.issues[0]?.message ?? 'Invalid hover request.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const registry = options?.registry ?? defaultLanguageProviderRegistry;

  const allFiles = await loadProjectVirtualFilesForAnalysis({
    projectId,
    vfsStore,
    storage,
    bufferManager,
    focusFileId: parsed.data.fileId,
  });

  const targetFile = allFiles.find((f) => f.fileId === parsed.data.fileId);
  if (!targetFile) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: `Text file "${parsed.data.fileId}" not found in project "${projectId}".`,
    };
  }

  const provider = registry.getProviderForLanguage(targetFile.languageId);
  const res = provider.getHover({
    targetFile,
    allFiles,
    position: parsed.data.position,
  });

  return {
    ok: true,
    fileId: targetFile.fileId,
    virtualPath: targetFile.virtualPath,
    languageId: targetFile.languageId,
    providerId: provider.id,
    ...res,
  };
}
