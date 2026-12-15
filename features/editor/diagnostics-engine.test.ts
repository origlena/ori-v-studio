import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEditorDocumentEdits,
  openEditorDocument,
} from '@/server/editor/documents/document.service';
import { analyzeEditorDiagnostics } from '@/server/editor/diagnostics.service';
import { createSeededEditorEnvironment } from './test-helpers';

test('Phase 07 Diagnostics Engine: TypeScript live buffer semantic errors, JSON syntax errors, CSS brace/comment checks, and honest unsupported reporting', async () => {
  const env = await createSeededEditorEnvironment();

  // 1. Clean baseline TypeScript file has 0 errors
  const cleanTs = await analyzeEditorDiagnostics(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(cleanTs.ok, true);
  if (cleanTs.ok) {
    assert.equal(cleanTs.supported, true);
    assert.equal(cleanTs.errorCount, 0);
  }

  // 2. Introduce an unsaved type error in open buffer (pass string instead of number)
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
          text: 'const badSum: number = addValues(1, "bad");\n',
        },
      ],
    },
    { bufferManager: env.bufferManager }
  );

  const dirtyTs = await analyzeEditorDiagnostics(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(dirtyTs.ok, true);
  if (dirtyTs.ok) {
    assert.equal(dirtyTs.supported, true);
    assert.ok(dirtyTs.errorCount >= 1);
    assert.ok(dirtyTs.diagnostics.some((d) => d.source === 'typescript' && d.severity === 'error'));
  }

  // 3. Invalid JSON buffer reports structured JSON_SYNTAX_ERROR diagnostic
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.configJson.fileId },
    { bufferManager: env.bufferManager }
  );
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.configJson.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
          text: '{ "broken": ',
        },
      ],
    },
    { bufferManager: env.bufferManager }
  );
  const jsonDiag = await analyzeEditorDiagnostics(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.configJson.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(jsonDiag.ok, true);
  if (jsonDiag.ok) {
    assert.equal(jsonDiag.errorCount, 1);
    assert.equal(jsonDiag.diagnostics[0]?.code, 'JSON_SYNTAX_ERROR');
  }

  // 4. CSS unclosed brace / comment diagnostics
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.stylesCss.fileId },
    { bufferManager: env.bufferManager }
  );
  await applyEditorDocumentEdits(
    env.projectsStore,
    env.alice,
    env.projectId,
    env.files.stylesCss.fileId,
    {
      expectedBufferRevision: 1,
      edits: [
        {
          range: { start: { line: 4, column: 2 }, end: { line: 4, column: 2 } },
          text: '\n.broken {\n  color: red;',
        },
      ],
    },
    { bufferManager: env.bufferManager }
  );
  const cssDiag = await analyzeEditorDiagnostics(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.stylesCss.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(cssDiag.ok, true);
  if (cssDiag.ok) {
    assert.equal(cssDiag.errorCount, 1);
    assert.equal(cssDiag.diagnostics[0]?.code, 'CSS_UNCLOSED_BLOCK');
  }

  // 5. Arduino/C++ honestly returns supported=false, UNSUPPORTED capabilityStatus (no fake errors)
  const inoDiag = await analyzeEditorDiagnostics(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.sketchIno.fileId },
    { bufferManager: env.bufferManager }
  );
  assert.equal(inoDiag.ok, true);
  if (inoDiag.ok) {
    assert.equal(inoDiag.supported, false);
    assert.equal(inoDiag.errorCount, 0);
    assert.equal(inoDiag.files[0]?.capabilityStatus, 'UNSUPPORTED');
  }
});
