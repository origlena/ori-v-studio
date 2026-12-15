import { createHash, randomBytes } from 'node:crypto';
import type { ProjectsDataStore } from '@/server/projects/types';
import type { VfsContentStorageAdapter, VfsDataStore } from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import { buildVirtualPathForFile, computeSha256Hex } from '@/server/filesystem/path-utils';
import { readFileContent } from '@/server/filesystem/content.service';
import {
  DEFAULT_EDITOR_PREFERENCES,
  EDITOR_CHECKPOINT_LIMITS,
  type BufferCheckpointReason,
  type DirtyBufferCheckpointRecord,
  type EditorActor,
  type EditorDocumentSummary,
  type EditorSessionDataStore,
  type EditorSessionDocument,
  type LanguageConfigurationSpec,
} from './types';
import {
  type EditorBufferManager,
  defaultEditorBufferManager,
  toEditorDocumentSummary,
} from './buffer.service';
import { buildEditorSessionId } from './firestore-adapter';
import { detectLanguageId, getLanguageConfiguration } from './language.service';
import {
  checkpointBufferRequestSchema,
  recoverCheckpointRequestSchema,
} from './validation';

export interface DirtyCheckpointSummary {
  checkpointId: string;
  projectId: string;
  fileId: string;
  virtualPath: string;
  fileName: string;
  baseVfsVersion: number;
  baseContentRevisionId: string;
  bufferRevision: number;
  contentHash: string;
  byteLength: number;
  reason: BufferCheckpointReason;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export type CheckpointBufferOutcome =
  | {
      ok: true;
      checkpointed: boolean;
      reason?: 'BUFFER_CLEAN';
      checkpoint: DirtyCheckpointSummary | null;
      prunedExpiredFileIds: string[];
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 413;
      code: string;
      error: string;
      currentBufferRevision?: number;
    };

export type InspectCheckpointOutcome =
  | {
      ok: true;
      hasCheckpoint: boolean;
      checkpoint: DirtyCheckpointSummary | null;
      corruptedCleaned: boolean;
      expiredCleaned: boolean;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      code: string;
      error: string;
    };

export type RecoverDirtyBufferOutcome =
  | {
      ok: true;
      recovered: boolean;
      idempotentReplay: boolean;
      undoHistoryLost: true;
      historyRecoveryNote: string;
      conflictDetected: boolean;
      document: EditorDocumentSummary;
      content: string;
      languageConfig: LanguageConfigurationSpec;
      checkpoint: DirtyCheckpointSummary;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 422;
      code: string;
      error: string;
      baseVfsVersion?: number;
      newerVfsVersion?: number;
      newerContentRevisionId?: string;
    };

function createEmptySession(
  projectId: string,
  ownerUid: string,
  nowIso: string
): EditorSessionDocument {
  return {
    sessionId: buildEditorSessionId(projectId, ownerUid),
    projectId,
    ownerUid,
    activeFileId: null,
    openTabs: [],
    perFileViewStates: {},
    splitLayout: {
      mode: 'single',
      secondaryFileId: null,
      splitRatio: 0.5,
    },
    preferences: { ...DEFAULT_EDITOR_PREFERENCES },
    recoveryCheckpoints: {},
    version: 0,
    lastActiveAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function computeCheckpointIntegrityChecksum(input: {
  checkpointId: string;
  projectId: string;
  fileId: string;
  ownerUid: string;
  baseVfsVersion: number;
  baseContentRevisionId: string;
  baseContentHash: string;
  bufferRevision: number;
  contentHash: string;
  expiresAt: string;
}): string {
  const canonical = JSON.stringify({
    checkpointId: input.checkpointId,
    projectId: input.projectId,
    fileId: input.fileId,
    ownerUid: input.ownerUid,
    baseVfsVersion: input.baseVfsVersion,
    baseContentRevisionId: input.baseContentRevisionId,
    baseContentHash: input.baseContentHash,
    bufferRevision: input.bufferRevision,
    contentHash: input.contentHash,
    expiresAt: input.expiresAt,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function verifyCheckpointIntegrity(record: DirtyBufferCheckpointRecord): boolean {
  if (typeof record.content !== 'string' || typeof record.contentHash !== 'string') {
    return false;
  }
  const actualContentHash = computeSha256Hex(Buffer.from(record.content, 'utf8'));
  if (actualContentHash !== record.contentHash) {
    return false;
  }
  const actualBytes = Buffer.byteLength(record.content, 'utf8');
  if (actualBytes !== record.byteLength) {
    return false;
  }
  const expectedChecksum = computeCheckpointIntegrityChecksum({
    checkpointId: record.checkpointId,
    projectId: record.projectId,
    fileId: record.fileId,
    ownerUid: record.ownerUid,
    baseVfsVersion: record.baseVfsVersion,
    baseContentRevisionId: record.baseContentRevisionId,
    baseContentHash: record.baseContentHash,
    bufferRevision: record.bufferRevision,
    contentHash: record.contentHash,
    expiresAt: record.expiresAt,
  });
  return expectedChecksum === record.integrityChecksum;
}

export function isCheckpointExpired(
  record: DirtyBufferCheckpointRecord,
  nowMs: number
): boolean {
  const expMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(expMs)) return true;
  return expMs <= nowMs;
}

function toCheckpointSummary(
  record: DirtyBufferCheckpointRecord
): DirtyCheckpointSummary {
  return {
    checkpointId: record.checkpointId,
    projectId: record.projectId,
    fileId: record.fileId,
    virtualPath: record.virtualPath,
    fileName: record.fileName,
    baseVfsVersion: record.baseVfsVersion,
    baseContentRevisionId: record.baseContentRevisionId,
    bufferRevision: record.bufferRevision,
    contentHash: record.contentHash,
    byteLength: record.byteLength,
    reason: record.reason,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
  };
}

async function mutateSessionCheckpointsWithRetry(
  sessionStore: EditorSessionDataStore,
  projectId: string,
  ownerUid: string,
  nowIso: string,
  mutate: (
    checkpoints: Record<string, DirtyBufferCheckpointRecord>
  ) =>
    | { ok: true; next: Record<string, DirtyBufferCheckpointRecord>; changed: boolean }
    | {
        ok: false;
        status: 409 | 413;
        code: string;
        error: string;
      }
): Promise<
  | { ok: true; session: EditorSessionDocument }
  | { ok: false; status: 409 | 413; code: string; error: string }
> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const existing =
      (await sessionStore.getSession(projectId, ownerUid)) ??
      createEmptySession(projectId, ownerUid, nowIso);
    const currentCheckpoints = structuredClone(existing.recoveryCheckpoints ?? {});
    const res = mutate(currentCheckpoints);
    if (!res.ok) return res;
    if (!res.changed) {
      return { ok: true, session: existing };
    }

    const candidate: EditorSessionDocument = {
      ...existing,
      recoveryCheckpoints: res.next,
      updatedAt: nowIso,
      lastActiveAt: nowIso,
    };
    const saved = await sessionStore.upsertSessionTransactional({
      session: candidate,
      expectedVersion: existing.version,
    });
    if (saved.ok) {
      return { ok: true, session: saved.session };
    }
  }

  return {
    ok: false,
    status: 409,
    code: 'SESSION_VERSION_CONFLICT',
    error: 'Concurrent editor session update prevented saving checkpoint; please retry.',
  };
}

function pruneExpiredFromMap(
  checkpoints: Record<string, DirtyBufferCheckpointRecord>,
  nowMs: number
): { next: Record<string, DirtyBufferCheckpointRecord>; prunedFileIds: string[] } {
  const next: Record<string, DirtyBufferCheckpointRecord> = {};
  const prunedFileIds: string[] = [];
  for (const [fId, rec] of Object.entries(checkpoints)) {
    if (isCheckpointExpired(rec, nowMs)) {
      prunedFileIds.push(fId);
    } else {
      next[fId] = rec;
    }
  }
  return { next, prunedFileIds };
}

/**
 * Workstream C — Bounded, deliberate dirty-buffer crash recovery checkpoint.
 * Does NOT write on every keystroke; verifies bounded byte/count quotas,
 * SHA-256 content hashes, and canonical integrity checksums.
 */
export async function checkpointEditorBuffer(
  projectsStore: ProjectsDataStore,
  sessionStore: EditorSessionDataStore,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  rawBody: unknown = {},
  options?: { bufferManager?: EditorBufferManager; nowMs?: number }
): Promise<CheckpointBufferOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const parsed = checkpointBufferRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CHECKPOINT_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid checkpoint payload.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttlMs = parsed.data.ttlMs ?? EDITOR_CHECKPOINT_LIMITS.DEFAULT_TTL_MS;
  const targetUid = access.project.ownerUid;

  const buffer = bufferManager.getBuffer(projectId, fileId);
  if (!buffer) {
    return {
      ok: false,
      status: 404,
      code: 'DOCUMENT_NOT_OPEN',
      error: `File "${fileId}" is not currently open in the editor.`,
    };
  }

  if (
    parsed.data.expectedBufferRevision !== undefined &&
    parsed.data.expectedBufferRevision !== buffer.bufferRevision
  ) {
    return {
      ok: false,
      status: 409,
      code: 'BUFFER_REVISION_CONFLICT',
      error: `Buffer revision conflict: expected rev ${parsed.data.expectedBufferRevision}, current is rev ${buffer.bufferRevision}.`,
      currentBufferRevision: buffer.bufferRevision,
    };
  }

  // Snapshot buffer fields deterministically before awaiting async store
  const snapshotContent = buffer.content;
  const snapshotByteLength = Buffer.byteLength(snapshotContent, 'utf8');
  const snapshotContentHash = computeSha256Hex(Buffer.from(snapshotContent, 'utf8'));
  const snapshotDirty = buffer.dirty && snapshotContentHash !== buffer.baseContentHash;
  const snapshotVirtualPath = buffer.virtualPath;
  const snapshotFileName = buffer.fileName;
  const snapshotLanguageId = buffer.languageId;
  const snapshotBaseVfsVersion = buffer.baseVfsVersion;
  const snapshotBaseContentRevisionId = buffer.baseContentRevisionId;
  const snapshotBaseContentHash = buffer.baseContentHash;
  const snapshotBufferRevision = buffer.bufferRevision;

  if (!snapshotDirty) {
    let prunedExpiredFileIds: string[] = [];
    await mutateSessionCheckpointsWithRetry(
      sessionStore,
      projectId,
      targetUid,
      nowIso,
      (checkpoints) => {
        const hadFile = fileId in checkpoints;
        const { next, prunedFileIds } = pruneExpiredFromMap(checkpoints, nowMs);
        prunedExpiredFileIds = prunedFileIds;
        if (hadFile && next[fileId]) {
          delete next[fileId];
          return { ok: true, next, changed: true };
        }
        return {
          ok: true,
          next,
          changed: prunedFileIds.length > 0 || hadFile,
        };
      }
    );

    return {
      ok: true,
      checkpointed: false,
      reason: 'BUFFER_CLEAN',
      checkpoint: null,
      prunedExpiredFileIds,
    };
  }

  if (snapshotByteLength > EDITOR_CHECKPOINT_LIMITS.MAX_CHECKPOINT_CONTENT_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'CHECKPOINT_SIZE_LIMIT_EXCEEDED',
      error: `Dirty buffer size (${snapshotByteLength} bytes) exceeds maximum recovery checkpoint limit (${EDITOR_CHECKPOINT_LIMITS.MAX_CHECKPOINT_CONTENT_BYTES} bytes).`,
    };
  }

  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const checkpointId = `bchk_${randomBytes(8).toString('hex')}`;
  const reason: BufferCheckpointReason = parsed.data.reason ?? 'manual';
  const integrityChecksum = computeCheckpointIntegrityChecksum({
    checkpointId,
    projectId,
    fileId,
    ownerUid: targetUid,
    baseVfsVersion: snapshotBaseVfsVersion,
    baseContentRevisionId: snapshotBaseContentRevisionId,
    baseContentHash: snapshotBaseContentHash,
    bufferRevision: snapshotBufferRevision,
    contentHash: snapshotContentHash,
    expiresAt,
  });

  let prunedExpiredFileIds: string[] = [];
  let createdRecord: DirtyBufferCheckpointRecord | null = null;

  const saveRes = await mutateSessionCheckpointsWithRetry(
    sessionStore,
    projectId,
    targetUid,
    nowIso,
    (checkpoints) => {
      const { next, prunedFileIds } = pruneExpiredFromMap(checkpoints, nowMs);
      prunedExpiredFileIds = prunedFileIds;

      const existingForFile = next[fileId];
      const otherKeys = Object.keys(next).filter((k) => k !== fileId);

      if (otherKeys.length >= EDITOR_CHECKPOINT_LIMITS.MAX_CHECKPOINTS_PER_SESSION) {
        return {
          ok: false,
          status: 409,
          code: 'CHECKPOINT_QUOTA_EXCEEDED',
          error: `Maximum dirty buffer checkpoints (${EDITOR_CHECKPOINT_LIMITS.MAX_CHECKPOINTS_PER_SESSION}) reached for project "${projectId}". Save or discard pending files first.`,
        };
      }

      const otherTotalBytes = otherKeys.reduce(
        (sum, k) => sum + (next[k]?.byteLength ?? 0),
        0
      );
      if (
        otherTotalBytes + snapshotByteLength >
        EDITOR_CHECKPOINT_LIMITS.MAX_SESSION_CHECKPOINTS_TOTAL_BYTES
      ) {
        return {
          ok: false,
          status: 413,
          code: 'CHECKPOINT_QUOTA_EXCEEDED',
          error: `Total session checkpoint size (${otherTotalBytes + snapshotByteLength} bytes) exceeds safe document budget (${EDITOR_CHECKPOINT_LIMITS.MAX_SESSION_CHECKPOINTS_TOTAL_BYTES} bytes).`,
        };
      }

      const record: DirtyBufferCheckpointRecord = {
        checkpointId,
        projectId,
        fileId,
        ownerUid: targetUid,
        virtualPath: snapshotVirtualPath,
        fileName: snapshotFileName,
        languageId: snapshotLanguageId,
        baseVfsVersion: snapshotBaseVfsVersion,
        baseContentRevisionId: snapshotBaseContentRevisionId,
        baseContentHash: snapshotBaseContentHash,
        bufferRevision: snapshotBufferRevision,
        content: snapshotContent,
        contentHash: snapshotContentHash,
        byteLength: snapshotByteLength,
        integrityChecksum,
        reason,
        lastRecoveryId: null,
        createdAt: existingForFile?.createdAt ?? nowIso,
        updatedAt: nowIso,
        expiresAt,
      };
      createdRecord = record;
      next[fileId] = record;
      return { ok: true, next, changed: true };
    }
  );

  if (!saveRes.ok) {
    return saveRes;
  }

  return {
    ok: true,
    checkpointed: true,
    checkpoint: createdRecord ? toCheckpointSummary(createdRecord) : null,
    prunedExpiredFileIds,
  };
}

/**
 * Inspects whether a valid recovery checkpoint exists for a file, cleaning up
 * expired or corrupted records automatically.
 */
export async function getDirtyBufferCheckpoint(
  projectsStore: ProjectsDataStore,
  sessionStore: EditorSessionDataStore,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  options?: { nowMs?: number }
): Promise<InspectCheckpointOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const targetUid = access.project.ownerUid;
  const session = await sessionStore.getSession(projectId, targetUid);
  const rec = session?.recoveryCheckpoints?.[fileId];

  if (!rec) {
    return {
      ok: true,
      hasCheckpoint: false,
      checkpoint: null,
      corruptedCleaned: false,
      expiredCleaned: false,
    };
  }

  if (isCheckpointExpired(rec, nowMs)) {
    await clearBufferCheckpoint(sessionStore, projectId, targetUid, fileId, { nowMs });
    return {
      ok: true,
      hasCheckpoint: false,
      checkpoint: null,
      corruptedCleaned: false,
      expiredCleaned: true,
    };
  }

  if (!verifyCheckpointIntegrity(rec)) {
    await mutateSessionCheckpointsWithRetry(
      sessionStore,
      projectId,
      targetUid,
      nowIso,
      (checkpoints) => {
        delete checkpoints[fileId];
        return { ok: true, next: checkpoints, changed: true };
      }
    );
    return {
      ok: true,
      hasCheckpoint: false,
      checkpoint: null,
      corruptedCleaned: true,
      expiredCleaned: false,
    };
  }

  return {
    ok: true,
    hasCheckpoint: true,
    checkpoint: toCheckpointSummary(rec),
    corruptedCleaned: false,
    expiredCleaned: false,
  };
}

/**
 * Restores dirty buffer content from a verified crash recovery checkpoint.
 * - Rejects & cleans expired checkpoints.
 * - Rejects & quarantines corrupted checkpoints (SHA-256 mismatch).
 * - Checks Phase 05 VFS version & never overwrites newer VFS content.
 * - Idempotent when invoked repeatedly for the same recovery operation.
 * - Explicitly documents that undo/redo stacks are NOT restored across restarts.
 */
export async function restoreDirtyBufferFromCheckpoint(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  sessionStore: EditorSessionDataStore,
  actor: EditorActor,
  projectId: string,
  fileId: string,
  rawBody: unknown = {},
  options?: { bufferManager?: EditorBufferManager; nowMs?: number }
): Promise<RecoverDirtyBufferOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const parsed = recoverCheckpointRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RECOVERY_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid checkpoint recovery payload.',
    };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const targetUid = access.project.ownerUid;
  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;

  const session = await sessionStore.getSession(projectId, targetUid);
  const checkpoint = session?.recoveryCheckpoints?.[fileId];
  if (!checkpoint) {
    return {
      ok: false,
      status: 404,
      code: 'CHECKPOINT_NOT_FOUND',
      error: `No dirty buffer recovery checkpoint exists for file "${fileId}".`,
    };
  }

  if (isCheckpointExpired(checkpoint, nowMs)) {
    await mutateSessionCheckpointsWithRetry(
      sessionStore,
      projectId,
      targetUid,
      nowIso,
      (checkpoints) => {
        const { next } = pruneExpiredFromMap(checkpoints, nowMs);
        delete next[fileId];
        return { ok: true, next, changed: true };
      }
    );
    return {
      ok: false,
      status: 409,
      code: 'CHECKPOINT_EXPIRED',
      error: `Recovery checkpoint "${checkpoint.checkpointId}" expired at ${checkpoint.expiresAt} and has been cleaned up.`,
    };
  }

  if (!verifyCheckpointIntegrity(checkpoint)) {
    await mutateSessionCheckpointsWithRetry(
      sessionStore,
      projectId,
      targetUid,
      nowIso,
      (checkpoints) => {
        delete checkpoints[fileId];
        return { ok: true, next: checkpoints, changed: true };
      }
    );
    return {
      ok: false,
      status: 422,
      code: 'CHECKPOINT_CORRUPTED',
      error: `Recovery checkpoint "${checkpoint.checkpointId}" failed SHA-256 integrity verification and was removed to prevent corruption.`,
    };
  }

  // Load authoritative Phase 05 VFS state & Storage object
  const readRes = await readFileContent(
    projectsStore,
    vfsStore,
    storage,
    actor,
    projectId,
    fileId
  );
  if (!readRes.ok) {
    if (readRes.status === 404) {
      await clearBufferCheckpoint(sessionStore, projectId, targetUid, fileId, { nowMs });
    }
    return {
      ok: false,
      status: readRes.status === 500 ? 409 : readRes.status,
      code: readRes.code,
      error: readRes.error,
    };
  }

  const vfsMovedForward =
    readRes.file.version !== checkpoint.baseVfsVersion ||
    readRes.file.contentRevisionId !== checkpoint.baseContentRevisionId ||
    readRes.contentHash !== checkpoint.baseContentHash;

  if (vfsMovedForward && !parsed.data.loadAsConflictedBuffer) {
    return {
      ok: false,
      status: 409,
      code: 'CHECKPOINT_VFS_CONFLICT',
      error: `Authoritative VFS file "${readRes.file.name}" advanced to v${readRes.file.version} (${readRes.file.contentRevisionId}) after checkpoint v${checkpoint.baseVfsVersion}. Newer VFS content will NOT be overwritten; pass loadAsConflictedBuffer: true to inspect as a conflicted draft.`,
      baseVfsVersion: checkpoint.baseVfsVersion,
      newerVfsVersion: readRes.file.version,
      newerContentRevisionId: readRes.file.contentRevisionId,
    };
  }

  const dirs = await vfsStore.listDirectoriesByProject(projectId);
  const dirsById = new Map(dirs.map((d) => [d.directoryId, d]));
  const virtualPath = buildVirtualPathForFile(readRes.file.name, readRes.file.directoryId, dirsById);
  const languageId = detectLanguageId({
    fileName: readRes.file.name,
    extension: readRes.file.extension,
    explicitLanguageId: checkpoint.languageId,
  });
  const recoveryToken = parsed.data.recoveryId ?? checkpoint.checkpointId;

  return bufferManager.runWithDocumentLock(projectId, fileId, async () => {
    const existingBuf = bufferManager.getBuffer(projectId, fileId);
    if (
      existingBuf &&
      existingBuf.contentHash === checkpoint.contentHash &&
      existingBuf.baseVfsVersion === checkpoint.baseVfsVersion &&
      checkpoint.lastRecoveryId === recoveryToken
    ) {
      return {
        ok: true as const,
        recovered: true,
        idempotentReplay: true,
        undoHistoryLost: true as const,
        historyRecoveryNote:
          'Undo/redo history stacks are process-local and are NOT recovered across server restarts.',
        conflictDetected: existingBuf.externalConflictDetected,
        document: toEditorDocumentSummary(existingBuf),
        content: existingBuf.content,
        languageConfig: getLanguageConfiguration(existingBuf.languageId),
        checkpoint: toCheckpointSummary(checkpoint),
      };
    }

    const restored = bufferManager.restoreFromDirtyCheckpoint({
      projectId,
      fileId,
      ownerUid: readRes.file.ownerUid,
      virtualPath,
      fileName: readRes.file.name,
      languageId,
      dirtyContent: checkpoint.content,
      baseContentRevisionId: checkpoint.baseContentRevisionId,
      baseContentHash: checkpoint.baseContentHash,
      baseVfsVersion: checkpoint.baseVfsVersion,
      latestVfsVersion: readRes.file.version,
      latestVfsContentHash: readRes.contentHash,
      nowIso,
    });

    await mutateSessionCheckpointsWithRetry(
      sessionStore,
      projectId,
      targetUid,
      nowIso,
      (checkpoints) => {
        const rec = checkpoints[fileId];
        if (!rec || rec.checkpointId !== checkpoint.checkpointId) {
          return { ok: true, next: checkpoints, changed: false };
        }
        checkpoints[fileId] = {
          ...rec,
          lastRecoveryId: recoveryToken,
          updatedAt: nowIso,
        };
        return { ok: true, next: checkpoints, changed: true };
      }
    );

    return {
      ok: true as const,
      recovered: true,
      idempotentReplay: false,
      undoHistoryLost: true as const,
      historyRecoveryNote:
        'Undo/redo history stacks are process-local and are NOT recovered across server restarts.',
      conflictDetected: restored.externalConflictDetected,
      document: toEditorDocumentSummary(restored),
      content: restored.content,
      languageConfig: getLanguageConfiguration(restored.languageId),
      checkpoint: toCheckpointSummary(checkpoint),
    };
  });
}

export async function clearBufferCheckpoint(
  sessionStore: EditorSessionDataStore,
  projectId: string,
  ownerUid: string,
  fileId: string,
  options?: { nowMs?: number }
): Promise<{ cleared: boolean }> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let hadTarget = false;

  await mutateSessionCheckpointsWithRetry(
    sessionStore,
    projectId,
    ownerUid,
    nowIso,
    (checkpoints) => {
      const { next, prunedFileIds } = pruneExpiredFromMap(checkpoints, nowMs);
      if (fileId in next) {
        hadTarget = true;
        delete next[fileId];
      } else if (prunedFileIds.includes(fileId)) {
        hadTarget = true;
      }
      return {
        ok: true,
        next,
        changed: hadTarget || prunedFileIds.length > 0,
      };
    }
  );

  return { cleared: hadTarget };
}
