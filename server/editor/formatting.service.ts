import type { ProjectsDataStore } from '@/server/projects/types';
import type { VfsContentStorageAdapter, VfsDataStore } from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import type {
  CodeActionsResult,
  EditorActor,
  EditorDocumentSummary,
  FormattingOptions,
  FormattingResult,
} from './types';
import {
  type EditorBufferManager,
  defaultEditorBufferManager,
  toEditorDocumentSummary,
} from './buffer.service';
import {
  LanguageProviderRegistry,
  defaultLanguageProviderRegistry,
  loadProjectVirtualFilesForAnalysis,
} from './providers';
import { applyTextEditsToContent } from './operations.service';
import { commitEditWithHistory } from './history.service';
import {
  codeActionsRequestSchema,
  formatDocumentRequestSchema,
} from './validation';

export type EditorFormattingOutcome =
  | ({
      ok: true;
      fileId: string;
      virtualPath: string;
      languageId: string;
      providerId: string;
      appliedToBuffer: boolean;
      document?: EditorDocumentSummary;
    } & FormattingResult)
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      currentBufferRevision?: number;
    };

export type EditorCodeActionsOutcome =
  | ({
      ok: true;
      fileId: string;
      virtualPath: string;
      languageId: string;
      providerId: string;
      appliedActionId: string | null;
      document?: EditorDocumentSummary;
    } & CodeActionsResult)
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      currentBufferRevision?: number;
    };

export async function formatEditorDocument(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown,
  options?: {
    bufferManager?: EditorBufferManager;
    registry?: LanguageProviderRegistry;
    nowMs?: number;
  }
): Promise<EditorFormattingOutcome> {
  const parsed = formatDocumentRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FORMAT_REQUEST',
      error: parsed.error.issues[0]?.message ?? 'Invalid format request.',
    };
  }

  const access = await authorizeProjectVfsAccess(
    projectsStore,
    actor,
    projectId,
    parsed.data.applyToBuffer ? 'WRITE' : 'READ'
  );
  if (!access.ok) return access;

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

  const fmtOptions: FormattingOptions = {
    tabSize: parsed.data.options?.tabSize ?? 2,
    insertSpaces: parsed.data.options?.insertSpaces ?? true,
    trimTrailingWhitespace: parsed.data.options?.trimTrailingWhitespace ?? true,
    insertFinalNewline: parsed.data.options?.insertFinalNewline ?? true,
  };

  const provider = registry.getProviderForLanguage(targetFile.languageId);
  const fmtRes = provider.formatDocument({
    targetFile,
    range: parsed.data.range,
    options: fmtOptions,
  });

  if (!parsed.data.applyToBuffer) {
    return {
      ok: true,
      fileId: targetFile.fileId,
      virtualPath: targetFile.virtualPath,
      languageId: targetFile.languageId,
      providerId: provider.id,
      appliedToBuffer: false,
      ...fmtRes,
    };
  }

  const buffer = bufferManager.getBuffer(projectId, parsed.data.fileId);
  if (!buffer) {
    return {
      ok: false,
      status: 404,
      code: 'DOCUMENT_NOT_OPEN',
      error: `File "${parsed.data.fileId}" must be opened in an active editor buffer to apply formatting edits.`,
    };
  }

  if (
    parsed.data.expectedBufferRevision !== undefined &&
    !Number.isInteger(parsed.data.expectedBufferRevision)
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FORMAT_REQUEST',
      error: 'expectedBufferRevision must be a positive integer.',
    };
  }

  const bufferBefore = bufferManager.getBuffer(projectId, parsed.data.fileId);
  if (!bufferBefore) {
    return {
      ok: false,
      status: 404,
      code: 'DOCUMENT_NOT_OPEN',
      error: `File "${parsed.data.fileId}" must be opened in an active editor buffer to apply formatting edits.`,
    };
  }

  if (parsed.data.expectedBufferRevision === undefined) {
    return {
      ok: false,
      status: 409,
      code: 'BUFFER_REVISION_CONFLICT',
      error: `Missing required expectedBufferRevision for buffer mutation (current rev ${bufferBefore.bufferRevision}).`,
      currentBufferRevision: bufferBefore.bufferRevision,
    };
  }

  if (parsed.data.expectedBufferRevision !== bufferBefore.bufferRevision) {
    return {
      ok: false,
      status: 409,
      code: 'BUFFER_REVISION_CONFLICT',
      error: `Buffer revision conflict: expected rev ${parsed.data.expectedBufferRevision}, current is rev ${bufferBefore.bufferRevision}.`,
      currentBufferRevision: bufferBefore.bufferRevision,
    };
  }

  if (!fmtRes.supported) {
    return {
      ok: true,
      fileId: targetFile.fileId,
      virtualPath: targetFile.virtualPath,
      languageId: targetFile.languageId,
      providerId: provider.id,
      appliedToBuffer: false,
      document: toEditorDocumentSummary(bufferBefore),
      ...fmtRes,
    };
  }

  if (fmtRes.edits.length === 0) {
    return {
      ok: true,
      fileId: targetFile.fileId,
      virtualPath: targetFile.virtualPath,
      languageId: targetFile.languageId,
      providerId: provider.id,
      appliedToBuffer: true,
      document: toEditorDocumentSummary(bufferBefore),
      ...fmtRes,
      formattedContent: bufferBefore.content,
    };
  }

  const atomicRes = await bufferManager.mutateBufferAtomic({
    projectId,
    fileId: parsed.data.fileId,
    expectedBufferRevision: parsed.data.expectedBufferRevision,
    mutate: (buffer) => {
      const applied = applyTextEditsToContent(buffer.content, fmtRes.edits, {
        forcedKind: 'format',
      });
      if (!applied.ok) {
        return {
          appliedOk: false as const,
          code: applied.code,
          error: `Formatting edits could not be applied cleanly: ${applied.error}`,
        };
      }

      commitEditWithHistory({
        bufferManager,
        buffer,
        appliedRecords: applied.appliedRecords,
        inverseRecords: applied.inverseRecords,
        nextContent: applied.nextContent,
        nextLineOffsets: applied.nextLineOffsets,
        source: 'format',
        label: 'Format Document',
        cursorBefore: null,
        cursorAfter: null,
        preventMerge: true,
        nowMs: options?.nowMs,
      });

      return {
        appliedOk: true as const,
        summary: toEditorDocumentSummary(buffer),
        content: buffer.content,
      };
    },
  });

  if (!atomicRes.ok) {
    return atomicRes;
  }

  if (!atomicRes.value.appliedOk) {
    return {
      ok: false,
      status: 409,
      code: atomicRes.value.code,
      error: atomicRes.value.error,
    };
  }

  return {
    ok: true,
    fileId: targetFile.fileId,
    virtualPath: targetFile.virtualPath,
    languageId: targetFile.languageId,
    providerId: provider.id,
    appliedToBuffer: true,
    document: atomicRes.value.summary,
    ...fmtRes,
    formattedContent: atomicRes.value.content,
  };
}

export async function getAndApplyCodeActions(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown,
  options?: {
    bufferManager?: EditorBufferManager;
    registry?: LanguageProviderRegistry;
    nowMs?: number;
  }
): Promise<EditorCodeActionsOutcome> {
  const parsed = codeActionsRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CODE_ACTIONS_REQUEST',
      error: parsed.error.issues[0]?.message ?? 'Invalid code actions request.',
    };
  }

  const access = await authorizeProjectVfsAccess(
    projectsStore,
    actor,
    projectId,
    parsed.data.applyActionId ? 'WRITE' : 'READ'
  );
  if (!access.ok) return access;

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
  const res = provider.getCodeActions({
    targetFile,
    allFiles,
    range: parsed.data.range,
  });

  if (!parsed.data.applyActionId) {
    return {
      ok: true,
      fileId: targetFile.fileId,
      virtualPath: targetFile.virtualPath,
      languageId: targetFile.languageId,
      providerId: provider.id,
      appliedActionId: null,
      ...res,
    };
  }

  const selected = res.actions.find((a) => a.actionId === parsed.data.applyActionId);
  if (!selected) {
    return {
      ok: false,
      status: 404,
      code: 'CODE_ACTION_NOT_FOUND',
      error: `Code action "${parsed.data.applyActionId}" is not available for the specified range.`,
    };
  }

  const bufferBefore = bufferManager.getBuffer(projectId, parsed.data.fileId);
  if (!bufferBefore) {
    return {
      ok: false,
      status: 404,
      code: 'DOCUMENT_NOT_OPEN',
      error: `File "${parsed.data.fileId}" must be opened in an editor buffer to apply a code action.`,
    };
  }

  if (parsed.data.expectedBufferRevision === undefined) {
    return {
      ok: false,
      status: 409,
      code: 'BUFFER_REVISION_CONFLICT',
      error: `Missing required expectedBufferRevision for code action buffer mutation (current rev ${bufferBefore.bufferRevision}).`,
      currentBufferRevision: bufferBefore.bufferRevision,
    };
  }

  const targetEdits = selected.edits.find((e) => e.fileId === bufferBefore.fileId);

  const atomicRes = await bufferManager.mutateBufferAtomic({
    projectId,
    fileId: parsed.data.fileId,
    expectedBufferRevision: parsed.data.expectedBufferRevision,
    mutate: (buffer) => {
      if (targetEdits && targetEdits.changes.length > 0) {
        const applied = applyTextEditsToContent(buffer.content, targetEdits.changes);
        if (!applied.ok) {
          return {
            appliedOk: false as const,
            code: applied.code,
            error: applied.error,
          };
        }
        commitEditWithHistory({
          bufferManager,
          buffer,
          appliedRecords: applied.appliedRecords,
          inverseRecords: applied.inverseRecords,
          nextContent: applied.nextContent,
          nextLineOffsets: applied.nextLineOffsets,
          source: 'code_action',
          label: selected.title.slice(0, 80),
          cursorBefore: null,
          cursorAfter: null,
          preventMerge: true,
          nowMs: options?.nowMs,
        });
      }
      return {
        appliedOk: true as const,
        summary: toEditorDocumentSummary(buffer),
      };
    },
  });

  if (!atomicRes.ok) {
    return atomicRes;
  }

  if (!atomicRes.value.appliedOk) {
    return {
      ok: false,
      status: 409,
      code: atomicRes.value.code,
      error: atomicRes.value.error,
    };
  }

  return {
    ok: true,
    fileId: targetFile.fileId,
    virtualPath: targetFile.virtualPath,
    languageId: targetFile.languageId,
    providerId: provider.id,
    appliedActionId: selected.actionId,
    document: atomicRes.value.summary,
    ...res,
  };
}
