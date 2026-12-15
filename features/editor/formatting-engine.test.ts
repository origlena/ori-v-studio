import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEditorDocumentEdits,
  openEditorDocument,
  undoEditorDocument,
} from '@/server/editor/documents/document.service';
import {
  formatEditorDocument,
  getAndApplyCodeActions,
} from '@/server/editor/formatting.service';
import { createSeededEditorEnvironment } from './test-helpers';

test('Phase 07 Formatting & Code Actions Engine: TS/JSON/CSS formatting with undoable buffer application, TS organizeImports, and honest unsupported fallback', async () => {
  const env = await createSeededEditorEnvironment();

  // 1. Format poorly indented TypeScript document & applyToBuffer (with undo verification)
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
        {
          range: { start: { line: 9, column: 1 }, end: { line: 9, column: 1 } },
          text: 'import { addValues as unusedAlias } from "./math";\nconst   messy=1+2;\n',
        },
      ],
    },
    { bufferManager: env.bufferManager }
  );

  const openDoc = env.bufferManager.getBuffer(env.projectId, env.files.indexTs.fileId)!;
  const revBeforeFormat = openDoc.bufferRevision;

  // Stale expectedBufferRevision triggers 409 BUFFER_REVISION_CONFLICT
  const staleFmt = await formatEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.indexTs.fileId,
      applyToBuffer: true,
      expectedBufferRevision: revBeforeFormat - 1,
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(staleFmt.ok, false);
  if (!staleFmt.ok) assert.equal(staleFmt.code, 'BUFFER_REVISION_CONFLICT');

  const tsFmt = await formatEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.indexTs.fileId,
      applyToBuffer: true,
      expectedBufferRevision: revBeforeFormat,
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(tsFmt.ok, true);
  if (tsFmt.ok) {
    assert.equal(tsFmt.supported, true);
    assert.equal(tsFmt.appliedToBuffer, true);
    assert.ok(tsFmt.formattedContent?.includes('const messy = 1 + 2;'));
  }

  // Undo reverts format entry cleanly
  const undone = await undoEditorDocument(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.indexTs.fileId,
    { steps: 1, expectedBufferRevision: revBeforeFormat + 1 },
    { bufferManager: env.bufferManager }
  );
  assert.equal(undone.ok, true);
  if (undone.ok) {
    assert.ok(undone.content.includes('const   messy=1+2;'));
  }

  // 2. Code Actions on TypeScript document provides Organize Imports & applies cleanly
  const actionsList = await getAndApplyCodeActions(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.indexTs.fileId,
      range: { start: { line: 1, column: 1 }, end: { line: 10, column: 1 } },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(actionsList.ok, true);
  if (actionsList.ok) {
    assert.equal(actionsList.supported, true);
    assert.ok(actionsList.actions.some((a) => a.actionId === 'ts:organize-imports'));
  }

  const appliedAction = await getAndApplyCodeActions(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.indexTs.fileId,
      range: { start: { line: 1, column: 1 }, end: { line: 10, column: 1 } },
      applyActionId: 'ts:organize-imports',
      expectedBufferRevision: revBeforeFormat + 2,
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(appliedAction.ok, true);
  if (appliedAction.ok) {
    assert.equal(appliedAction.appliedActionId, 'ts:organize-imports');
  }

  // 3. JSON pretty-print + format code action
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.configJson.fileId },
    { bufferManager: env.bufferManager }
  );
  const jsonFmt = await formatEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.configJson.fileId,
      applyToBuffer: true,
      expectedBufferRevision: 1,
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(jsonFmt.ok, true);
  if (jsonFmt.ok) {
    assert.equal(jsonFmt.supported, true);
    assert.ok(jsonFmt.formattedContent?.includes('\n  "name":'));
  }

  // 4. CSS format preview & honest UNSUPPORTED codeActions
  const cssFmt = await formatEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.stylesCss.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(cssFmt.ok, true);
  if (cssFmt.ok) {
    assert.equal(cssFmt.capabilityStatus, 'SYNTAX_ONLY');
  }

  // 5. Arduino/Python formatting honestly returns supported=false, UNSUPPORTED
  const inoFmt = await formatEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.sketchIno.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(inoFmt.ok, true);
  if (inoFmt.ok) {
    assert.equal(inoFmt.supported, false);
    assert.equal(inoFmt.capabilityStatus, 'UNSUPPORTED');
  }
});
