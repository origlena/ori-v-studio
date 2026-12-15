import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEditorDocumentEdits,
  closeEditorDocument,
  getEditorDocumentState,
  listActiveEditorDocuments,
  openEditorDocument,
} from '@/server/editor/documents/document.service';
import { updateFileContent } from '@/server/filesystem/content.service';
import { createSeededEditorEnvironment } from './test-helpers';

test('Phase 07 Document Lifecycle: open from VFS, binary rejection, idempotent reopen, external conflict, forceReload, and dirty close guard', async () => {
  const env = await createSeededEditorEnvironment();

  // 1. Binary files are explicitly rejected from text editor buffers
  const binRes = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.firmwareBin.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(binRes.ok, false);
  if (!binRes.ok) {
    assert.equal(binRes.status, 400);
    assert.equal(binRes.code, 'BINARY_FILE_NOT_EDITABLE');
  }

  // 2. Open text file loads content from VFS + Storage
  const open1 = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager, nowMs: 1_000_000 }
  );
  assert.equal(open1.ok, true);
  if (open1.ok) {
    assert.equal(open1.created, true);
    assert.equal(open1.reloaded, false);
    assert.equal(open1.document.languageId, 'typescript');
    assert.equal(open1.document.dirty, false);
    assert.equal(open1.document.bufferRevision, 1);
    assert.equal(open1.document.baseVfsVersion, 1);
  }

  // 3. Reopening unchanged open buffer returns existing buffer idempotently
  const open2 = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager, nowMs: 1_001_000 }
  );
  assert.equal(open2.ok, true);
  if (open2.ok) {
    assert.equal(open2.created, false);
    assert.equal(open2.reloaded, false);
    assert.equal(open2.conflictDetected, false);
  }

  // 4. Get document state & list open buffers
  const stateRes = await getEditorDocumentState(
    env.projectsStore,
    env.vfsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { bufferManager: env.bufferManager, includeContent: false }
  );
  assert.equal(stateRes.ok, true);
  if (stateRes.ok) {
    assert.equal(stateRes.content, undefined);
    assert.equal(stateRes.document.fileId, env.files.indexTs.fileId);
    assert.equal(stateRes.languageConfig.languageId, 'typescript');
  }

  const listRes = await listActiveEditorDocuments(
    env.projectsStore,
    env.alice,
    env.projectId,
    { bufferManager: env.bufferManager }
  );
  assert.equal(listRes.ok, true);
  if (listRes.ok) {
    assert.equal(listRes.documents.length, 1);
  }

  // 5. Make an edit so buffer becomes dirty
  const editRes = await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          text: '// local dirty edit\n',
        },
      ],
    },
    { bufferManager: env.bufferManager, nowMs: 1_002_000 }
  );
  assert.equal(editRes.ok, true);
  if (editRes.ok) {
    assert.equal(editRes.document.dirty, true);
  }

  // 6. Close dirty buffer without force is rejected with 409 UNSAVED_BUFFER_CHANGES
  const closeBlocked = await closeEditorDocument(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {},
    { bufferManager: env.bufferManager }
  );
  assert.equal(closeBlocked.ok, false);
  if (!closeBlocked.ok) {
    assert.equal(closeBlocked.status, 409);
    assert.equal(closeBlocked.code, 'UNSAVED_BUFFER_CHANGES');
  }

  // 7. External VFS modification while buffer is dirty flags conflict without losing local edits
  const externalUpdate = await updateFileContent(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      content: 'export const external = true;\n',
      contentEncoding: 'utf-8',
      expectedVersion: 1,
    }
  );
  assert.equal(externalUpdate.ok, true);

  const openConflict = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager, nowMs: 1_003_000 }
  );
  assert.equal(openConflict.ok, true);
  if (openConflict.ok) {
    assert.equal(openConflict.externalModificationDetected, true);
    assert.equal(openConflict.conflictDetected, true);
    assert.equal(openConflict.reloaded, false);
    assert.ok(openConflict.content.startsWith('// local dirty edit\n'));
    assert.equal(openConflict.document.externalVfsVersion, 2);
  }

  // 8. forceReload discards dirty changes and reloads from VFS
  const reloaded = await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId, forceReload: true },
    { bufferManager: env.bufferManager, nowMs: 1_004_000 }
  );
  assert.equal(reloaded.ok, true);
  if (reloaded.ok) {
    assert.equal(reloaded.reloaded, true);
    assert.equal(reloaded.content, 'export const external = true;\n');
    assert.equal(reloaded.document.dirty, false);
    assert.equal(reloaded.document.conflictDetected, false);
    assert.equal(reloaded.document.baseVfsVersion, 2);
  }

  // 9. Force close succeeds even when dirty
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    {
      expectedBufferRevision: reloaded.ok ? reloaded.document.bufferRevision : 1,
      edits: [
        {
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          text: '// discard me\n',
        },
      ],
    },
    { bufferManager: env.bufferManager, nowMs: 1_005_000 }
  );
  const forcedClose = await closeEditorDocument(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { force: true },
    { bufferManager: env.bufferManager }
  );
  assert.equal(forcedClose.ok, true);
  if (forcedClose.ok) {
    assert.equal(forcedClose.closed, true);
    assert.equal(forcedClose.discardedDirtyChanges, true);
  }
});
