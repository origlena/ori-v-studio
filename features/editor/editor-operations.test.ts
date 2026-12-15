import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyTextEditsToContent,
  buildFullReplaceEdit,
  computeLineOffsets,
  offsetToPosition,
  positionToOffsetStrict,
} from '@/server/editor/operations.service';

test('Phase 07 Text Operations Engine: line/column table, strict bounds, overlap rejection, multi-edit inverse coordinates, and max byte enforcement', () => {
  const sample = 'alpha\nbeta\ngamma';
  const offsets = computeLineOffsets(sample);
  assert.deepEqual(offsets, [0, 6, 11]);
  assert.deepEqual(offsetToPosition(offsets, 6), { line: 2, column: 1 });
  assert.deepEqual(positionToOffsetStrict(sample, offsets, { line: 3, column: 6 }), {
    ok: true,
    offset: 16,
  });

  // Out-of-bounds line or column fails cleanly
  const oobLine = applyTextEditsToContent(sample, [
    {
      range: { start: { line: 9, column: 1 }, end: { line: 9, column: 1 } },
      text: 'x',
    },
  ]);
  assert.equal(oobLine.ok, false);
  if (!oobLine.ok) assert.equal(oobLine.code, 'INVALID_EDIT_RANGE');

  // Inverted range fails cleanly
  const inverted = applyTextEditsToContent(sample, [
    {
      range: { start: { line: 2, column: 4 }, end: { line: 1, column: 2 } },
      text: 'x',
    },
  ]);
  assert.equal(inverted.ok, false);
  if (!inverted.ok) assert.equal(inverted.code, 'INVALID_EDIT_RANGE');

  // Overlapping edits are rejected atomically without partial mutation
  const overlap = applyTextEditsToContent(sample, [
    {
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 4 } },
      text: 'X',
    },
    {
      range: { start: { line: 1, column: 3 }, end: { line: 1, column: 5 } },
      text: 'Y',
    },
  ]);
  assert.equal(overlap.ok, false);
  if (!overlap.ok) assert.equal(overlap.code, 'OVERLAPPING_EDIT_OPERATIONS');

  // Multi-edit batch altering line count produces calibrated post-edit inverse ranges
  const batch = applyTextEditsToContent(sample, [
    {
      range: { start: { line: 1, column: 1 }, end: { line: 1, column: 6 } },
      text: 'ALPHA_1\nALPHA_2',
    },
    {
      range: { start: { line: 3, column: 1 }, end: { line: 3, column: 6 } },
      text: 'GAMMA_DONE',
    },
  ]);
  assert.equal(batch.ok, true);
  if (batch.ok) {
    assert.equal(batch.nextContent, 'ALPHA_1\nALPHA_2\nbeta\nGAMMA_DONE');
    // Replaying inverseRecords must restore the exact original content
    const undo = applyTextEditsToContent(
      batch.nextContent,
      batch.inverseRecords.map((inv) => ({
        range: inv.previousRange,
        text: inv.newText,
      }))
    );
    assert.equal(undo.ok, true);
    if (undo.ok) {
      assert.equal(undo.nextContent, sample);
    }
  }

  // Max-byte enforcement returns BUFFER_SIZE_LIMIT_EXCEEDED
  const oversized = applyTextEditsToContent(
    sample,
    [buildFullReplaceEdit(sample, 'x'.repeat(200))],
    { maxBytes: 64 }
  );
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.equal(oversized.code, 'BUFFER_SIZE_LIMIT_EXCEEDED');
});
