import test from 'node:test';
import assert from 'node:assert/strict';
import { EditorBufferManager } from '@/server/editor/buffer.service';
import {
  applyEditorDocumentEdits,
  closeEditorDocument,
  getEditorDocumentState,
  listActiveEditorDocuments,
  openEditorDocument,
  reconcileProjectBuffersAfterExternalChange,
  redoEditorDocument,
  saveEditorDocument,
  undoEditorDocument,
} from '@/server/editor/documents/document.service';
import { analyzeEditorDiagnostics } from '@/server/editor/diagnostics.service';
import { getEditorCompletions } from '@/server/editor/completion.service';
import {
  formatEditorDocument,
  getAndApplyCodeActions,
} from '@/server/editor/formatting.service';
import { updateEditorSession } from '@/server/editor/session.service';
import {
  assertEditorSingleInstanceTopology,
  evaluateEditorDeploymentReadiness,
  UnsupportedEditorTopologyError,
} from '@/server/editor/deployment-guardrail.service';
import {
  checkpointEditorBuffer,
  clearBufferCheckpoint,
  getDirtyBufferCheckpoint,
  restoreDirtyBufferFromCheckpoint,
} from '@/server/editor/checkpoint.service';
import { EDITOR_CHECKPOINT_LIMITS } from '@/server/editor/types';
import {
  createEditorCodeActionsRouteHandlers,
  createEditorDocumentCheckpointRouteHandlers,
  createEditorDocumentRecoverRouteHandlers,
  createEditorDocumentSaveRouteHandlers,
  createEditorDocumentsRouteHandlers,
  createEditorEditsRouteHandlers,
  createEditorFormatRouteHandlers,
  createEditorRedoRouteHandlers,
  createEditorUndoRouteHandlers,
} from '@/server/editor/route-handlers';
import { updateFileContent } from '@/server/filesystem/content.service';
import { computeSha256Hex } from '@/server/filesystem/path-utils';
import { createProjectSnapshot } from '@/server/persistence/snapshot.service';
import { restoreProjectFromSnapshot } from '@/server/persistence/restore.service';
import { executeProjectAutosave } from '@/server/persistence/autosave.service';
import { isStorageKeyProtectedBySnapshots } from '@/server/persistence/retention.service';
import { createSeededEditorEnvironment, makeNextReq } from './test-helpers';

/**
 * Phase 07 Final Reliability Audit — Data-Loss & Concurrency Test Suite.
 *
 * IMPORTANT: These tests use two separate EditorBufferManager instances to model
 * multi-instance Next.js deployments and process restarts honestly. Where the
 * current process-local architecture lacks shared state, the tests explicitly
 * assert and document the actual failure/data-loss behavior rather than mocking
 * distributed correctness.
 */

test('Audit C.1 — Cross-instance buffer visibility: Instance B cannot see Instance A buffers, edits, or live diagnostics (documents process-local limitation)', async () => {
  const env = await createSeededEditorEnvironment();
  const instanceA = new EditorBufferManager();
  const instanceB = new EditorBufferManager();

  // Instance A opens and introduces an unsaved TypeScript error in index.ts
  const openA = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: instanceA }
  );
  assert.equal(openA.ok, true);

  const editA = await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 9, column: 1 }, end: { line: 9, column: 1 } },
          text: 'const brokenOnA: number = "not-a-number";\n',
        },
      ],
    },
    { bufferManager: instanceA }
  );
  assert.equal(editA.ok, true);

  // Instance A diagnostics sees the live unsaved type error
  const diagA = await analyzeEditorDiagnostics(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: instanceA }
  );
  assert.equal(diagA.ok, true);
  if (diagA.ok) {
    assert.ok(diagA.errorCount >= 1, 'Instance A sees live dirty type error');
  }

  // Instance B has NO visibility into Instance A's open buffer -> 404 DOCUMENT_NOT_OPEN
  const stateB = await getEditorDocumentState(
    env.projectsStore,
    env.vfsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { bufferManager: instanceB }
  );
  assert.equal(stateB.ok, false);
  if (!stateB.ok) {
    assert.equal(stateB.status, 404);
    assert.equal(stateB.code, 'DOCUMENT_NOT_OPEN');
  }

  const editB = await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          text: '// edit routed to B\n',
        },
      ],
    },
    { bufferManager: instanceB }
  );
  assert.equal(editB.ok, false);
  if (!editB.ok) {
    assert.equal(editB.status, 404);
    assert.equal(editB.code, 'DOCUMENT_NOT_OPEN');
  }

  // Intelligence routed to Instance B silently falls back to stale VFS content (0 errors!)
  const diagB = await analyzeEditorDiagnostics(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: instanceB }
  );
  assert.equal(diagB.ok, true);
  if (diagB.ok) {
    assert.equal(
      diagB.errorCount,
      0,
      'Limitation confirmed: Instance B evaluates stale VFS file instead of Instance A dirty buffer'
    );
  }

  // Re-opening on Instance B creates divergent split-brain state at bufferRevision 1
  const openB = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: instanceB }
  );
  assert.equal(openB.ok, true);
  if (openB.ok && editA.ok) {
    assert.equal(openB.document.bufferRevision, 1);
    assert.equal(editA.document.bufferRevision, 2);
    assert.notEqual(openB.content, editA.content);
  }
});

test('Audit C.2 — Stale document versions: rejects stale bufferRevision, stale VFS version, and stale session version cleanly', async () => {
  const env = await createSeededEditorEnvironment();

  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager }
  );

  // Advance buffer to rev 2
  const firstEdit = await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          text: '// v2\n',
        },
      ],
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(firstEdit.ok, true);

  // Stale expectedBufferRevision on edits -> 409 BUFFER_REVISION_CONFLICT
  const staleEdit = await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          text: '// stale\n',
        },
      ],
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(staleEdit.ok, false);
  if (!staleEdit.ok) {
    assert.equal(staleEdit.status, 409);
    assert.equal(staleEdit.code, 'BUFFER_REVISION_CONFLICT');
    assert.equal(staleEdit.currentBufferRevision, 2);
  }

  // Stale expectedBufferRevision on undo -> 409 BUFFER_REVISION_CONFLICT
  const staleUndo = await undoEditorDocument(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { expectedBufferRevision: 1, steps: 1 },
    { bufferManager: env.bufferManager }
  );
  assert.equal(staleUndo.ok, false);
  if (!staleUndo.ok) {
    assert.equal(staleUndo.status, 409);
    assert.equal(staleUndo.code, 'BUFFER_REVISION_CONFLICT');
  }

  // External VFS update advances file to v2 -> saveEditorDocument detects stale baseVfsVersion (409) and preserves dirty edits
  const extVfs = await updateFileContent(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      content: 'export const fromOtherWriter = 99;\n',
      contentEncoding: 'utf-8',
      expectedVersion: 1,
    }
  );
  assert.equal(extVfs.ok, true);

  const staleSave = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { expectedBufferRevision: 2 },
    { bufferManager: env.bufferManager, persistenceStore: env.persistenceStore }
  );
  assert.equal(staleSave.ok, false);
  if (!staleSave.ok) {
    assert.equal(staleSave.status, 409);
    assert.equal(staleSave.code, 'FILE_VERSION_CONFLICT');
    assert.equal(staleSave.currentVersion, 2);
    assert.equal(staleSave.vfsSaved, false);
    assert.equal(staleSave.document?.dirty, true);
    assert.equal(staleSave.document?.conflictDetected, true);
  }

  // Stale editor session version -> 409 SESSION_VERSION_CONFLICT
  const s1 = await updateEditorSession(
    env.projectsStore,
    env.vfsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    { activeFileId: env.files.indexTs.fileId, expectedVersion: 0 }
  );
  assert.equal(s1.ok, true);
  const sStale = await updateEditorSession(
    env.projectsStore,
    env.vfsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    { activeFileId: env.files.mathTs.fileId, expectedVersion: 0 }
  );
  assert.equal(sStale.ok, false);
  if (!sStale.ok) {
    assert.equal(sStale.status, 409);
    assert.equal(sStale.code, 'SESSION_VERSION_CONFLICT');
  }
});

test('Audit C.3 — Concurrent edits, autocomplete, and diagnostics on single instance: mandatory optimistic lock prevents coordinate drift', async () => {
  const env = await createSeededEditorEnvironment();

  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager }
  );

  // 1. Two concurrent edits WITH expectedBufferRevision=1 -> exactly 1 wins, 1 receives 409
  const [r1, r2] = await Promise.all([
    applyEditorDocumentEdits(
      env.projectsStore,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      {
        expectedBufferRevision: 1,
        edits: [
          { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// A\n' },
        ],
      },
      { bufferManager: env.bufferManager }
    ),
    applyEditorDocumentEdits(
      env.projectsStore,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      {
        expectedBufferRevision: 1,
        edits: [
          { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// B\n' },
        ],
      },
      { bufferManager: env.bufferManager }
    ),
  ]);

  const succeeded = [r1, r2].filter((r) => r.ok);
  const conflicted = [r1, r2].filter((r) => !r.ok && r.code === 'BUFFER_REVISION_CONFLICT');
  assert.equal(succeeded.length, 1);
  assert.equal(conflicted.length, 1);

  // 2. Two concurrent edits WITHOUT expectedBufferRevision are REMEDIATED: both fail closed with 409 BUFFER_REVISION_CONFLICT
  const [u1, u2] = await Promise.all([
    applyEditorDocumentEdits(
      env.projectsStore,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      {
        edits: [
          { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: 'X' },
        ],
      },
      { bufferManager: env.bufferManager }
    ),
    applyEditorDocumentEdits(
      env.projectsStore,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      {
        edits: [
          { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: 'Y' },
        ],
      },
      { bufferManager: env.bufferManager }
    ),
  ]);
  assert.equal(u1.ok, false);
  assert.equal(u2.ok, false);
  if (!u1.ok) {
    assert.equal(u1.status, 409);
    assert.equal(u1.code, 'BUFFER_REVISION_CONFLICT');
    assert.equal(u1.currentBufferRevision, 2);
  }
  if (!u2.ok) {
    assert.equal(u2.status, 409);
    assert.equal(u2.code, 'BUFFER_REVISION_CONFLICT');
    assert.equal(u2.currentBufferRevision, 2);
  }

  // 3. Concurrent autocomplete + diagnostics + read requests on single instance succeed cleanly
  const [compRes, diagRes, stateRes] = await Promise.all([
    getEditorCompletions(
      env.projectsStore,
      env.vfsStore,
      env.storage,
      env.alice,
      env.projectId,
      { fileId: env.files.indexTs.fileId, position: { line: 5, column: 15 } },
      { bufferManager: env.bufferManager }
    ),
    analyzeEditorDiagnostics(
      env.projectsStore,
      env.vfsStore,
      env.storage,
      env.alice,
      env.projectId,
      { fileId: env.files.indexTs.fileId },
      { bufferManager: env.bufferManager }
    ),
    getEditorDocumentState(
      env.projectsStore,
      env.vfsStore,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      { bufferManager: env.bufferManager }
    ),
  ]);
  assert.equal(compRes.ok, true);
  assert.equal(diagRes.ok, true);
  assert.equal(stateRes.ok, true);
});

test('Audit C.4 — Undo/redo after worker restart: process-local undo/redo stacks are permanently lost on restart (documented limitation)', async () => {
  const env = await createSeededEditorEnvironment();
  const preRestartManager = new EditorBufferManager();

  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: preRestartManager }
  );

  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          text: '// saved edit before restart\n',
        },
      ],
    },
    { bufferManager: preRestartManager }
  );

  // Even after explicitly saving to VFS + Persistence, undo stack exists ONLY in process RAM
  const saved = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { expectedBufferRevision: 2, persistToProject: true },
    { bufferManager: preRestartManager, persistenceStore: env.persistenceStore }
  );
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.ok(saved.document);
    assert.equal(saved.document.canUndo, true);
    assert.equal(saved.document.undoDepth, 1);
  }

  // Simulate server process restart -> brand new EditorBufferManager instance
  const postRestartManager = new EditorBufferManager();

  // Direct undo without re-open fails with 404 DOCUMENT_NOT_OPEN
  const undoDirect = await undoEditorDocument(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { steps: 1, expectedBufferRevision: 1 },
    { bufferManager: postRestartManager }
  );
  assert.equal(undoDirect.ok, false);
  if (!undoDirect.ok) {
    assert.equal(undoDirect.status, 404);
    assert.equal(undoDirect.code, 'DOCUMENT_NOT_OPEN');
  }

  // Re-opening restores saved VFS content, but undoStack is completely gone (depth=0)
  const reopened = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: postRestartManager }
  );
  assert.equal(reopened.ok, true);
  if (reopened.ok) {
    assert.ok(reopened.content.startsWith('// saved edit before restart\n'));
    assert.equal(reopened.document.canUndo, false);
    assert.equal(reopened.document.undoDepth, 0);
  }

  const undoAfterReopen = await undoEditorDocument(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { steps: 1, expectedBufferRevision: 1 },
    { bufferManager: postRestartManager }
  );
  assert.equal(undoAfterReopen.ok, false);
  if (!undoAfterReopen.ok) {
    assert.equal(undoAfterReopen.status, 409);
    assert.equal(undoAfterReopen.code, 'NOTHING_TO_UNDO');
  }
});

test('Audit C.5 — Dirty buffer recovery: preserved in-process across storage failure, but completely lost across process crash/restart', async () => {
  const env = await createSeededEditorEnvironment();
  const liveManager = new EditorBufferManager();

  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.mathTs.fileId },
    { bufferManager: liveManager }
  );

  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          text: '// critical unsaved firmware formula\n',
        },
      ],
    },
    { bufferManager: liveManager }
  );

  // 1. In-process recovery on transient VFS/Storage failure: dirty content & undo stack survive
  const origUpdateMeta = env.vfsStore.updateFileContentMetadataTransactional.bind(env.vfsStore);
  let failOnce = true;
  env.vfsStore.updateFileContentMetadataTransactional = async (input) => {
    if (failOnce) {
      failOnce = false;
      return {
        ok: false as const,
        code: 'VERSION_CONFLICT' as const,
        message: 'Version conflict: expected v1, current is v2.',
        currentVersion: 2,
      };
    }
    return origUpdateMeta(input);
  };

  const failedSave = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    { expectedBufferRevision: 2, persistToProject: false },
    { bufferManager: liveManager }
  );
  assert.equal(failedSave.ok, false);

  const survivingBuf = liveManager.getBuffer(env.projectId, env.files.mathTs.fileId)!;
  assert.equal(survivingBuf.dirty, true);
  assert.ok(survivingBuf.content.startsWith('// critical unsaved firmware formula\n'));
  assert.ok(survivingBuf.lastSaveError?.includes('Version conflict: expected v1, current is v2.'));
  assert.equal(survivingBuf.undoStack.length, 1);

  // 2. Process crash BEFORE retry succeeds -> fresh manager has ZERO buffers and VFS lacks unsaved edit
  const crashedRestartManager = new EditorBufferManager();
  const listAfterCrash = await listActiveEditorDocuments(
    env.projectsStore,
    env.alice,
    env.projectId,
    { bufferManager: crashedRestartManager }
  );
  assert.equal(listAfterCrash.ok, true);
  if (listAfterCrash.ok) {
    assert.equal(listAfterCrash.documents.length, 0);
  }

  const reopenAfterCrash = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.mathTs.fileId },
    { bufferManager: crashedRestartManager }
  );
  assert.equal(reopenAfterCrash.ok, true);
  if (reopenAfterCrash.ok) {
    assert.equal(
      reopenAfterCrash.content.includes('critical unsaved firmware formula'),
      false,
      'Limitation confirmed: unsaved dirty buffer is permanently lost on worker crash/restart'
    );
  }
});

test('Audit C.6 — External snapshot restore: auto-reloads clean buffers and flags dirty buffers as conflicted without overwriting unsaved edits', async () => {
  const env = await createSeededEditorEnvironment();

  // Capture baseline snapshot before modifying files
  const snap = await createProjectSnapshot(
    env.persistenceStore,
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { label: 'Audit Baseline', trigger: 'MANUAL' }
  );
  assert.equal(snap.ok, true);
  if (!snap.ok) return;

  // Open both index.ts and math.ts, edit & save both to v2
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager }
  );
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.mathTs.fileId },
    { bufferManager: env.bufferManager }
  );

  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// saved index v2\n' },
      ],
    },
    { bufferManager: env.bufferManager }
  );
  await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { expectedBufferRevision: 2, persistToProject: false },
    { bufferManager: env.bufferManager, persistenceStore: env.persistenceStore }
  );

  // Edit math.ts and save to v2, THEN add a dirty unsaved edit on top
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// saved math v2\n' },
      ],
    },
    { bufferManager: env.bufferManager }
  );
  await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    { expectedBufferRevision: 2, persistToProject: false },
    { bufferManager: env.bufferManager, persistenceStore: env.persistenceStore }
  );
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    {
      expectedBufferRevision: 2,
      edits: [
        { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// UNSAVED DIRTY MATH\n' },
      ],
    },
    { bufferManager: env.bufferManager }
  );

  // External Phase 06 restore reverts VFS to baseline snapshot
  const proj = (await env.projectsStore.getProjectById(env.projectId))!;
  const restored = await restoreProjectFromSnapshot(
    env.persistenceStore,
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { snapshotId: snap.snapshot.snapshotId, expectedVersion: proj.version }
  );
  assert.equal(restored.ok, true);

  // Reconcile active buffers on this process
  const rec = await reconcileProjectBuffersAfterExternalChange(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { bufferManager: env.bufferManager }
  );
  assert.ok(rec.reloadedFileIds.includes(env.files.indexTs.fileId), 'Clean index.ts reloads cleanly');
  assert.ok(rec.conflictedFileIds.includes(env.files.mathTs.fileId), 'Dirty math.ts flagged as conflict');

  const mathBuf = env.bufferManager.getBuffer(env.projectId, env.files.mathTs.fileId)!;
  assert.equal(mathBuf.dirty, true);
  assert.equal(mathBuf.externalConflictDetected, true);
  assert.ok(
    mathBuf.content.startsWith('// UNSAVED DIRTY MATH\n'),
    'Dirty unsaved edits were NOT clobbered by snapshot restore'
  );
});

test('Audit C.7 — Concurrent autosave, VFS writes, and mid-save edits: VFS optimistic lock holds; documents split VFS-vs-Persistence partial commit & mid-flight edit dirty preservation', async () => {
  const env = await createSeededEditorEnvironment();

  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager }
  );

  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// editor save\n' },
      ],
    },
    { bufferManager: env.bufferManager }
  );

  // 1. Concurrent saveEditorDocument vs direct Phase 05 VFS updateFileContent on v1 -> exactly 1 succeeds, 1 gets 409
  const [editorSaveRes, directVfsRes] = await Promise.all([
    saveEditorDocument(
      env.projectsStore,
      env.vfsStore,
      env.storage,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      { expectedBufferRevision: 2, persistToProject: false },
      { bufferManager: env.bufferManager }
    ),
    updateFileContent(
      env.projectsStore,
      env.vfsStore,
      env.storage,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      {
        content: 'export const concurrentVfsWrite = true;\n',
        contentEncoding: 'utf-8',
        expectedVersion: 1,
      }
    ),
  ]);

  assert.equal([editorSaveRes.ok, directVfsRes.ok].filter(Boolean).length, 1);
  const loser = editorSaveRes.ok ? directVfsRes : editorSaveRes;
  assert.equal(loser.ok, false);
  if (!loser.ok) {
    assert.equal(loser.status, 409);
    assert.equal(loser.code, 'FILE_VERSION_CONFLICT');
  }

  // 2. Partial-commit boundary: VFS save commits at v3, but concurrent Phase 06 autosave bumped project.version -> recoveryRequired=true + recoveryJobId
  const reopenedForSplit = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId, forceReload: true },
    { bufferManager: env.bufferManager }
  );
  assert.equal(reopenedForSplit.ok, true);
  const splitRev = reopenedForSplit.ok ? reopenedForSplit.document.bufferRevision : 1;
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: splitRev,
      edits: [
        { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// split commit test\n' },
      ],
    },
    { bufferManager: env.bufferManager }
  );

  const projBefore = (await env.projectsStore.getProjectById(env.projectId))!;
  // Another autosave with metadataPatch advances project.version from 1 -> 2
  const externalAutosave = await executeProjectAutosave(
    env.persistenceStore,
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      mode: 'AUTOSAVE',
      expectedVersion: projBefore.version,
      metadataPatch: { description: 'Concurrent autosave bumped project version' },
    }
  );
  assert.equal(externalAutosave.ok, true);

  // Now editor saves passing stale expectedProjectVersion=projBefore.version
  const splitSave = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: splitRev + 1,
      persistToProject: true,
      expectedProjectVersion: projBefore.version,
    },
    { bufferManager: env.bufferManager, persistenceStore: env.persistenceStore }
  );
  assert.equal(splitSave.ok, false);
  if (!splitSave.ok) {
    assert.equal(splitSave.status, 409);
    assert.equal(
      splitSave.vfsSaved,
      true,
      'Non-transactional Phase 05 -> Phase 06 boundary: VFS committed v3 while Phase 06 autosave returned 409'
    );
    assert.equal(splitSave.persistedToProject, false);
    assert.equal(splitSave.recoveryRequired, true);
    assert.equal(splitSave.savePhase, 'RECOVERY_REQUIRED');
    assert.ok(splitSave.recoveryJobId?.startsWith('pjob_'));
  }

  // 3. Edit arriving mid-flight while saveEditorDocument is awaiting Storage putObject keeps buffer.dirty=true
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.mathTs.fileId },
    { bufferManager: env.bufferManager }
  );
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// rev2-to-save\n' },
      ],
    },
    { bufferManager: env.bufferManager }
  );

  const origPut = env.storage.putObject.bind(env.storage);
  let releasePut!: () => void;
  let putEntered!: () => void;
  const putEnteredPromise = new Promise<void>((resolve) => {
    putEntered = resolve;
  });
  const putGate = new Promise<void>((resolve) => {
    releasePut = resolve;
  });
  let intercepted = false;
  env.storage.putObject = async (input) => {
    if (!intercepted) {
      intercepted = true;
      putEntered();
      await putGate;
    }
    return origPut(input);
  };

  const inFlightSavePromise = saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    { expectedBufferRevision: 2, persistToProject: false },
    { bufferManager: env.bufferManager }
  );

  await putEnteredPromise;

  // Apply a brand new edit while Storage write is in flight
  const midFlightEdit = await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    {
      expectedBufferRevision: 2,
      edits: [
        { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// rev3-during-save\n' },
      ],
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(midFlightEdit.ok, true);

  releasePut();
  const completedSave = await inFlightSavePromise;
  assert.equal(completedSave.ok, true);
  if (completedSave.ok) {
    assert.ok(completedSave.document);
    // Because markBufferSaved compares buffer.contentHash !== input.newContentHash, dirty stays true!
    assert.equal(
      completedSave.document.dirty,
      true,
      'Mid-flight edit preserves dirty=true instead of falsely marking buffer clean'
    );
  }
});

// =============================================================================
// REMEDIATION SPRINT REGRESSION TESTS (WORKSTREAMS A–D)
// =============================================================================

test('Workstream A — Single-Instance Deployment Guardrail fails closed (503 EDITOR_TOPOLOGY_UNSUPPORTED) on multi-instance or unpinned serverless topologies', async () => {
  const env = await createSeededEditorEnvironment();

  // 1. Explicitly pinned single-instance passes
  const pinnedReport = evaluateEditorDeploymentReadiness({
    ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance',
    ORIV_SERVER_REPLICAS: '1',
    WEB_CONCURRENCY: '1',
  });
  assert.equal(pinnedReport.ready, true);
  assert.equal(pinnedReport.topologySupported, true);
  assert.equal(pinnedReport.mode, 'single-instance');
  assert.doesNotThrow(() =>
    assertEditorSingleInstanceTopology({
      ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance',
      ORIV_SERVER_REPLICAS: '1',
    })
  );

  // 2. Multi-instance, >1 replicas, PM2 cluster index > 0, or unpinned Cloud Run serverless all fail closed
  const unsupportedEnvs: Array<Record<string, string | undefined>> = [
    { ORIV_EDITOR_DEPLOYMENT_MODE: 'multi-instance' },
    { ORIV_EDITOR_DEPLOYMENT_MODE: 'horizontal-autoscale' },
    { ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance', ORIV_SERVER_REPLICAS: '2' },
    { ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance', WEB_CONCURRENCY: '4' },
    { ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance', NODE_APP_INSTANCE: '1' },
    { ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance', K_SERVICE: 'oriv-web' }, // serverless missing MAX_INSTANCES=1
    { ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance', K_SERVICE: 'oriv-web', MAX_INSTANCES: '5' },
  ];

  for (const badEnv of unsupportedEnvs) {
    const rep = evaluateEditorDeploymentReadiness(badEnv);
    assert.equal(rep.ready, false, `Expected failure for ${JSON.stringify(badEnv)}`);
    assert.equal(rep.topologySupported, false);
    assert.ok(rep.errors.length > 0);
    assert.throws(
      () => assertEditorSingleInstanceTopology(badEnv),
      (err: unknown) =>
        err instanceof UnsupportedEditorTopologyError &&
        err.code === 'EDITOR_TOPOLOGY_UNSUPPORTED' &&
        err.status === 503
    );
  }

  // 3. Serverful serverless WITH explicit max-instances=1 & single-instance mode is permitted
  const pinnedCloudRun = evaluateEditorDeploymentReadiness({
    ORIV_EDITOR_DEPLOYMENT_MODE: 'single-instance',
    K_SERVICE: 'oriv-web',
    MAX_INSTANCES: '1',
    ORIV_SERVER_REPLICAS: '1',
  });
  assert.equal(pinnedCloudRun.ready, true);
  assert.equal(pinnedCloudRun.topologySupported, true);

  // 4. HTTP route handlers return 503 EDITOR_TOPOLOGY_UNSUPPORTED when deployment env is multi-instance
  const multiInstanceDeps = {
    ...env.routeDeps,
    getDeploymentEnv: () => ({
      ORIV_EDITOR_DEPLOYMENT_MODE: 'multi-instance',
      ORIV_SERVER_REPLICAS: '3',
    }),
  };
  const docsRoute = createEditorDocumentsRouteHandlers(multiInstanceDeps);
  const editsRoute = createEditorEditsRouteHandlers(multiInstanceDeps);
  const saveRoute = createEditorDocumentSaveRouteHandlers(multiInstanceDeps);

  const projectCtx = { params: Promise.resolve({ id: env.projectId }) };
  const fileCtx = { params: Promise.resolve({ id: env.projectId, fileId: env.files.indexTs.fileId }) };

  for (const res of [
    await docsRoute.GET(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents`,
        method: 'GET',
        token: 'tok-alice',
      }),
      projectCtx
    ),
    await editsRoute.POST(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/edits`,
        method: 'POST',
        token: 'tok-alice',
        body: { expectedBufferRevision: 1, edits: [] },
      }),
      fileCtx
    ),
    await saveRoute.POST(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/save`,
        method: 'POST',
        token: 'tok-alice',
        body: { expectedBufferRevision: 1 },
      }),
      fileCtx
    ),
  ]) {
    assert.equal(res.status, 503);
    const json = (await res.json()) as { code: string };
    assert.equal(json.code, 'EDITOR_TOPOLOGY_UNSUPPORTED');
  }
});

test('Workstream B — Mandatory expectedBufferRevision across edits, undo, redo, mutating format/code-actions, and save (service & HTTP)', async () => {
  const env = await createSeededEditorEnvironment();
  const projectCtx = { params: Promise.resolve({ id: env.projectId }) };
  const fileCtx = { params: Promise.resolve({ id: env.projectId, fileId: env.files.indexTs.fileId }) };

  const docsRoute = createEditorDocumentsRouteHandlers(env.routeDeps);
  const editsRoute = createEditorEditsRouteHandlers(env.routeDeps);
  const undoRoute = createEditorUndoRouteHandlers(env.routeDeps);
  const redoRoute = createEditorRedoRouteHandlers(env.routeDeps);
  const fmtRoute = createEditorFormatRouteHandlers(env.routeDeps);
  const actRoute = createEditorCodeActionsRouteHandlers(env.routeDeps);
  const saveRoute = createEditorDocumentSaveRouteHandlers(env.routeDeps);

  await docsRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId },
    }),
    projectCtx
  );

  // Every mutating operation WITHOUT expectedBufferRevision must return 409 BUFFER_REVISION_CONFLICT with currentBufferRevision=1
  const missingChecks = [
    await editsRoute.POST(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/edits`,
        method: 'POST',
        token: 'tok-alice',
        body: {
          edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// a\n' }],
        },
      }),
      fileCtx
    ),
    await undoRoute.POST(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/undo`,
        method: 'POST',
        token: 'tok-alice',
        body: { steps: 1 },
      }),
      fileCtx
    ),
    await redoRoute.POST(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/redo`,
        method: 'POST',
        token: 'tok-alice',
        body: { steps: 1 },
      }),
      fileCtx
    ),
    await fmtRoute.POST(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/format`,
        method: 'POST',
        token: 'tok-alice',
        body: { fileId: env.files.indexTs.fileId, applyToBuffer: true },
      }),
      projectCtx
    ),
    await actRoute.POST(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/code-actions`,
        method: 'POST',
        token: 'tok-alice',
        body: {
          fileId: env.files.indexTs.fileId,
          range: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
          applyActionId: 'ts:organize-imports',
        },
      }),
      projectCtx
    ),
    await saveRoute.POST(
      makeNextReq({
        url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/save`,
        method: 'POST',
        token: 'tok-alice',
        body: { persistToProject: false },
      }),
      fileCtx
    ),
  ];

  for (const res of missingChecks) {
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code: string; currentBufferRevision: number };
    assert.equal(body.code, 'BUFFER_REVISION_CONFLICT');
    assert.equal(body.currentBufferRevision, 1);
  }

  // Non-mutating format & code-actions preview (applyToBuffer=false, no applyActionId) still work without revision
  const previewFmt = await formatEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(previewFmt.ok, true);

  const listActions = await getAndApplyCodeActions(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.indexTs.fileId,
      range: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(listActions.ok, true);

  // Advance to rev 2 via valid edit, then verify concurrent undo vs edit racing at rev 2 -> strictly 1 wins!
  const e2 = await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// ok\n' }],
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(e2.ok, true);

  const [raceEdit, raceUndo] = await Promise.all([
    applyEditorDocumentEdits(
      env.projectsStore,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      {
        expectedBufferRevision: 2,
        edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// race\n' }],
      },
      { bufferManager: env.bufferManager }
    ),
    undoEditorDocument(
      env.projectsStore,
      env.alice,
      env.projectId,
      env.files.indexTs.fileId,
      { steps: 1, expectedBufferRevision: 2 },
      { bufferManager: env.bufferManager }
    ),
  ]);
  assert.equal([raceEdit.ok, raceUndo.ok].filter(Boolean).length, 1);
  const raceLoser = raceEdit.ok ? raceUndo : raceEdit;
  assert.equal(raceLoser.ok, false);
  if (!raceLoser.ok) {
    assert.equal(raceLoser.code, 'BUFFER_REVISION_CONFLICT');
    assert.equal(raceLoser.currentBufferRevision, 3);
  }

  // Redo missing revision rejected cleanly at service level too
  const redoMissing = await redoEditorDocument(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { steps: 1 },
    { bufferManager: env.bufferManager }
  );
  assert.equal(redoMissing.ok, false);
  if (!redoMissing.ok) {
    assert.equal(redoMissing.code, 'BUFFER_REVISION_CONFLICT');
  }
});

test('Workstream C — Dirty Buffer Crash Recovery: bounded checkpoints, integrity SHA-256 verification, TTL expiry, VFS conflict safety, idempotency, undoHistoryLost, and HTTP RBAC/CSRF', async () => {
  const env = await createSeededEditorEnvironment();
  const baseNow = 1_700_000_000_000;
  const preCrashManager = new EditorBufferManager();

  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: preCrashManager, nowMs: baseNow }
  );

  // 1. Clean buffer checkpoint returns checkpointed=false, reason=BUFFER_CLEAN (does NOT bloat Firestore)
  const cleanChk = await checkpointEditorBuffer(
    env.projectsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { reason: 'manual' },
    { bufferManager: preCrashManager, nowMs: baseNow + 1_000 }
  );
  assert.equal(cleanChk.ok, true);
  if (cleanChk.ok) {
    assert.equal(cleanChk.checkpointed, false);
    assert.equal(cleanChk.reason, 'BUFFER_CLEAN');
  }

  // 2. Edit index.ts and create a bounded checkpoint -> stored inside existing editorSessions
  const dirtyText = '// IMPORTANT UNSAVED TELEMETRY PATCH\n';
  const edited = await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: dirtyText }],
    },
    { bufferManager: preCrashManager, nowMs: baseNow + 2_000 }
  );
  assert.equal(edited.ok, true);

  const savedChk = await checkpointEditorBuffer(
    env.projectsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { expectedBufferRevision: 2, reason: 'before_unload' },
    { bufferManager: preCrashManager, nowMs: baseNow + 3_000 }
  );
  assert.equal(savedChk.ok, true);
  if (!savedChk.ok || !savedChk.checkpoint) return;
  assert.equal(savedChk.checkpoint.bufferRevision, 2);

  // 3. Simulate worker crash / restart -> fresh EditorBufferManager recovers dirty content + explicit undoHistoryLost=true
  const postCrashManager = new EditorBufferManager();
  const inspectRes = await getDirtyBufferCheckpoint(
    env.projectsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { nowMs: baseNow + 10_000 }
  );
  assert.equal(inspectRes.ok, true);
  if (inspectRes.ok) {
    assert.equal(inspectRes.hasCheckpoint, true);
    assert.equal(inspectRes.checkpoint?.checkpointId, savedChk.checkpoint.checkpointId);
  }

  const recovered = await restoreDirtyBufferFromCheckpoint(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { recoveryId: 'rec-restart-01' },
    { bufferManager: postCrashManager, nowMs: baseNow + 11_000 }
  );
  assert.equal(recovered.ok, true);
  if (!recovered.ok) return;
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.idempotentReplay, false);
  assert.equal(recovered.undoHistoryLost, true);
  assert.equal(recovered.document.dirty, true);
  assert.equal(recovered.document.canUndo, false);
  assert.equal(recovered.document.undoDepth, 0);
  assert.ok(recovered.content.startsWith(dirtyText));

  // Idempotent repeat recovery returns idempotentReplay=true cleanly
  const replayRecover = await restoreDirtyBufferFromCheckpoint(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { recoveryId: 'rec-restart-01' },
    { bufferManager: postCrashManager, nowMs: baseNow + 12_000 }
  );
  assert.equal(replayRecover.ok, true);
  if (replayRecover.ok) {
    assert.equal(replayRecover.idempotentReplay, true);
    assert.equal(replayRecover.undoHistoryLost, true);
  }

  // 4. Newer VFS version protection: external VFS write advances version 1 -> 2
  const extVfs = await updateFileContent(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      content: 'export const externalNewer = 42;\n',
      contentEncoding: 'utf-8',
      expectedVersion: 1,
    }
  );
  assert.equal(extVfs.ok, true);

  const conflictManager = new EditorBufferManager();
  const conflictReject = await restoreDirtyBufferFromCheckpoint(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { recoveryId: 'rec-conflict-check' },
    { bufferManager: conflictManager, nowMs: baseNow + 15_000 }
  );
  assert.equal(conflictReject.ok, false);
  if (!conflictReject.ok) {
    assert.equal(conflictReject.status, 409);
    assert.equal(conflictReject.code, 'CHECKPOINT_VFS_CONFLICT');
    assert.equal(conflictReject.baseVfsVersion, 1);
    assert.equal(conflictReject.newerVfsVersion, 2);
  }

  // With loadAsConflictedBuffer=true, restores conflicted dirty draft WITHOUT overwriting newer VFS v2
  const conflictLoad = await restoreDirtyBufferFromCheckpoint(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { recoveryId: 'rec-conflict-inspect', loadAsConflictedBuffer: true },
    { bufferManager: conflictManager, nowMs: baseNow + 16_000 }
  );
  assert.equal(conflictLoad.ok, true);
  if (conflictLoad.ok) {
    assert.equal(conflictLoad.conflictDetected, true);
    assert.equal(conflictLoad.document.conflictDetected, true);
    assert.equal(conflictLoad.document.dirty, true);
    assert.ok(conflictLoad.content.startsWith(dirtyText));
  }
  const latestVfsFile = await env.vfsStore.getFileById(env.files.indexTs.fileId);
  assert.equal(latestVfsFile?.version, 2, 'Newer VFS file v2 MUST remain untouched by recovery');

  // 5. Corrupted checkpoint tampering -> rejected with 422 CHECKPOINT_CORRUPTED and cleaned up
  const sessionBeforeCorrupt = await env.sessionStore.getSession(env.projectId, env.alice.uid);
  assert.ok(sessionBeforeCorrupt?.recoveryCheckpoints?.[env.files.indexTs.fileId]);
  sessionBeforeCorrupt.recoveryCheckpoints[env.files.indexTs.fileId].content = 'TAMPERED!';
  await env.sessionStore.upsertSessionTransactional({ session: sessionBeforeCorrupt });

  const corruptRes = await restoreDirtyBufferFromCheckpoint(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {},
    { bufferManager: new EditorBufferManager(), nowMs: baseNow + 20_000 }
  );
  assert.equal(corruptRes.ok, false);
  if (!corruptRes.ok) {
    assert.equal(corruptRes.status, 422);
    assert.equal(corruptRes.code, 'CHECKPOINT_CORRUPTED');
  }
  const afterCorruptClean = await env.sessionStore.getSession(env.projectId, env.alice.uid);
  assert.equal(afterCorruptClean?.recoveryCheckpoints?.[env.files.indexTs.fileId], undefined);

  // 6. Expired checkpoint -> rejected with 409 CHECKPOINT_EXPIRED & pruned
  const freshBufMgr = new EditorBufferManager();
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.mathTs.fileId },
    { bufferManager: freshBufMgr, nowMs: baseNow + 30_000 }
  );
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// expiring\n' }],
    },
    { bufferManager: freshBufMgr, nowMs: baseNow + 31_000 }
  );
  const shortChk = await checkpointEditorBuffer(
    env.projectsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    { expectedBufferRevision: 2, ttlMs: 5_000 },
    { bufferManager: freshBufMgr, nowMs: baseNow + 32_000 }
  );
  assert.equal(shortChk.ok, true);

  const expiredRes = await restoreDirtyBufferFromCheckpoint(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    {},
    { bufferManager: new EditorBufferManager(), nowMs: baseNow + 40_000 }
  );
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) {
    assert.equal(expiredRes.status, 409);
    assert.equal(expiredRes.code, 'CHECKPOINT_EXPIRED');
  }

  // 7. Single-file checkpoint byte quota enforcement (512 KiB)
  const hugePadding = 'a'.repeat(EDITOR_CHECKPOINT_LIMITS.MAX_CHECKPOINT_CONTENT_BYTES + 128);
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    {
      expectedBufferRevision: 2,
      edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: hugePadding }],
    },
    { bufferManager: freshBufMgr, nowMs: baseNow + 45_000 }
  );
  const tooBigChk = await checkpointEditorBuffer(
    env.projectsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    env.files.mathTs.fileId,
    { expectedBufferRevision: 3 },
    { bufferManager: freshBufMgr, nowMs: baseNow + 46_000 }
  );
  assert.equal(tooBigChk.ok, false);
  if (!tooBigChk.ok) {
    assert.equal(tooBigChk.status, 413);
    assert.equal(tooBigChk.code, 'CHECKPOINT_SIZE_LIMIT_EXCEEDED');
  }

  // 8. HTTP Checkpoint & Recover routes enforce CSRF + cross-user isolation + force-close cleans checkpoint
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.stylesCss.fileId },
    { bufferManager: freshBufMgr, nowMs: baseNow + 50_000 }
  );
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.stylesCss.fileId,
    {
      expectedBufferRevision: 1,
      edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '/* crash chk */\n' }],
    },
    { bufferManager: freshBufMgr, nowMs: baseNow + 51_000 }
  );

  const customDeps = {
    ...env.routeDeps,
    getBufferManager: () => freshBufMgr,
    nowMs: () => baseNow + 52_000,
  };
  const chkRoute = createEditorDocumentCheckpointRouteHandlers(customDeps);
  const recRoute = createEditorDocumentRecoverRouteHandlers(customDeps);
  const cssCtx = { params: Promise.resolve({ id: env.projectId, fileId: env.files.stylesCss.fileId }) };

  const bobChk = await chkRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.stylesCss.fileId}/checkpoint`,
      method: 'POST',
      token: 'tok-bob',
      body: { expectedBufferRevision: 2 },
    }),
    cssCtx
  );
  assert.equal(bobChk.status, 403);

  const csrfChk = await chkRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.stylesCss.fileId}/checkpoint`,
      method: 'POST',
      token: 'tok-alice',
      origin: 'https://attacker.example',
      body: { expectedBufferRevision: 2 },
    }),
    cssCtx
  );
  assert.equal(csrfChk.status, 403);

  const okChk = await chkRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.stylesCss.fileId}/checkpoint`,
      method: 'POST',
      token: 'tok-alice',
      body: { expectedBufferRevision: 2, reason: 'manual' },
    }),
    cssCtx
  );
  assert.equal(okChk.status, 200);

  // Force close dirty buffer clears its recovery checkpoint
  const closedForced = await closeEditorDocument(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.stylesCss.fileId,
    { force: true },
    { bufferManager: freshBufMgr, sessionStore: env.sessionStore, nowMs: baseNow + 53_000 }
  );
  assert.equal(closedForced.ok, true);

  const getAfterClose = await chkRoute.GET(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.stylesCss.fileId}/checkpoint`,
      method: 'GET',
      token: 'tok-alice',
    }),
    cssCtx
  );
  assert.equal(getAfterClose.status, 200);
  const afterCloseJson = (await getAfterClose.json()) as { hasCheckpoint: boolean };
  assert.equal(afterCloseJson.hasCheckpoint, false);

  const recNotFound = await recRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.stylesCss.fileId}/recover`,
      method: 'POST',
      token: 'tok-alice',
      body: {},
    }),
    cssCtx
  );
  assert.equal(recNotFound.status, 404);

  // Explicit clearBufferCheckpoint helper leaves no residual entry
  const clearedDirect = await clearBufferCheckpoint(
    env.sessionStore,
    env.projectId,
    env.alice.uid,
    env.files.stylesCss.fileId,
    { nowMs: baseNow + 54_000 }
  );
  assert.equal(clearedDirect.cleared, false);
});

test('Workstream D — VFS & Autosave Partial-Commit Recovery: durable pipeline tracking, idempotent reconciliation without duplicate revisions, stale/tampered safeguards, and snapshot blob retention', async () => {
  const env = await createSeededEditorEnvironment();
  const baseNow = 1_700_100_000_000;

  // Capture a baseline snapshot so old Storage blob is snapshot-protected across saves
  const baselineSnap = await createProjectSnapshot(
    env.persistenceStore,
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { label: 'Snapshot-Protected Base', trigger: 'MANUAL' },
    { nowMs: baseNow }
  );
  assert.equal(baselineSnap.ok, true);
  if (!baselineSnap.ok) return;
  const oldStorageKey = env.files.indexTs.storageKey;

  // Open & edit index.ts
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager, nowMs: baseNow + 1_000 }
  );
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// persisted patch\n' }],
    },
    { bufferManager: env.bufferManager, nowMs: baseNow + 2_000 }
  );

  // External autosave bumps project version 1 -> 2 before our editor save runs Phase 06
  const externalAutosave = await executeProjectAutosave(
    env.persistenceStore,
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      mode: 'AUTOSAVE',
      expectedVersion: 1,
      metadataPatch: { description: 'Bump project v1 -> v2' },
    }
  );
  assert.equal(externalAutosave.ok, true);
  const revCountBeforePartial = env.projectsStore.revisions.size;
  const syncBeforePartial = await env.persistenceStore.getSyncState(env.projectId);
  const savedOpsCountBeforePartial =
    syncBeforePartial?.recentSaveOperations.filter((o) => o.status === 'SAVED').length ?? 0;

  // 1. Editor save commits VFS (v1 -> v2), hits 409 PROJECT_VERSION_CONFLICT in Phase 06 -> NEVER returns ok=true
  const saveRoute = createEditorDocumentSaveRouteHandlers(env.routeDeps);
  const fileCtx = { params: Promise.resolve({ id: env.projectId, fileId: env.files.indexTs.fileId }) };

  const partialRes = await saveRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/save`,
      method: 'POST',
      token: 'tok-alice',
      body: {
        expectedBufferRevision: 2,
        expectedProjectVersion: 1,
        persistToProject: true,
        idempotencyKey: 'idem-save-split-001',
        commitMessage: 'Partial commit test',
      },
    }),
    fileCtx
  );
  assert.equal(partialRes.status, 409);
  const partialJson = (await partialRes.json()) as {
    ok: boolean;
    code: string;
    vfsSaved: boolean;
    persistedToProject: boolean;
    recoveryRequired: boolean;
    recoveryJobId: string;
    savePhase: string;
    vfsCommit: { vfsVersion: number; contentHash: string };
  };
  assert.equal(partialJson.ok, false);
  assert.equal(partialJson.code, 'PROJECT_VERSION_CONFLICT');
  assert.equal(partialJson.vfsSaved, true);
  assert.equal(partialJson.persistedToProject, false);
  assert.equal(partialJson.recoveryRequired, true);
  assert.equal(partialJson.savePhase, 'RECOVERY_REQUIRED');
  assert.ok(partialJson.recoveryJobId.startsWith('pjob_'));
  assert.equal(partialJson.vfsCommit.vfsVersion, 2);

  // Retrying with recoveryJobId + refreshed expectedProjectVersion completes Phase 06 WITHOUT re-writing VFS or creating duplicates
  const latestProj = (await env.projectsStore.getProjectById(env.projectId))!;
  const reconciledRes = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      recoveryJobId: partialJson.recoveryJobId,
      expectedProjectVersion: latestProj.version,
    },
    {
      bufferManager: env.bufferManager,
      persistenceStore: env.persistenceStore,
      sessionStore: env.sessionStore,
      nowMs: baseNow + 5_000,
    }
  );
  assert.equal(reconciledRes.ok, true);
  if (!reconciledRes.ok) return;
  assert.equal(reconciledRes.vfsVersion, 2, 'VFS MUST stay at v2 (not bumped to v3)');
  assert.equal(reconciledRes.persistedToProject, true);
  assert.equal(reconciledRes.savePhase, 'VFS_SAVED_PERSISTENCE_COMPLETED');
  assert.equal(reconciledRes.recoveryRequired, false);
  assert.equal(reconciledRes.idempotentReplay, false);
  assert.ok(reconciledRes.saveOperationId?.startsWith('sop_'));

  const syncAfterReconcile = await env.persistenceStore.getSyncState(env.projectId);
  const savedOpsAfterReconcile =
    syncAfterReconcile?.recentSaveOperations.filter((o) => o.status === 'SAVED').length ?? 0;
  assert.equal(savedOpsAfterReconcile, savedOpsCountBeforePartial + 1);
  const snapCountAfterReconcile = env.persistenceStore.snapshots.size;

  // Replaying with EITHER recoveryJobId OR original idempotencyKey returns idempotentReplay=true with ZERO duplicate ops/revisions/snapshots
  const replayByIdem = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 2,
      idempotencyKey: 'idem-save-split-001',
      persistToProject: true,
    },
    {
      bufferManager: env.bufferManager,
      persistenceStore: env.persistenceStore,
      sessionStore: env.sessionStore,
      nowMs: baseNow + 6_000,
    }
  );
  assert.equal(replayByIdem.ok, true);
  if (replayByIdem.ok) {
    assert.equal(replayByIdem.idempotentReplay, true);
    assert.equal(replayByIdem.vfsVersion, 2);
    assert.equal(replayByIdem.saveOperationId, reconciledRes.saveOperationId);
  }
  const syncAfterReplay = await env.persistenceStore.getSyncState(env.projectId);
  const savedOpsAfterReplay =
    syncAfterReplay?.recentSaveOperations.filter((o) => o.status === 'SAVED').length ?? 0;
  assert.equal(savedOpsAfterReplay, savedOpsAfterReconcile);
  assert.equal(env.persistenceStore.snapshots.size, snapCountAfterReconcile);
  assert.equal(
    env.projectsStore.revisions.size,
    revCountBeforePartial,
    'Replay MUST NOT create duplicate crev_ revisions'
  );

  // Snapshot-protected baseline blob MUST still exist in Storage!
  const stillProtected = await isStorageKeyProtectedBySnapshots(
    env.persistenceStore,
    env.projectId,
    oldStorageKey
  );
  assert.equal(stillProtected, true);
  const oldBlob = await env.storage.getObject({
    projectId: env.projectId,
    storageKey: oldStorageKey,
  });
  assert.ok(oldBlob, 'Snapshot-protected old Storage blob must NEVER be deleted');

  // 2. Partial-commit safety checks: stale VFS advancement & Storage integrity mismatch block unsafe reconciliation
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 2,
      edits: [{ range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '// patch-2\n' }],
    },
    { bufferManager: env.bufferManager, nowMs: baseNow + 10_000 }
  );

  // Inject transient Phase 06 saveSyncState failure after VFS v3 commit
  const origSaveSyncState = env.persistenceStore.saveSyncState.bind(env.persistenceStore);
  let failSyncOnce = true;
  env.persistenceStore.saveSyncState = async (state) => {
    if (failSyncOnce) {
      failSyncOnce = false;
      throw new Error('Simulated Firestore sync-state outage');
    }
    return origSaveSyncState(state);
  };

  const failAfterVfs = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 3,
      persistToProject: true,
    },
    {
      bufferManager: env.bufferManager,
      persistenceStore: env.persistenceStore,
      sessionStore: env.sessionStore,
      nowMs: baseNow + 11_000,
    }
  );
  assert.equal(failAfterVfs.ok, false);
  if (failAfterVfs.ok || !failAfterVfs.recoveryJobId || !failAfterVfs.vfsCommit) return;
  assert.equal(failAfterVfs.vfsSaved, true);
  assert.equal(failAfterVfs.recoveryRequired, true);
  assert.equal(failAfterVfs.savePhase, 'RECOVERY_REQUIRED');

  // Tamper stored object in Storage -> reconciliation catches SHA-256 mismatch
  const savedVfsKey = failAfterVfs.vfsCommit.storageKey;
  const origBytes = (await env.storage.getObject({
    projectId: env.projectId,
    storageKey: savedVfsKey,
  }))!;
  const corruptBuf = Buffer.from('// CORRUPT STORAGE CONTENT\n', 'utf8');
  await env.storage.putObject({
    projectId: env.projectId,
    storageKey: savedVfsKey,
    content: corruptBuf,
    mimeType: 'text/typescript',
    contentHash: computeSha256Hex(corruptBuf),
  });
  const tamperedReconcile = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { recoveryJobId: failAfterVfs.recoveryJobId },
    {
      bufferManager: env.bufferManager,
      persistenceStore: env.persistenceStore,
      nowMs: baseNow + 12_000,
    }
  );
  assert.equal(tamperedReconcile.ok, false);
  if (!tamperedReconcile.ok) {
    assert.equal(tamperedReconcile.status, 409);
    assert.equal(tamperedReconcile.code, 'VFS_RECOVERY_INTEGRITY_MISMATCH');
  }
  // Restore genuine bytes, then advance VFS externally -> recovery rejects RECOVERY_STALE_VFS_STATE
  await env.storage.putObject({
    projectId: env.projectId,
    storageKey: savedVfsKey,
    content: origBytes.content,
    mimeType: origBytes.mimeType,
    contentHash: computeSha256Hex(origBytes.content),
  });
  await updateFileContent(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      content: 'export const movedBeyondRecovery = true;\n',
      contentEncoding: 'utf-8',
      expectedVersion: failAfterVfs.vfsCommit.vfsVersion,
    }
  );
  const staleVfsReconcile = await saveEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { recoveryJobId: failAfterVfs.recoveryJobId },
    {
      bufferManager: env.bufferManager,
      persistenceStore: env.persistenceStore,
      nowMs: baseNow + 13_000,
    }
  );
  assert.equal(staleVfsReconcile.ok, false);
  if (!staleVfsReconcile.ok) {
    assert.equal(staleVfsReconcile.status, 409);
    assert.equal(staleVfsReconcile.code, 'RECOVERY_STALE_VFS_STATE');
  }
});
