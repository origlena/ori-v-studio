import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSha256Hex } from '@/server/filesystem/path-utils';
import { EditorBufferManager } from '@/server/editor/buffer.service';
import { applyTextEditsToContent } from '@/server/editor/operations.service';
import {
  commitEditWithHistory,
  performRedo,
  performUndo,
} from '@/server/editor/history.service';

test('Phase 07 Undo/Redo History Engine: typing merge window, break rules, redo invalidation, multi-step batch replay, and bounded stack', () => {
  const manager = new EditorBufferManager();
  const initialContent = 'let x = ';
  const { buffer } = manager.openOrGetBuffer({
    projectId: 'proj_hist00000001',
    fileId: 'file_hist000000000001',
    ownerUid: 'uid-alice',
    virtualPath: 'main.ts',
    fileName: 'main.ts',
    languageId: 'typescript',
    content: initialContent,
    contentRevisionId: 'crev_1',
    contentHash: computeSha256Hex(Buffer.from(initialContent, 'utf8')),
    vfsVersion: 1,
  });

  // 1. Two contiguous single-char inserts within 1000ms merge into one undo step
  const e1 = applyTextEditsToContent(buffer.content, [
    { range: { start: { line: 1, column: 9 }, end: { line: 1, column: 9 } }, text: '4' },
  ]);
  assert.equal(e1.ok, true);
  if (!e1.ok) return;
  const c1 = commitEditWithHistory({
    bufferManager: manager,
    buffer,
    appliedRecords: e1.appliedRecords,
    inverseRecords: e1.inverseRecords,
    nextContent: e1.nextContent,
    nextLineOffsets: e1.nextLineOffsets,
    source: 'user',
    label: 'Type 4',
    cursorBefore: { line: 1, column: 9 },
    cursorAfter: { line: 1, column: 10 },
    nowMs: 10_000,
  });
  assert.equal(c1.mergedWithPrevious, false);

  const e2 = applyTextEditsToContent(buffer.content, [
    { range: { start: { line: 1, column: 10 }, end: { line: 1, column: 10 } }, text: '2' },
  ]);
  assert.equal(e2.ok, true);
  if (!e2.ok) return;
  const c2 = commitEditWithHistory({
    bufferManager: manager,
    buffer,
    appliedRecords: e2.appliedRecords,
    inverseRecords: e2.inverseRecords,
    nextContent: e2.nextContent,
    nextLineOffsets: e2.nextLineOffsets,
    source: 'user',
    label: 'Type 2',
    cursorBefore: { line: 1, column: 10 },
    cursorAfter: { line: 1, column: 11 },
    nowMs: 10_300,
  });
  assert.equal(c2.mergedWithPrevious, true);
  assert.equal(buffer.content, 'let x = 42');
  assert.equal(buffer.undoStack.length, 1);

  // 2. Edit outside 1000ms window creates a separate history entry
  const e3 = applyTextEditsToContent(buffer.content, [
    { range: { start: { line: 1, column: 11 }, end: { line: 1, column: 11 } }, text: ';\nconst y = 1;' },
  ]);
  assert.equal(e3.ok, true);
  if (!e3.ok) return;
  const c3 = commitEditWithHistory({
    bufferManager: manager,
    buffer,
    appliedRecords: e3.appliedRecords,
    inverseRecords: e3.inverseRecords,
    nextContent: e3.nextContent,
    nextLineOffsets: e3.nextLineOffsets,
    source: 'user',
    label: 'Add line',
    cursorBefore: { line: 1, column: 11 },
    cursorAfter: { line: 2, column: 13 },
    nowMs: 13_000,
  });
  assert.equal(c3.mergedWithPrevious, false);
  assert.equal(buffer.undoStack.length, 2);

  // 3. Undo 1 step restores 'let x = 42' and populates redoStack
  const u1 = performUndo(manager, buffer, 1, 14_000);
  assert.equal(u1.ok, true);
  assert.equal(buffer.content, 'let x = 42');
  assert.equal(buffer.redoStack.length, 1);

  // 4. Redo 1 step brings back line 2
  const r1 = performRedo(manager, buffer, 1, 15_000);
  assert.equal(r1.ok, true);
  assert.equal(buffer.content, 'let x = 42;\nconst y = 1;');

  // 5. Undo both steps returns to clean initial content ('let x = ')
  const u2 = performUndo(manager, buffer, 2, 16_000);
  assert.equal(u2.ok, true);
  if (u2.ok) {
    assert.equal(u2.stepsApplied, 2);
  }
  assert.equal(buffer.content, 'let x = ');
  assert.equal(buffer.dirty, false);

  // 6. Redoing blocked when a new edit invalidates redo stack
  assert.equal(buffer.redoStack.length, 2);
  const e4 = applyTextEditsToContent(buffer.content, [
    { range: { start: { line: 1, column: 9 }, end: { line: 1, column: 9 } }, text: '7' },
  ]);
  if (!e4.ok) return;
  commitEditWithHistory({
    bufferManager: manager,
    buffer,
    appliedRecords: e4.appliedRecords,
    inverseRecords: e4.inverseRecords,
    nextContent: e4.nextContent,
    nextLineOffsets: e4.nextLineOffsets,
    source: 'user',
    label: 'Branch edit',
    cursorBefore: { line: 1, column: 9 },
    cursorAfter: { line: 1, column: 10 },
    nowMs: 17_000,
  });
  assert.equal(buffer.redoStack.length, 0);

  const redoEmpty = performRedo(manager, buffer, 1, 18_000);
  assert.equal(redoEmpty.ok, false);
  if (!redoEmpty.ok) assert.equal(redoEmpty.code, 'NOTHING_TO_REDO');

  // 7. Stack cap respected
  for (let i = 0; i < 10; i++) {
    const stepEdit = applyTextEditsToContent(buffer.content, [
      { range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }, text: '//x\n' },
    ]);
    if (!stepEdit.ok) return;
    commitEditWithHistory({
      bufferManager: manager,
      buffer,
      appliedRecords: stepEdit.appliedRecords,
      inverseRecords: stepEdit.inverseRecords,
      nextContent: stepEdit.nextContent,
      nextLineOffsets: stepEdit.nextLineOffsets,
      source: 'user',
      label: `Step ${i}`,
      cursorBefore: null,
      cursorAfter: null,
      preventMerge: true,
      maxHistoryEntries: 5,
      nowMs: 20_000 + i * 2000,
    });
  }
  assert.equal(buffer.undoStack.length, 5);
});
