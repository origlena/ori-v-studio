import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getEditorDefinition,
  getEditorReferences,
  getEditorSymbols,
} from '@/server/editor/symbols.service';
import { createSeededEditorEnvironment } from './test-helpers';

test('Phase 07 Symbols & Navigation Engine: cross-file TS definition & references, workspace symbols, non-TS outline, and honest unsupported reporting', async () => {
  const env = await createSeededEditorEnvironment();

  // 1. Go-to-definition from `addValues` in index.ts jumps cross-file to math.ts
  const defRes = await getEditorDefinition(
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
  assert.equal(defRes.ok, true);
  if (defRes.ok) {
    assert.equal(defRes.supported, true);
    assert.equal(defRes.capabilityStatus, 'FULL');
    assert.ok(defRes.locations.some((l) => l.fileId === env.files.mathTs.fileId && l.range.start.line === 2));
  }

  // 2. Find-references from `addValues` in math.ts finds both definition and usages
  const refsAll = await getEditorReferences(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.mathTs.fileId,
      position: { line: 2, column: 18 },
      includeDeclaration: true,
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(refsAll.ok, true);
  if (refsAll.ok) {
    assert.equal(refsAll.supported, true);
    assert.ok(refsAll.locations.some((l) => l.fileId === env.files.mathTs.fileId && l.isDefinition));
    assert.ok(refsAll.locations.some((l) => l.fileId === env.files.indexTs.fileId && !l.isDefinition));
  }

  const refsExclDecl = await getEditorReferences(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.mathTs.fileId,
      position: { line: 2, column: 18 },
      includeDeclaration: false,
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(refsExclDecl.ok, true);
  if (refsExclDecl.ok) {
    assert.equal(refsExclDecl.locations.some((l) => l.isDefinition), false);
    assert.ok(refsExclDecl.locations.some((l) => l.fileId === env.files.indexTs.fileId));
  }

  // 3. Document symbols & workspace symbol query across TS + Python + Markdown + Arduino + JSON + CSS
  const docAndWsSymbols = await getEditorSymbols(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.mathTs.fileId,
      scope: 'both',
      query: 'Telemetry',
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(docAndWsSymbols.ok, true);
  if (docAndWsSymbols.ok) {
    assert.ok(docAndWsSymbols.documentSymbols.some((s) => s.name === 'addValues'));
    assert.ok(docAndWsSymbols.workspaceSymbols.some((s) => s.name === 'TelemetryReading'));
  }

  const pySymbols = await getEditorSymbols(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.mainPy.fileId,
      scope: 'document',
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(pySymbols.ok, true);
  if (pySymbols.ok) {
    assert.equal(pySymbols.supported, true);
    assert.equal(pySymbols.capabilityStatus, 'SYNTAX_ONLY');
    assert.ok(pySymbols.documentSymbols.some((s) => s.name === 'SensorReader'));
    assert.ok(pySymbols.documentSymbols.some((s) => s.name === 'normalize_value'));
  }

  // 4. Honest UNSUPPORTED go-to-definition for non-TS languages
  const pyDef = await getEditorDefinition(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      fileId: env.files.mainPy.fileId,
      position: { line: 1, column: 7 },
    },
    { bufferManager: env.bufferManager }
  );
  assert.equal(pyDef.ok, true);
  if (pyDef.ok) {
    assert.equal(pyDef.supported, false);
    assert.equal(pyDef.capabilityStatus, 'UNSUPPORTED');
  }
});
