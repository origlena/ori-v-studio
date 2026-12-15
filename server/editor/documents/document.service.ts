import { randomBytes } from 'node:crypto';
import type { PersistenceDataStore, PersistenceJobDocument } from '@/server/persistence/types';
import { executeProjectAutosave } from '@/server/persistence/autosave.service';
import { enqueuePersistenceJob } from '@/server/persistence/job-queue.service';
import { isStorageKeyProtectedBySnapshots } from '@/server/persistence/retention.service';
import type { ProjectsDataStore } from '@/server/projects/types';
import type { VfsContentStorageAdapter, VfsDataStore } from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import { readFileContent, updateFileContent } from '@/server/filesystem/content.service';
import {
  assertSafeVfsStorageKey,
  buildVirtualPathForFile,
  computeSha256Hex,
} from '@/server/filesystem/path-utils';
import type {
  AppliedTextEditRecord,
  EditorActor,
  EditorDocumentSummary,
  EditorLanguageId,
  EditorSessionDataStore,
  EditorVfsCommitRef,
  LanguageConfigurationSpec,
  SavePipelinePhase,
} from '../types';
import {
  BufferCapacityError,
  type EditorBufferManager,
  defaultEditorBufferManager,
  toEditorDocumentSummary,
} from '../buffer.service';
import { clearBufferCheckpoint } from '../checkpoint.service';
import { detectLanguageId, getLanguageConfiguration } from '../language.service';
import { applyTextEditsToContent } from '../operations.service';
import {
  commitEditWithHistory,
  performRedo,
  performUndo,
} from '../history.service';
import {
  applyEditsRequestSchema,
  closeDocumentRequestSchema,
  openDocumentRequestSchema,
  saveDocumentRequestSchema,
  undoRedoRequestSchema,
} from '../validation';

export type OpenEditorDocumentOutcome =
  | {
      ok: true;
      document: EditorDocumentSummary;
      content: string;
      languageConfig: LanguageConfigurationSpec;
      created: boolean;
      reloaded: boolean;
      conflictDetected: boolean;
      externalModificationDetected: boolean;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 413 | 500;
      code: string;
      error: string;
    };

export type ApplyEditsOutcome =
  | {
      ok: true;
      document: EditorDocumentSummary;
      content: string;
      appliedOperations: AppliedTextEditRecord[];
      historyEntryId: string;
      mergedWithPrevious: boolean;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 413;
      code: string;
      error: string;
      currentBufferRevision?: number;
    };

export type UndoRedoDocumentOutcome =
  | {
      ok: true;
      document: EditorDocumentSummary;
      content: string;
      stepsApplied: number;
      cursorPosition: { line: number; column: number } | null;
      historyEntryIds: string[];
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      currentBufferRevision?: number;
    };

export type SaveEditorDocumentOutcome =
  | {
      ok: true;
      document: EditorDocumentSummary | null;
      vfsSaved: true;
      vfsVersion: number;
      contentRevisionId: string;
      contentHash: string;
      size: number;
      persistedToProject: boolean;
      savePhase: SavePipelinePhase;
      recoveryRequired: false;
      recoveryJobId: string | null;
      idempotentReplay: boolean;
      saveOperationId: string | null;
      autoSnapshotId: string | null;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 413 | 500 | 503;
      code: string;
      error: string;
      savePhase: SavePipelinePhase;
      currentVersion?: number;
      currentBufferRevision?: number;
      vfsSaved: boolean;
      persistedToProject: boolean;
      recoveryRequired: boolean;
      recoveryJobId?: string | null;
      vfsCommit?: EditorVfsCommitRef | null;
      document?: EditorDocumentSummary | null;
    };

export async function openEditorDocument(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown,
  options?: { bufferManager?: EditorBufferManager; nowMs?: number }
): Promise<OpenEditorDocumentOutcome> {
  const parsed = openDocumentRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_OPEN_DOCUMENT_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid open-document payload.',
    };
  }

  const readRes = await readFileContent(
    projectsStore,
    vfsStore,
    storage,
    actor,
    projectId,
    parsed.data.fileId
  );
  if (!readRes.ok) {
    return readRes;
  }

  if (readRes.file.isBinary) {
    return {
      ok: false,
      status: 400,
      code: 'BINARY_FILE_NOT_EDITABLE',
      error: `Binary file "${readRes.file.name}" (${readRes.file.mimeType}) cannot be opened in the text code editor.`,
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const languageId: EditorLanguageId = detectLanguageId({
    fileName: readRes.file.name,
    extension: readRes.file.extension,
    explicitLanguageId: parsed.data.languageId,
  });

  try {
    const res = bufferManager.openOrGetBuffer({
      projectId,
      fileId: readRes.file.fileId,
      ownerUid: readRes.file.ownerUid,
      virtualPath: readRes.file.path,
      fileName: readRes.file.name,
      languageId,
      content: readRes.content,
      contentRevisionId: readRes.file.contentRevisionId,
      contentHash: readRes.contentHash,
      vfsVersion: readRes.file.version,
      forceReload: parsed.data.forceReload,
      nowIso: new Date(options?.nowMs ?? Date.now()).toISOString(),
    });

    return {
      ok: true,
      document: toEditorDocumentSummary(res.buffer),
      content: res.buffer.content,
      languageConfig: getLanguageConfiguration(res.buffer.languageId),
      created: res.created,
      reloaded: res.reloaded,
      conflictDetected: res.conflictDetected,
      externalModificationDetected: res.externalModificationDetected,
    };
  } catch (err) {
    if (err instanceof BufferCapacityError) {
      return {
        ok: false,
        status: 409,
        code: 'BUFFER_CAPACITY_EXCEEDED',
        error: err.message,
      };
    }
    throw err;
  }
}

export async function getEditorDocumentState(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  options?: { bufferManager?: EditorBufferManager; includeContent?: boolean }
): Promise<
  | {
      ok: true;
      document: EditorDocumentSummary;
      content?: string;
      languageConfig: LanguageConfigurationSpec;
    }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string }
> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const buffer = bufferManager.getBuffer(projectId, fileId);
  if (!buffer) {
    return {
      ok: false,
      status: 404,
      code: 'DOCUMENT_NOT_OPEN',
      error: `File "${fileId}" is not currently open in an active editor buffer.`,
    };
  }

  // Refresh external VFS metadata status without touching dirty buffer content
  const latestVfs = await vfsStore.getFileById(fileId);
  if (latestVfs && latestVfs.projectId === projectId) {
    const dirs = await vfsStore.listDirectoriesByProject(projectId);
    const dirsById = new Map(dirs.map((d) => [d.directoryId, d]));
    buffer.virtualPath = buildVirtualPathForFile(latestVfs.name, latestVfs.directoryId, dirsById);
    buffer.fileName = latestVfs.name;
    if (
      latestVfs.version !== buffer.baseVfsVersion ||
      latestVfs.contentRevisionId !== buffer.baseContentRevisionId
    ) {
      buffer.externalConflictDetected = true;
      buffer.externalVfsVersion = latestVfs.version;
      buffer.externalContentHash = latestVfs.contentHash;
    }
  }

  return {
    ok: true,
    document: toEditorDocumentSummary(buffer),
    ...(options?.includeContent !== false ? { content: buffer.content } : {}),
    languageConfig: getLanguageConfiguration(buffer.languageId),
  };
}

export async function listActiveEditorDocuments(
  projectsStore: ProjectsDataStore,
  actor: EditorActor,
  projectId: string,
  options?: { bufferManager?: EditorBufferManager }
): Promise<
  | { ok: true; documents: EditorDocumentSummary[] }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string }
> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const buffers = bufferManager.listProjectBuffers(projectId);
  return {
    ok: true,
    documents: buffers.map(toEditorDocumentSummary),
  };
}

export async function closeEditorDocument(
  projectsStore: ProjectsDataStore,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  rawBody: unknown = {},
  options?: {
    bufferManager?: EditorBufferManager;
    sessionStore?: EditorSessionDataStore | null;
    nowMs?: number;
  }
): Promise<
  | { ok: true; closed: boolean; fileId: string; discardedDirtyChanges: boolean }
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string }
> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = closeDocumentRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CLOSE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid close-document payload.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const buffer = bufferManager.getBuffer(projectId, fileId);
  if (!buffer) {
    return {
      ok: false,
      status: 404,
      code: 'DOCUMENT_NOT_OPEN',
      error: `File "${fileId}" is not open in this project's editor.`,
    };
  }

  if (buffer.dirty && !parsed.data.force) {
    return {
      ok: false,
      status: 409,
      code: 'UNSAVED_BUFFER_CHANGES',
      error: `Document "${buffer.virtualPath}" has unsaved changes. Save first or pass force: true to discard.`,
    };
  }

  const wasDirty = buffer.dirty;
  const closed = bufferManager.closeBuffer(projectId, fileId);
  if (closed && wasDirty && options?.sessionStore) {
    await clearBufferCheckpoint(
      options.sessionStore,
      projectId,
      access.project.ownerUid,
      fileId,
      { nowMs: options.nowMs }
    ).catch(() => {});
  }
  return {
    ok: true,
    closed,
    fileId,
    discardedDirtyChanges: wasDirty,
  };
}

export async function applyEditorDocumentEdits(
  projectsStore: ProjectsDataStore,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  rawBody: unknown,
  options?: { bufferManager?: EditorBufferManager; nowMs?: number }
): Promise<ApplyEditsOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const parsed = applyEditsRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_EDITS_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid text edits payload.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const atomicRes = await bufferManager.mutateBufferAtomic({
    projectId,
    fileId,
    expectedBufferRevision: parsed.data.expectedBufferRevision,
    mutate: (buffer) => {
      const applied = applyTextEditsToContent(buffer.content, parsed.data.edits);
      if (!applied.ok) {
        return {
          appliedOk: false as const,
          status: (applied.code === 'BUFFER_SIZE_LIMIT_EXCEEDED' ? 413 : 400) as 400 | 413,
          code: applied.code,
          error: applied.error,
        };
      }

      const historyRes = commitEditWithHistory({
        bufferManager,
        buffer,
        appliedRecords: applied.appliedRecords,
        inverseRecords: applied.inverseRecords,
        nextContent: applied.nextContent,
        nextLineOffsets: applied.nextLineOffsets,
        source: 'user',
        label: parsed.data.label ?? 'Edit',
        cursorBefore: parsed.data.cursorBefore ?? null,
        cursorAfter: parsed.data.cursorAfter ?? null,
        preventMerge: parsed.data.preventMerge,
        nowMs: options?.nowMs,
      });

      return {
        appliedOk: true as const,
        document: toEditorDocumentSummary(historyRes.buffer),
        content: historyRes.buffer.content,
        appliedOperations: applied.appliedRecords,
        historyEntryId: historyRes.entry.entryId,
        mergedWithPrevious: historyRes.mergedWithPrevious,
      };
    },
  });

  if (!atomicRes.ok) {
    return atomicRes;
  }
  if (!atomicRes.value.appliedOk) {
    return {
      ok: false,
      status: atomicRes.value.status,
      code: atomicRes.value.code,
      error: atomicRes.value.error,
    };
  }

  return {
    ok: true,
    document: atomicRes.value.document,
    content: atomicRes.value.content,
    appliedOperations: atomicRes.value.appliedOperations,
    historyEntryId: atomicRes.value.historyEntryId,
    mergedWithPrevious: atomicRes.value.mergedWithPrevious,
  };
}

export async function undoEditorDocument(
  projectsStore: ProjectsDataStore,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  rawBody: unknown = {},
  options?: { bufferManager?: EditorBufferManager; nowMs?: number }
): Promise<UndoRedoDocumentOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const parsed = undoRedoRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_UNDO_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid undo payload.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const atomicRes = await bufferManager.mutateBufferAtomic({
    projectId,
    fileId,
    expectedBufferRevision: parsed.data.expectedBufferRevision,
    mutate: (buffer) => performUndo(bufferManager, buffer, parsed.data.steps ?? 1, options?.nowMs),
  });

  if (!atomicRes.ok) {
    return atomicRes;
  }

  const res = atomicRes.value;
  if (!res.ok) return res;

  return {
    ok: true,
    document: toEditorDocumentSummary(res.buffer),
    content: res.buffer.content,
    stepsApplied: res.stepsApplied,
    cursorPosition: res.cursorPosition,
    historyEntryIds: res.historyEntryIds,
  };
}

export async function redoEditorDocument(
  projectsStore: ProjectsDataStore,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  rawBody: unknown = {},
  options?: { bufferManager?: EditorBufferManager; nowMs?: number }
): Promise<UndoRedoDocumentOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const parsed = undoRedoRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REDO_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid redo payload.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const atomicRes = await bufferManager.mutateBufferAtomic({
    projectId,
    fileId,
    expectedBufferRevision: parsed.data.expectedBufferRevision,
    mutate: (buffer) => performRedo(bufferManager, buffer, parsed.data.steps ?? 1, options?.nowMs),
  });

  if (!atomicRes.ok) {
    return atomicRes;
  }

  const res = atomicRes.value;
  if (!res.ok) return res;

  return {
    ok: true,
    document: toEditorDocumentSummary(res.buffer),
    content: res.buffer.content,
    stepsApplied: res.stepsApplied,
    cursorPosition: res.cursorPosition,
    historyEntryIds: res.historyEntryIds,
  };
}

async function markTrackingJobPartialCommit(
  persistenceStore: PersistenceDataStore,
  job: PersistenceJobDocument,
  input: {
    savePhase: SavePipelinePhase;
    vfsSaveCommit?: EditorVfsCommitRef | null;
    status: PersistenceJobDocument['status'];
    errorCode?: string;
    errorMessage?: string;
    result?: Record<string, unknown> | null;
    nowIso: string;
  }
): Promise<PersistenceJobDocument> {
  const updated: PersistenceJobDocument = {
    ...job,
    status: input.status,
    payload: {
      ...job.payload,
      savePhase: input.savePhase,
      ...(input.vfsSaveCommit !== undefined ? { vfsSaveCommit: input.vfsSaveCommit } : {}),
    },
    checkpoints: [
      ...job.checkpoints,
      {
        step: input.savePhase.toLowerCase(),
        completedAt: input.nowIso,
        detail: input.vfsSaveCommit
          ? {
              fileId: input.vfsSaveCommit.fileId,
              vfsVersion: input.vfsSaveCommit.vfsVersion,
              contentRevisionId: input.vfsSaveCommit.contentRevisionId,
            }
          : undefined,
      },
    ],
    ...(input.result !== undefined ? { result: input.result } : {}),
    ...(input.errorCode && input.errorMessage
      ? {
          lastError: {
            attempt: job.attemptCount + 1,
            code: input.errorCode,
            message: input.errorMessage.slice(0, 300),
            step: input.savePhase,
            occurredAt: input.nowIso,
          },
          errorHistory: [
            ...job.errorHistory,
            {
              attempt: job.attemptCount + 1,
              code: input.errorCode,
              message: input.errorMessage.slice(0, 300),
              step: input.savePhase,
              occurredAt: input.nowIso,
            },
          ].slice(-20),
        }
      : {}),
    updatedAt: input.nowIso,
    completedAt: input.status === 'COMPLETED' || input.status === 'FAILED' ? input.nowIso : null,
  };
  return persistenceStore.saveJobUnchecked(updated);
}

async function executePhase06HandoffAndFinalize(input: {
  persistenceStore: PersistenceDataStore;
  projectsStore: ProjectsDataStore;
  vfsStore: VfsDataStore;
  storage: VfsContentStorageAdapter;
  actor: EditorActor;
  projectId: string;
  fileId: string;
  trackingJob: PersistenceJobDocument;
  vfsCommit: EditorVfsCommitRef;
  expectedProjectVersion: number;
  autosaveIdempotencyKey: string;
  bufferManager: EditorBufferManager;
  sessionStore?: EditorSessionDataStore | null;
  nowMs?: number;
  nowIso: string;
  idempotentReplayBase?: boolean;
}): Promise<SaveEditorDocumentOutcome> {
  const {
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    actor,
    projectId,
    fileId,
    vfsCommit,
    expectedProjectVersion,
    bufferManager,
    nowIso,
  } = input;

  const activeBuffer = bufferManager.getBuffer(projectId, fileId);

  try {
    const autosaveRes = await executeProjectAutosave(
      persistenceStore,
      projectsStore,
      vfsStore,
      storage,
      actor,
      projectId,
      {
        mode: 'MANUAL',
        expectedVersion: expectedProjectVersion,
        idempotencyKey: input.autosaveIdempotencyKey,
        fileRevisionRefs: [
          {
            fileId: vfsCommit.fileId,
            contentRevisionId: vfsCommit.contentRevisionId,
            storageKey: vfsCommit.storageKey,
            contentHash: vfsCommit.contentHash,
            version: vfsCommit.vfsVersion,
          },
        ],
      },
      { nowMs: input.nowMs }
    );

    if (!autosaveRes.ok) {
      await markTrackingJobPartialCommit(persistenceStore, input.trackingJob, {
        savePhase: 'RECOVERY_REQUIRED',
        vfsSaveCommit: vfsCommit,
        status: 'RETRY_WAIT',
        errorCode: autosaveRes.code,
        errorMessage: autosaveRes.error,
        nowIso,
      });

      if (activeBuffer) {
        bufferManager.markSaveFailed(activeBuffer, autosaveRes.error, { nowIso });
      }

      return {
        ok: false,
        status: autosaveRes.status,
        code: autosaveRes.code,
        error: `VFS file content saved at v${vfsCommit.vfsVersion} (${vfsCommit.contentRevisionId}), but Phase 06 project persistence failed: ${autosaveRes.error}. Recovery required via recoveryJobId "${input.trackingJob.jobId}".`,
        savePhase: 'RECOVERY_REQUIRED',
        currentVersion: autosaveRes.currentVersion,
        vfsSaved: true,
        persistedToProject: false,
        recoveryRequired: true,
        recoveryJobId: input.trackingJob.jobId,
        vfsCommit,
        document: activeBuffer ? toEditorDocumentSummary(activeBuffer) : null,
      };
    }

    await markTrackingJobPartialCommit(persistenceStore, input.trackingJob, {
      savePhase: 'VFS_SAVED_PERSISTENCE_COMPLETED',
      vfsSaveCommit: vfsCommit,
      status: 'COMPLETED',
      result: {
        vfsCommit,
        saveOperationId: autosaveRes.operation.operationId,
        autoSnapshotId: autosaveRes.autoSnapshotId,
        committedProjectVersion: autosaveRes.project.version,
      },
      nowIso,
    });

    if (activeBuffer) {
      bufferManager.markBufferSaved(activeBuffer, {
        newContentRevisionId: vfsCommit.contentRevisionId,
        newContentHash: vfsCommit.contentHash,
        newVfsVersion: vfsCommit.vfsVersion,
        nowIso,
      });
    }

    if (input.sessionStore && (!activeBuffer || !activeBuffer.dirty)) {
      const proj = await projectsStore.getProjectById(projectId);
      if (proj) {
        await clearBufferCheckpoint(input.sessionStore, projectId, proj.ownerUid, fileId, {
          nowMs: input.nowMs,
        }).catch(() => {});
      }
    }

    return {
      ok: true,
      document: activeBuffer ? toEditorDocumentSummary(activeBuffer) : null,
      vfsSaved: true,
      vfsVersion: vfsCommit.vfsVersion,
      contentRevisionId: vfsCommit.contentRevisionId,
      contentHash: vfsCommit.contentHash,
      size: vfsCommit.size,
      persistedToProject: true,
      savePhase: 'VFS_SAVED_PERSISTENCE_COMPLETED',
      recoveryRequired: false,
      recoveryJobId: input.trackingJob.jobId,
      idempotentReplay: Boolean(input.idempotentReplayBase),
      saveOperationId: autosaveRes.operation.operationId,
      autoSnapshotId: autosaveRes.autoSnapshotId,
    };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Phase 06 persistence hook threw an error.';
    await markTrackingJobPartialCommit(persistenceStore, input.trackingJob, {
      savePhase: 'RECOVERY_REQUIRED',
      vfsSaveCommit: vfsCommit,
      status: 'RETRY_WAIT',
      errorCode: 'PERSISTENCE_SAVE_FAILED',
      errorMessage: msg,
      nowIso,
    }).catch(() => {});

    if (activeBuffer) {
      bufferManager.markSaveFailed(activeBuffer, msg, { nowIso });
    }

    return {
      ok: false,
      status: 500,
      code: 'PERSISTENCE_SAVE_FAILED',
      error: `VFS file content saved at v${vfsCommit.vfsVersion} (${vfsCommit.contentRevisionId}), but Phase 06 persistence hook failed: ${msg}. Recovery required via recoveryJobId "${input.trackingJob.jobId}".`,
      savePhase: 'RECOVERY_REQUIRED',
      vfsSaved: true,
      persistedToProject: false,
      recoveryRequired: true,
      recoveryJobId: input.trackingJob.jobId,
      vfsCommit,
      document: activeBuffer ? toEditorDocumentSummary(activeBuffer) : null,
    };
  }
}

async function reconcilePartialCommitJob(input: {
  persistenceStore: PersistenceDataStore;
  projectsStore: ProjectsDataStore;
  vfsStore: VfsDataStore;
  storage: VfsContentStorageAdapter;
  actor: EditorActor;
  projectId: string;
  fileId: string;
  trackingJob: PersistenceJobDocument;
  expectedProjectVersionOverride?: number;
  bufferManager: EditorBufferManager;
  sessionStore?: EditorSessionDataStore | null;
  nowMs?: number;
  nowIso: string;
}): Promise<SaveEditorDocumentOutcome> {
  const { trackingJob, persistenceStore, projectsStore, vfsStore, storage, projectId, fileId } =
    input;

  if (trackingJob.projectId !== projectId) {
    return {
      ok: false,
      status: 403,
      code: 'RECOVERY_JOB_PROJECT_MISMATCH',
      error: `Recovery job "${trackingJob.jobId}" does not belong to project "${projectId}".`,
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
      recoveryJobId: trackingJob.jobId,
    };
  }

  const vfsCommit = trackingJob.payload?.vfsSaveCommit as EditorVfsCommitRef | undefined;
  if (!vfsCommit || vfsCommit.fileId !== fileId) {
    return {
      ok: false,
      status: 409,
      code: 'RECOVERY_STATE_MISSING',
      error: `Recovery job "${trackingJob.jobId}" does not contain a valid VFS commit checkpoint for file "${fileId}".`,
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
      recoveryJobId: trackingJob.jobId,
    };
  }

  if (
    trackingJob.status === 'COMPLETED' &&
    trackingJob.payload?.savePhase === 'VFS_SAVED_PERSISTENCE_COMPLETED'
  ) {
    const activeBuffer = input.bufferManager.getBuffer(projectId, fileId);
    const prevResult = (trackingJob.result ?? {}) as {
      saveOperationId?: string | null;
      autoSnapshotId?: string | null;
    };
    return {
      ok: true,
      document: activeBuffer ? toEditorDocumentSummary(activeBuffer) : null,
      vfsSaved: true,
      vfsVersion: vfsCommit.vfsVersion,
      contentRevisionId: vfsCommit.contentRevisionId,
      contentHash: vfsCommit.contentHash,
      size: vfsCommit.size,
      persistedToProject: true,
      savePhase: 'VFS_SAVED_PERSISTENCE_COMPLETED',
      recoveryRequired: false,
      recoveryJobId: trackingJob.jobId,
      idempotentReplay: true,
      saveOperationId: prevResult.saveOperationId ?? null,
      autoSnapshotId: prevResult.autoSnapshotId ?? null,
    };
  }

  // Verify Phase 05 VFS state has NOT been externally superseded before finishing Phase 06
  const fileDoc = await vfsStore.getFileById(fileId);
  if (!fileDoc || fileDoc.projectId !== projectId) {
    return {
      ok: false,
      status: 404,
      code: 'RECOVERY_FILE_NOT_FOUND',
      error: `File "${fileId}" no longer exists in project "${projectId}"; cannot reconcile partial save.`,
      savePhase: 'RECOVERY_REQUIRED',
      vfsSaved: true,
      persistedToProject: false,
      recoveryRequired: true,
      recoveryJobId: trackingJob.jobId,
      vfsCommit,
    };
  }

  if (
    fileDoc.version !== vfsCommit.vfsVersion ||
    fileDoc.contentRevisionId !== vfsCommit.contentRevisionId
  ) {
    return {
      ok: false,
      status: 409,
      code: 'RECOVERY_STALE_VFS_STATE',
      error: `File "${fileDoc.name}" moved to v${fileDoc.version} (${fileDoc.contentRevisionId}) after partial commit v${vfsCommit.vfsVersion}; stale recovery job cannot overwrite newer VFS state.`,
      savePhase: 'RECOVERY_REQUIRED',
      currentVersion: fileDoc.version,
      vfsSaved: true,
      persistedToProject: false,
      recoveryRequired: true,
      recoveryJobId: trackingJob.jobId,
      vfsCommit,
    };
  }

  try {
    assertSafeVfsStorageKey(vfsCommit.storageKey, projectId);
  } catch (err) {
    return {
      ok: false,
      status: 409,
      code: 'VFS_RECOVERY_INTEGRITY_MISMATCH',
      error: err instanceof Error ? err.message : 'Unsafe storage key in recovery checkpoint.',
      savePhase: 'RECOVERY_REQUIRED',
      vfsSaved: true,
      persistedToProject: false,
      recoveryRequired: true,
      recoveryJobId: trackingJob.jobId,
      vfsCommit,
    };
  }

  const stored = await storage.getObject({
    projectId,
    storageKey: vfsCommit.storageKey,
  });
  if (!stored || computeSha256Hex(stored.content) !== vfsCommit.contentHash) {
    return {
      ok: false,
      status: 409,
      code: 'VFS_RECOVERY_INTEGRITY_MISMATCH',
      error: `Committed Storage object "${vfsCommit.storageKey}" is missing or failed SHA-256 verification during partial-commit reconciliation.`,
      savePhase: 'RECOVERY_REQUIRED',
      vfsSaved: true,
      persistedToProject: false,
      recoveryRequired: true,
      recoveryJobId: trackingJob.jobId,
      vfsCommit,
    };
  }

  const expectedProjectVersion =
    input.expectedProjectVersionOverride ?? vfsCommit.expectedProjectVersion;

  return executePhase06HandoffAndFinalize({
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    actor: input.actor,
    projectId,
    fileId,
    trackingJob,
    vfsCommit,
    expectedProjectVersion,
    autosaveIdempotencyKey: `edrec:${trackingJob.jobId}`,
    bufferManager: input.bufferManager,
    sessionStore: input.sessionStore,
    nowMs: input.nowMs,
    nowIso: input.nowIso,
  });
}

/**
 * Workstream B + D:
 * Saves an active editor buffer into Phase 05 VFS + Storage and completes
 * Phase 06 project persistence cleanly using durable partial-commit tracking.
 *
 * Guarantees:
 * - Enforces mandatory `expectedBufferRevision` for buffer saves (409 on missing/stale).
 * - Never returns `ok: true` if VFS committed (`vfsSaved: true`) and Phase 06 failed.
 * - Supports idempotent replay (`idempotencyKey`) & partial-commit reconciliation
 *   (`recoveryJobId`) without creating duplicate `crev_` revisions or deleting
 *   snapshot-protected Storage blobs.
 */
export async function saveEditorDocument(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  rawBody: unknown = {},
  options?: {
    bufferManager?: EditorBufferManager;
    persistenceStore?: PersistenceDataStore | null;
    sessionStore?: EditorSessionDataStore | null;
    nowMs?: number;
  }
): Promise<SaveEditorDocumentOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) {
    return {
      ...access,
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
    };
  }

  const parsed = saveDocumentRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SAVE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid save-document payload.',
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
    };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const persistenceStore = options?.persistenceStore ?? null;
  const persistRequested = parsed.data.persistToProject !== false;

  // 1. Explicit partial-commit recovery path (`recoveryJobId`)
  if (parsed.data.recoveryJobId) {
    if (!persistenceStore) {
      return {
        ok: false,
        status: 503,
        code: 'PERSISTENCE_STORE_UNAVAILABLE',
        error: 'Persistence store is required to reconcile a partial-commit recovery job.',
        savePhase: 'RECOVERY_REQUIRED',
        vfsSaved: false,
        persistedToProject: false,
        recoveryRequired: true,
        recoveryJobId: parsed.data.recoveryJobId,
      };
    }

    const activeBuf = bufferManager.getBuffer(projectId, fileId);
    if (
      activeBuf &&
      parsed.data.expectedBufferRevision !== undefined &&
      parsed.data.expectedBufferRevision !== activeBuf.bufferRevision
    ) {
      return {
        ok: false,
        status: 409,
        code: 'BUFFER_REVISION_CONFLICT',
        error: `Buffer revision conflict: expected rev ${parsed.data.expectedBufferRevision}, current is rev ${activeBuf.bufferRevision}.`,
        currentBufferRevision: activeBuf.bufferRevision,
        savePhase: 'RECOVERY_REQUIRED',
        vfsSaved: false,
        persistedToProject: false,
        recoveryRequired: true,
        recoveryJobId: parsed.data.recoveryJobId,
        document: toEditorDocumentSummary(activeBuf),
      };
    }

    const job = await persistenceStore.getJobById(parsed.data.recoveryJobId);
    if (!job) {
      return {
        ok: false,
        status: 404,
        code: 'RECOVERY_JOB_NOT_FOUND',
        error: `Recovery job "${parsed.data.recoveryJobId}" not found.`,
        savePhase: 'FAILED_BEFORE_VFS_COMMIT',
        vfsSaved: false,
        persistedToProject: false,
        recoveryRequired: false,
      };
    }

    return reconcilePartialCommitJob({
      persistenceStore,
      projectsStore,
      vfsStore,
      storage,
      actor,
      projectId,
      fileId,
      trackingJob: job,
      expectedProjectVersionOverride: parsed.data.expectedProjectVersion,
      bufferManager,
      sessionStore: options?.sessionStore,
      nowMs,
      nowIso,
    });
  }

  // 2. Idempotency replay / automatic partial-commit recovery via caller idempotencyKey
  if (parsed.data.idempotencyKey && persistenceStore) {
    const existingPipelineJob = await persistenceStore.findJobByIdempotencyKey(
      projectId,
      'AUTOSAVE',
      `edpipe:${parsed.data.idempotencyKey}`
    );
    if (
      existingPipelineJob &&
      (existingPipelineJob.payload?.savePhase === 'VFS_SAVED_PERSISTENCE_COMPLETED' ||
        existingPipelineJob.payload?.savePhase === 'RECOVERY_REQUIRED' ||
        existingPipelineJob.payload?.savePhase === 'VFS_SAVED_PERSISTENCE_PENDING')
    ) {
      return reconcilePartialCommitJob({
        persistenceStore,
        projectsStore,
        vfsStore,
        storage,
        actor,
        projectId,
        fileId,
        trackingJob: existingPipelineJob,
        expectedProjectVersionOverride: parsed.data.expectedProjectVersion,
        bufferManager,
        sessionStore: options?.sessionStore,
        nowMs,
        nowIso,
      });
    }
  }

  // 3. Normal save requires an open buffer & mandatory expectedBufferRevision
  const buffer = bufferManager.getBuffer(projectId, fileId);
  if (!buffer) {
    return {
      ok: false,
      status: 404,
      code: 'DOCUMENT_NOT_OPEN',
      error: `File "${fileId}" is not currently open in the editor.`,
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
    };
  }

  if (parsed.data.expectedBufferRevision === undefined) {
    return {
      ok: false,
      status: 409,
      code: 'BUFFER_REVISION_CONFLICT',
      error: `Missing required expectedBufferRevision for save operation (current rev ${buffer.bufferRevision}).`,
      currentBufferRevision: buffer.bufferRevision,
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
      document: toEditorDocumentSummary(buffer),
    };
  }

  if (parsed.data.expectedBufferRevision !== buffer.bufferRevision) {
    return {
      ok: false,
      status: 409,
      code: 'BUFFER_REVISION_CONFLICT',
      error: `Buffer revision conflict: expected rev ${parsed.data.expectedBufferRevision}, current is rev ${buffer.bufferRevision}.`,
      currentBufferRevision: buffer.bufferRevision,
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
      document: toEditorDocumentSummary(buffer),
    };
  }

  if (persistRequested && !persistenceStore) {
    return {
      ok: false,
      status: 503,
      code: 'PERSISTENCE_STORE_UNAVAILABLE',
      error:
        'Phase 06 persistence store is required when persistToProject is enabled. Pass persistToProject: false for VFS-only save or configure Firestore persistence.',
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
      document: toEditorDocumentSummary(buffer),
    };
  }

  // Snapshot buffer state atomically before async Phase 05 / Phase 06 writes
  const saveContent = buffer.content;
  const expectedVfsVersion = parsed.data.expectedVfsVersion ?? buffer.baseVfsVersion;
  const latestProject = (await projectsStore.getProjectById(projectId)) ?? access.project;
  const targetExpectedProjectVersion = parsed.data.expectedProjectVersion ?? latestProject.version;

  let trackingJob: PersistenceJobDocument | null = null;
  if (persistRequested && persistenceStore) {
    const enq = await enqueuePersistenceJob(persistenceStore, {
      projectId,
      ownerUid: access.project.ownerUid,
      requestedByUid: actor.uid,
      jobType: 'AUTOSAVE',
      idempotencyKey: parsed.data.idempotencyKey
        ? `edpipe:${parsed.data.idempotencyKey}`
        : `edpipe:${fileId}:${randomBytes(6).toString('hex')}`,
      payload: {
        kind: 'EDITOR_SAVE_PIPELINE',
        fileId,
        expectedVfsVersion,
        expectedProjectVersion: targetExpectedProjectVersion,
        savePhase: 'NOT_STARTED',
      },
      nowMs,
    });
    trackingJob = enq.job;
  }

  // 4. Commit Phase 05 VFS + Firebase Storage (snapshot-retention protected)
  const vfsRes = await updateFileContent(
    projectsStore,
    vfsStore,
    storage,
    actor,
    projectId,
    fileId,
    {
      content: saveContent,
      contentEncoding: 'utf-8',
      expectedVersion: expectedVfsVersion,
    },
    undefined,
    persistenceStore
      ? (pId, storageKey) => isStorageKeyProtectedBySnapshots(persistenceStore, pId, storageKey)
      : undefined
  );

  if (!vfsRes.ok) {
    bufferManager.markSaveFailed(buffer, vfsRes.error, {
      conflictVfsVersion: vfsRes.currentVersion,
      nowIso,
    });
    if (trackingJob && persistenceStore) {
      await markTrackingJobPartialCommit(persistenceStore, trackingJob, {
        savePhase: 'FAILED_BEFORE_VFS_COMMIT',
        status: 'FAILED',
        errorCode: vfsRes.code,
        errorMessage: vfsRes.error,
        nowIso,
      }).catch(() => {});
    }
    return {
      ok: false,
      status: vfsRes.status,
      code: vfsRes.code,
      error: vfsRes.error,
      savePhase: 'FAILED_BEFORE_VFS_COMMIT',
      currentVersion: vfsRes.currentVersion,
      vfsSaved: false,
      persistedToProject: false,
      recoveryRequired: false,
      recoveryJobId: trackingJob?.jobId ?? null,
      document: toEditorDocumentSummary(buffer),
    };
  }

  // Mark buffer saved (preserves dirty=true if mid-flight edits modified buffer.content)
  await bufferManager.runWithDocumentLock(projectId, fileId, () => {
    bufferManager.markBufferSaved(buffer, {
      newContentRevisionId: vfsRes.file.contentRevisionId,
      newContentHash: vfsRes.contentHash,
      newVfsVersion: vfsRes.file.version,
      nowIso,
    });
  });

  await projectsStore.recordProjectActivity({
    activityId: `pact_${randomBytes(8).toString('hex')}`,
    projectId,
    ownerUid: access.project.ownerUid,
    actorUid: actor.uid,
    actorRole: actor.systemRole,
    eventType: 'PROJECT_UPDATED',
    metadata: {
      action: 'EDITOR_FILE_SAVED',
      fileId,
      fileName: vfsRes.file.name,
      vfsVersion: vfsRes.file.version,
      contentRevisionId: vfsRes.file.contentRevisionId,
      commitMessage: parsed.data.commitMessage ?? null,
    },
    createdAt: nowIso,
  });

  if (!persistRequested || !persistenceStore || !trackingJob) {
    if (options?.sessionStore && !buffer.dirty) {
      await clearBufferCheckpoint(
        options.sessionStore,
        projectId,
        access.project.ownerUid,
        fileId,
        { nowMs }
      ).catch(() => {});
    }
    return {
      ok: true,
      document: toEditorDocumentSummary(buffer),
      vfsSaved: true,
      vfsVersion: vfsRes.file.version,
      contentRevisionId: vfsRes.file.contentRevisionId,
      contentHash: vfsRes.contentHash,
      size: vfsRes.size,
      persistedToProject: false,
      savePhase: 'VFS_SAVED_PERSISTENCE_COMPLETED',
      recoveryRequired: false,
      recoveryJobId: null,
      idempotentReplay: false,
      saveOperationId: null,
      autoSnapshotId: null,
    };
  }

  const vfsCommit: EditorVfsCommitRef = {
    fileId,
    fileName: vfsRes.file.name,
    vfsVersion: vfsRes.file.version,
    contentRevisionId: vfsRes.file.contentRevisionId,
    storageKey: vfsRes.file.storageKey,
    contentHash: vfsRes.contentHash,
    size: vfsRes.size,
    expectedProjectVersion: targetExpectedProjectVersion,
    committedAt: nowIso,
  };

  trackingJob = await markTrackingJobPartialCommit(persistenceStore, trackingJob, {
    savePhase: 'VFS_SAVED_PERSISTENCE_PENDING',
    vfsSaveCommit: vfsCommit,
    status: 'RUNNING',
    nowIso,
  });

  return executePhase06HandoffAndFinalize({
    persistenceStore,
    projectsStore,
    vfsStore,
    storage,
    actor,
    projectId,
    fileId,
    trackingJob,
    vfsCommit,
    expectedProjectVersion: targetExpectedProjectVersion,
    autosaveIdempotencyKey: parsed.data.idempotencyKey
      ? `edauto:${parsed.data.idempotencyKey}`
      : `edauto:${trackingJob.jobId}`,
    bufferManager,
    sessionStore: options?.sessionStore,
    nowMs,
    nowIso,
  });
}

/**
 * Reconciles active editor buffers with VFS after an external modification or
 * Phase 06 snapshot restore. Clean buffers reload automatically; dirty buffers
 * flag `externalConflictDetected` unless explicitly reset via `forceReload`.
 */
export async function reconcileProjectBuffersAfterExternalChange(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  options?: { bufferManager?: EditorBufferManager; forceReloadCleanAndDirty?: boolean }
): Promise<{
  reloadedFileIds: string[];
  conflictedFileIds: string[];
  closedDeletedFileIds: string[];
}> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) {
    throw new Error(access.error);
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const openBuffers = bufferManager.listProjectBuffers(projectId);
  const reloadedFileIds: string[] = [];
  const conflictedFileIds: string[] = [];
  const closedDeletedFileIds: string[] = [];

  for (const buf of openBuffers) {
    const readRes = await readFileContent(
      projectsStore,
      vfsStore,
      storage,
      actor,
      projectId,
      buf.fileId
    );
    if (!readRes.ok || readRes.file.isBinary) {
      if (!buf.dirty || options?.forceReloadCleanAndDirty) {
        bufferManager.closeBuffer(projectId, buf.fileId);
        closedDeletedFileIds.push(buf.fileId);
      } else {
        bufferManager.markSaveFailed(buf, 'File was removed or replaced in VFS externally.');
        conflictedFileIds.push(buf.fileId);
      }
      continue;
    }

    const res = bufferManager.openOrGetBuffer({
      projectId,
      fileId: buf.fileId,
      ownerUid: readRes.file.ownerUid,
      virtualPath: readRes.file.path,
      fileName: readRes.file.name,
      languageId: buf.languageId,
      content: readRes.content,
      contentRevisionId: readRes.file.contentRevisionId,
      contentHash: readRes.contentHash,
      vfsVersion: readRes.file.version,
      forceReload: options?.forceReloadCleanAndDirty,
    });

    if (res.reloaded) reloadedFileIds.push(buf.fileId);
    if (res.conflictDetected) conflictedFileIds.push(buf.fileId);
  }

  return {
    reloadedFileIds,
    conflictedFileIds,
    closedDeletedFileIds,
  };
}
