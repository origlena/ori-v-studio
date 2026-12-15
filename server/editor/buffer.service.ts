import { randomBytes } from 'node:crypto';
import { computeSha256Hex } from '@/server/filesystem/path-utils';
import {
  EDITOR_LIMITS,
  type EditorBufferState,
  type EditorDocumentSummary,
  type EditorLanguageId,
  type LineEndingStyle,
} from './types';
import { computeLineOffsets } from './operations.service';

export function detectLineEnding(content: string): LineEndingStyle {
  return content.includes('\r\n') ? 'CRLF' : 'LF';
}

export function generateBufferId(): string {
  return `buf_${randomBytes(8).toString('hex')}`;
}

export function bufferKey(projectId: string, fileId: string): string {
  return `${projectId}::${fileId}`;
}

export function toEditorDocumentSummary(buffer: EditorBufferState): EditorDocumentSummary {
  return {
    bufferId: buffer.bufferId,
    projectId: buffer.projectId,
    fileId: buffer.fileId,
    virtualPath: buffer.virtualPath,
    fileName: buffer.fileName,
    languageId: buffer.languageId,
    lineCount: buffer.lineCount,
    byteLength: buffer.byteLength,
    lineEnding: buffer.lineEnding,
    contentHash: buffer.contentHash,
    baseContentRevisionId: buffer.baseContentRevisionId,
    baseContentHash: buffer.baseContentHash,
    baseVfsVersion: buffer.baseVfsVersion,
    bufferRevision: buffer.bufferRevision,
    dirty: buffer.dirty,
    conflictDetected: buffer.externalConflictDetected,
    externalModificationDetected: buffer.externalConflictDetected,
    externalVfsVersion: buffer.externalVfsVersion,
    canUndo: buffer.undoStack.length > 0,
    canRedo: buffer.redoStack.length > 0,
    undoDepth: buffer.undoStack.length,
    redoDepth: buffer.redoStack.length,
    lastSaveError: buffer.lastSaveError,
    openedAt: buffer.openedAt,
    updatedAt: buffer.updatedAt,
  };
}

export type AtomicBufferMutationFailure = {
  ok: false;
  status: 404 | 409;
  code: 'DOCUMENT_NOT_OPEN' | 'BUFFER_REVISION_CONFLICT';
  error: string;
  currentBufferRevision?: number;
};

export type AtomicBufferMutationOutcome<T> =
  | { ok: true; value: T; buffer: EditorBufferState }
  | AtomicBufferMutationFailure;

/**
 * Single-instance, per-project isolated in-memory active editor buffer registry.
 * Uses per-document serialized mutation locks + mandatory `expectedBufferRevision`
 * validation for all mutations. Stores working copies of open text documents only;
 * authoritative truth lives in Phase 05 (VFS + Storage) and Phase 06 (Sync/Snapshots).
 */
export class EditorBufferManager {
  private readonly buffers = new Map<string, EditorBufferState>();
  private readonly docLocks = new Map<string, Promise<void>>();

  /**
   * Serializes asynchronous read/mutate/save sequences per `(projectId, fileId)` so
   * concurrent requests cannot interleave against the same buffer state.
   */
  async runWithDocumentLock<T>(
    projectId: string,
    fileId: string,
    task: () => Promise<T> | T
  ): Promise<T> {
    const key = bufferKey(projectId, fileId);
    const previous = this.docLocks.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(
      () => current,
      () => current
    );
    this.docLocks.set(key, tail);

    await previous.catch(() => {});
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (this.docLocks.get(key) === tail) {
        this.docLocks.delete(key);
      }
    }
  }

  /**
   * Atomically validates that the document is open, `expectedBufferRevision` is
   * provided (never optional), and matches the current `buffer.bufferRevision`,
   * then executes `mutate` under the per-document lock.
   */
  async mutateBufferAtomic<T>(input: {
    projectId: string;
    fileId: string;
    expectedBufferRevision: number | undefined | null;
    mutate: (buffer: EditorBufferState) => T;
  }): Promise<AtomicBufferMutationOutcome<T>> {
    return this.runWithDocumentLock(input.projectId, input.fileId, () => {
      const buffer = this.getBuffer(input.projectId, input.fileId);
      if (!buffer) {
        return {
          ok: false as const,
          status: 404 as const,
          code: 'DOCUMENT_NOT_OPEN' as const,
          error: `File "${input.fileId}" is not open in an active editor buffer.`,
        };
      }

      if (
        typeof input.expectedBufferRevision !== 'number' ||
        !Number.isInteger(input.expectedBufferRevision) ||
        input.expectedBufferRevision < 1
      ) {
        return {
          ok: false as const,
          status: 409 as const,
          code: 'BUFFER_REVISION_CONFLICT' as const,
          error: `Missing required expectedBufferRevision: current buffer revision is rev ${buffer.bufferRevision}.`,
          currentBufferRevision: buffer.bufferRevision,
        };
      }

      if (input.expectedBufferRevision !== buffer.bufferRevision) {
        return {
          ok: false as const,
          status: 409 as const,
          code: 'BUFFER_REVISION_CONFLICT' as const,
          error: `Buffer revision conflict: expected rev ${input.expectedBufferRevision}, current is rev ${buffer.bufferRevision}.`,
          currentBufferRevision: buffer.bufferRevision,
        };
      }

      const value = input.mutate(buffer);
      return { ok: true as const, value, buffer };
    });
  }

  getBuffer(projectId: string, fileId: string): EditorBufferState | null {
    const found = this.buffers.get(bufferKey(projectId, fileId));
    if (!found) return null;
    return found;
  }

  listProjectBuffers(projectId: string): EditorBufferState[] {
    const items: EditorBufferState[] = [];
    for (const buf of this.buffers.values()) {
      if (buf.projectId === projectId) {
        items.push(buf);
      }
    }
    return items.sort((a, b) => a.virtualPath.localeCompare(b.virtualPath));
  }

  openOrGetBuffer(input: {
    projectId: string;
    fileId: string;
    ownerUid: string;
    virtualPath: string;
    fileName: string;
    languageId: EditorLanguageId;
    content: string;
    contentRevisionId: string;
    contentHash: string;
    vfsVersion: number;
    forceReload?: boolean;
    nowIso?: string;
  }): {
    buffer: EditorBufferState;
    created: boolean;
    reloaded: boolean;
    externalModificationDetected: boolean;
    conflictDetected: boolean;
  } {
    const key = bufferKey(input.projectId, input.fileId);
    const existing = this.buffers.get(key);
    const nowIso = input.nowIso ?? new Date().toISOString();

    if (existing) {
      existing.virtualPath = input.virtualPath;
      existing.fileName = input.fileName;
      existing.languageId = input.languageId;
      existing.lastAccessedAt = nowIso;

      const vfsChanged =
        existing.baseVfsVersion !== input.vfsVersion ||
        existing.baseContentRevisionId !== input.contentRevisionId ||
        existing.baseContentHash !== input.contentHash;

      if (vfsChanged) {
        if (!existing.dirty || input.forceReload) {
          this.resetBufferFromVfs(existing, {
            content: input.content,
            contentRevisionId: input.contentRevisionId,
            contentHash: input.contentHash,
            vfsVersion: input.vfsVersion,
            nowIso,
          });
          return {
            buffer: existing,
            created: false,
            reloaded: true,
            externalModificationDetected: false,
            conflictDetected: false,
          };
        }

        // Dirty buffer + external VFS change -> explicit conflict marker, never silent overwrite
        existing.externalConflictDetected = true;
        existing.externalVfsVersion = input.vfsVersion;
        existing.externalContentHash = input.contentHash;
        existing.updatedAt = nowIso;
        return {
          buffer: existing,
          created: false,
          reloaded: false,
          externalModificationDetected: true,
          conflictDetected: true,
        };
      }

      if (input.forceReload) {
        this.resetBufferFromVfs(existing, {
          content: input.content,
          contentRevisionId: input.contentRevisionId,
          contentHash: input.contentHash,
          vfsVersion: input.vfsVersion,
          nowIso,
        });
        return {
          buffer: existing,
          created: false,
          reloaded: true,
          externalModificationDetected: false,
          conflictDetected: false,
        };
      }

      return {
        buffer: existing,
        created: false,
        reloaded: false,
        externalModificationDetected: existing.externalConflictDetected,
        conflictDetected: existing.externalConflictDetected,
      };
    }

    this.evictCleanBufferIfAtCapacity(input.projectId);

    const lineOffsets = computeLineOffsets(input.content);
    const buf: EditorBufferState = {
      bufferId: generateBufferId(),
      projectId: input.projectId,
      fileId: input.fileId,
      ownerUid: input.ownerUid,
      virtualPath: input.virtualPath,
      fileName: input.fileName,
      languageId: input.languageId,
      content: input.content,
      lineOffsets,
      lineCount: lineOffsets.length,
      lineEnding: detectLineEnding(input.content),
      byteLength: Buffer.byteLength(input.content, 'utf8'),
      contentHash: computeSha256Hex(Buffer.from(input.content, 'utf8')),
      baseContentRevisionId: input.contentRevisionId,
      baseContentHash: input.contentHash,
      baseVfsVersion: input.vfsVersion,
      bufferRevision: 1,
      dirty: false,
      externalConflictDetected: false,
      externalVfsVersion: null,
      externalContentHash: null,
      undoStack: [],
      redoStack: [],
      lastSaveError: null,
      openedAt: nowIso,
      updatedAt: nowIso,
      lastAccessedAt: nowIso,
    };

    this.buffers.set(key, buf);
    return {
      buffer: buf,
      created: true,
      reloaded: false,
      externalModificationDetected: false,
      conflictDetected: false,
    };
  }

  /**
   * Restores a dirty draft from a verified recovery checkpoint after restart/eviction.
   * Undo/redo history is explicitly reset because history stacks are process-local.
   */
  restoreFromDirtyCheckpoint(input: {
    projectId: string;
    fileId: string;
    ownerUid: string;
    virtualPath: string;
    fileName: string;
    languageId: EditorLanguageId;
    dirtyContent: string;
    baseContentRevisionId: string;
    baseContentHash: string;
    baseVfsVersion: number;
    latestVfsVersion: number;
    latestVfsContentHash: string;
    nowIso?: string;
  }): EditorBufferState {
    const key = bufferKey(input.projectId, input.fileId);
    const existing = this.buffers.get(key);
    const nowIso = input.nowIso ?? new Date().toISOString();

    if (!existing) {
      this.evictCleanBufferIfAtCapacity(input.projectId);
    }

    const lineOffsets = computeLineOffsets(input.dirtyContent);
    const contentHash = computeSha256Hex(Buffer.from(input.dirtyContent, 'utf8'));
    const hasExternalConflict =
      input.latestVfsVersion !== input.baseVfsVersion ||
      input.latestVfsContentHash !== input.baseContentHash;

    const restored: EditorBufferState = {
      bufferId: existing?.bufferId ?? generateBufferId(),
      projectId: input.projectId,
      fileId: input.fileId,
      ownerUid: input.ownerUid,
      virtualPath: input.virtualPath,
      fileName: input.fileName,
      languageId: input.languageId,
      content: input.dirtyContent,
      lineOffsets,
      lineCount: lineOffsets.length,
      lineEnding: detectLineEnding(input.dirtyContent),
      byteLength: Buffer.byteLength(input.dirtyContent, 'utf8'),
      contentHash,
      baseContentRevisionId: input.baseContentRevisionId,
      baseContentHash: input.baseContentHash,
      baseVfsVersion: input.baseVfsVersion,
      bufferRevision: existing ? existing.bufferRevision + 1 : 1,
      dirty: contentHash !== input.latestVfsContentHash,
      externalConflictDetected: hasExternalConflict,
      externalVfsVersion: hasExternalConflict ? input.latestVfsVersion : null,
      externalContentHash: hasExternalConflict ? input.latestVfsContentHash : null,
      undoStack: [],
      redoStack: [],
      lastSaveError: null,
      openedAt: existing?.openedAt ?? nowIso,
      updatedAt: nowIso,
      lastAccessedAt: nowIso,
    };

    this.buffers.set(key, restored);
    return restored;
  }

  private evictCleanBufferIfAtCapacity(projectId: string): void {
    const projectBuffers = this.listProjectBuffers(projectId);
    if (projectBuffers.length >= EDITOR_LIMITS.MAX_OPEN_BUFFERS_PER_PROJECT) {
      const cleanCandidate = projectBuffers
        .filter((b) => !b.dirty)
        .sort((a, b) => a.lastAccessedAt.localeCompare(b.lastAccessedAt))[0];
      if (!cleanCandidate) {
        throw new BufferCapacityError(
          `Maximum open buffers (${EDITOR_LIMITS.MAX_OPEN_BUFFERS_PER_PROJECT}) reached for project "${projectId}" and all open buffers have unsaved edits.`
        );
      }
      this.buffers.delete(bufferKey(cleanCandidate.projectId, cleanCandidate.fileId));
    }
  }

  updateBufferContent(
    buffer: EditorBufferState,
    input: {
      nextContent: string;
      nextLineOffsets?: number[];
      nowIso?: string;
    }
  ): EditorBufferState {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const offsets = input.nextLineOffsets ?? computeLineOffsets(input.nextContent);
    const hash = computeSha256Hex(Buffer.from(input.nextContent, 'utf8'));

    buffer.content = input.nextContent;
    buffer.lineOffsets = offsets;
    buffer.lineCount = offsets.length;
    buffer.lineEnding = detectLineEnding(input.nextContent);
    buffer.byteLength = Buffer.byteLength(input.nextContent, 'utf8');
    buffer.contentHash = hash;
    buffer.dirty = hash !== buffer.baseContentHash;
    buffer.bufferRevision += 1;
    buffer.updatedAt = nowIso;
    buffer.lastAccessedAt = nowIso;
    return buffer;
  }

  markBufferSaved(
    buffer: EditorBufferState,
    input: {
      newContentRevisionId: string;
      newContentHash: string;
      newVfsVersion: number;
      nowIso?: string;
    }
  ): EditorBufferState {
    const nowIso = input.nowIso ?? new Date().toISOString();
    buffer.baseContentRevisionId = input.newContentRevisionId;
    buffer.baseContentHash = input.newContentHash;
    buffer.baseVfsVersion = input.newVfsVersion;
    buffer.dirty = buffer.contentHash !== input.newContentHash;
    buffer.externalConflictDetected = false;
    buffer.externalVfsVersion = null;
    buffer.externalContentHash = null;
    buffer.lastSaveError = null;
    buffer.updatedAt = nowIso;
    buffer.lastAccessedAt = nowIso;
    return buffer;
  }

  markSaveFailed(
    buffer: EditorBufferState,
    errorMessage: string,
    options?: { conflictVfsVersion?: number; nowIso?: string }
  ): EditorBufferState {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    buffer.lastSaveError = errorMessage.slice(0, 300);
    if (typeof options?.conflictVfsVersion === 'number') {
      buffer.externalConflictDetected = true;
      buffer.externalVfsVersion = options.conflictVfsVersion;
    }
    buffer.updatedAt = nowIso;
    return buffer;
  }

  private resetBufferFromVfs(
    buffer: EditorBufferState,
    input: {
      content: string;
      contentRevisionId: string;
      contentHash: string;
      vfsVersion: number;
      nowIso: string;
    }
  ): void {
    const offsets = computeLineOffsets(input.content);
    const contentHash = computeSha256Hex(Buffer.from(input.content, 'utf8'));
    buffer.content = input.content;
    buffer.lineOffsets = offsets;
    buffer.lineCount = offsets.length;
    buffer.lineEnding = detectLineEnding(input.content);
    buffer.byteLength = Buffer.byteLength(input.content, 'utf8');
    buffer.contentHash = contentHash;
    buffer.baseContentRevisionId = input.contentRevisionId;
    buffer.baseContentHash = input.contentHash;
    buffer.baseVfsVersion = input.vfsVersion;
    buffer.bufferRevision += 1;
    buffer.dirty = false;
    buffer.externalConflictDetected = false;
    buffer.externalVfsVersion = null;
    buffer.externalContentHash = null;
    buffer.undoStack = [];
    buffer.redoStack = [];
    buffer.lastSaveError = null;
    buffer.updatedAt = input.nowIso;
    buffer.lastAccessedAt = input.nowIso;
  }

  closeBuffer(projectId: string, fileId: string): boolean {
    return this.buffers.delete(bufferKey(projectId, fileId));
  }

  closeAllProjectBuffers(projectId: string): number {
    let closed = 0;
    for (const [key, buf] of Array.from(this.buffers.entries())) {
      if (buf.projectId === projectId) {
        this.buffers.delete(key);
        closed += 1;
      }
    }
    return closed;
  }

  clearAll(): void {
    this.buffers.clear();
    this.docLocks.clear();
  }
}

export class BufferCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BufferCapacityError';
  }
}

export const defaultEditorBufferManager = new EditorBufferManager();

