import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEditorDocumentEdits,
  openEditorDocument,
} from '@/server/editor/documents/document.service';
import {
  getEditorCompletions,
  getEditorHover,
} from '@/server/editor/completion.service';
import { createSeededEditorEnvironment } from './test-helpers';

test('Phase 07 Completion & Hover Engine: real TypeScript LS (including unsaved buffer), JSON structural hover, CSS properties, and honest fallback', async () => {
  const env = await createSeededEditorEnvironment();

  // 1. Open index.ts and apply an unsaved edit that exposes member completions on `sample.`
  await openEditorDocument(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { fileId: env.files.indexTs.fileId },
    { bufferManager: env.bufferManager }
  );

  // Line 8 is `export const total = computeTotalVoltage(sample, 0.2);`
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
          text: 'const v = sample.\n',
        },
      ],
    },
    { bufferManager: env.bufferManager }
  );

  const tsComp = await getEditorCompletions(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.indexTs.fileId,
      position: { line: 9, column: 18 },
      triggerCharacter: '.',
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(tsComp.ok, true);
  if (tsComp.ok) {
    assert.equal(tsComp.supported, true);
    assert.equal(tsComp.capabilityStatus, 'FULL');
    const labels = tsComp.items.map((i) => i.label);
    assert.ok(labels.includes('sensorId'));
    assert.ok(labels.includes('voltage'));
  }

  // 2. Hover over `addValues` in index.ts shows real signature & JSDoc from math.ts
  const tsHover = await getEditorHover(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.indexTs.fileId,
      position: { line: 4, column: 12 },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(tsHover.ok, true);
  if (tsHover.ok) {
    assert.equal(tsHover.supported, true);
    assert.equal(tsHover.capabilityStatus, 'FULL');
    assert.ok(tsHover.contents?.includes('addValues'));
    assert.ok(tsHover.contents?.includes('Adds two numbers accurately'));
  }

  // 3. JSON hover reports JSON Path
  const jsonHover = await getEditorHover(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.configJson.fileId,
      position: { line: 1, column: 4 },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(jsonHover.ok, true);
  if (jsonHover.ok) {
    assert.equal(jsonHover.supported, true);
    assert.equal(jsonHover.capabilityStatus, 'SYNTAX_ONLY');
    assert.ok(jsonHover.contents?.includes('$.name'));
  }

  // 4. CSS completion & property hover
  const cssComp = await getEditorCompletions(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.stylesCss.fileId,
      position: { line: 2, column: 3 },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(cssComp.ok, true);
  if (cssComp.ok) {
    assert.equal(cssComp.capabilityStatus, 'SYNTAX_ONLY');
    assert.ok(cssComp.items.some((i) => i.label === 'display'));
  }

  const cssHover = await getEditorHover(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.stylesCss.fileId,
      position: { line: 2, column: 5 },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(cssHover.ok, true);
  if (cssHover.ok) {
    assert.equal(cssHover.supported, true);
    assert.ok(cssHover.contents?.includes('display'));
  }

  // 5. Arduino/C++ fallback gives honest LEXICAL_ONLY completions and UNSUPPORTED hover
  const inoComp = await getEditorCompletions(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.sketchIno.fileId,
      position: { line: 2, column: 3 },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(inoComp.ok, true);
  if (inoComp.ok) {
    assert.equal(inoComp.supported, true);
    assert.equal(inoComp.capabilityStatus, 'LEXICAL_ONLY');
    assert.ok(inoComp.items.some((i) => i.label === 'pinMode'));
  }

  const inoHover = await getEditorHover(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.sketchIno.fileId,
      position: { line: 2, column: 5 },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(inoHover.ok, true);
  if (inoHover.ok) {
    assert.equal(inoHover.supported, false);
    assert.equal(inoHover.capabilityStatus, 'UNSUPPORTED');
    assert.equal(inoHover.contents, null);
  }
});
