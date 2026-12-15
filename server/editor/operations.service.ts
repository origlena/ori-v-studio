import {
  EDITOR_LIMITS,
  type AppliedTextEditRecord,
  type EditorPosition,
  type EditorRange,
  type TextEditInput,
  type TextEditKind,
} from './types';

export function computeLineOffsets(content: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10 /* '\n' */) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function getLineEndOffset(
  content: string,
  lineOffsets: number[],
  lineIndexZeroBased: number
): number {
  const nextLineStart =
    lineIndexZeroBased + 1 < lineOffsets.length
      ? lineOffsets[lineIndexZeroBased + 1] - 1 // exclude trailing '\n'
      : content.length;
  // Strip optional '\r' before '\n' so positionToOffset respects line bounds cleanly
  if (nextLineStart > lineOffsets[lineIndexZeroBased] && content.charCodeAt(nextLineStart - 1) === 13) {
    return nextLineStart - 1;
  }
  return nextLineStart;
}

export function positionToOffset(
  content: string,
  lineOffsets: number[],
  position: EditorPosition
): number {
  const lineIdx = Math.min(Math.max(0, position.line - 1), lineOffsets.length - 1);
  const lineStart = lineOffsets[lineIdx] ?? 0;
  const lineEnd = getLineEndOffset(content, lineOffsets, lineIdx);
  const rawOffset = lineStart + Math.max(0, position.column - 1);
  return Math.min(rawOffset, lineEnd);
}

export function positionToOffsetStrict(
  content: string,
  lineOffsets: number[],
  position: EditorPosition
): { ok: true; offset: number } | { ok: false; error: string } {
  if (!Number.isInteger(position.line) || position.line < 1 || position.line > lineOffsets.length) {
    return {
      ok: false,
      error: `Line ${position.line} is out of bounds (document has ${lineOffsets.length} lines).`,
    };
  }
  const lineIdx = position.line - 1;
  const lineStart = lineOffsets[lineIdx];
  const lineEnd = getLineEndOffset(content, lineOffsets, lineIdx);
  const maxCol = lineEnd - lineStart + 1;
  if (!Number.isInteger(position.column) || position.column < 1 || position.column > maxCol) {
    return {
      ok: false,
      error: `Column ${position.column} on line ${position.line} is out of bounds (max column is ${maxCol}).`,
    };
  }
  return {
    ok: true,
    offset: lineStart + position.column - 1,
  };
}

export function offsetToPosition(lineOffsets: number[], offset: number): EditorPosition {
  const clamped = Math.max(0, offset);
  let low = 0;
  let high = lineOffsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineOffsets[mid] <= clamped) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const lineIdx = Math.max(0, low - 1);
  return {
    line: lineIdx + 1,
    column: clamped - lineOffsets[lineIdx] + 1,
  };
}

export function buildFullReplaceEdit(currentContent: string, nextText: string): TextEditInput {
  const offsets = computeLineOffsets(currentContent);
  const endPos = offsetToPosition(offsets, currentContent.length);
  return {
    range: {
      start: { line: 1, column: 1 },
      end: endPos,
    },
    text: nextText,
  };
}

export type ApplyTextEditsOutcome =
  | {
      ok: true;
      nextContent: string;
      nextLineOffsets: number[];
      appliedRecords: AppliedTextEditRecord[];
      inverseRecords: AppliedTextEditRecord[];
    }
  | {
      ok: false;
      code:
        | 'INVALID_EDIT_RANGE'
        | 'OVERLAPPING_EDIT_OPERATIONS'
        | 'BUFFER_SIZE_LIMIT_EXCEEDED';
      error: string;
    };

function classifyEditKind(
  previousText: string,
  newText: string,
  forcedKind?: TextEditKind
): TextEditKind {
  if (forcedKind) return forcedKind;
  if (previousText.length === 0 && newText.length > 0) return 'insert';
  if (previousText.length > 0 && newText.length === 0) return 'delete';
  return 'replace';
}

/**
 * Atomically validates and applies one or more non-overlapping range edits to
 * document text, producing exact forward (`appliedRecords`) and backward
 * (`inverseRecords`) operation descriptors calibrated against post-edit coordinates
 * so batch undo/redo is exact even when multiple edits shift downstream lines.
 */
export function applyTextEditsToContent(
  content: string,
  edits: TextEditInput[],
  options?: { forcedKind?: TextEditKind; maxBytes?: number }
): ApplyTextEditsOutcome {
  if (edits.length === 0) {
    const offsets = computeLineOffsets(content);
    return {
      ok: true,
      nextContent: content,
      nextLineOffsets: offsets,
      appliedRecords: [],
      inverseRecords: [],
    };
  }

  const origOffsets = computeLineOffsets(content);
  const resolved: Array<{
    index: number;
    range: EditorRange;
    text: string;
    startOffset: number;
    endOffset: number;
    previousText: string;
  }> = [];

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    const startRes = positionToOffsetStrict(content, origOffsets, edit.range.start);
    if (!startRes.ok) {
      return {
        ok: false,
        code: 'INVALID_EDIT_RANGE',
        error: `Edit #${i + 1} start out of bounds: ${startRes.error}`,
      };
    }
    const endRes = positionToOffsetStrict(content, origOffsets, edit.range.end);
    if (!endRes.ok) {
      return {
        ok: false,
        code: 'INVALID_EDIT_RANGE',
        error: `Edit #${i + 1} end out of bounds: ${endRes.error}`,
      };
    }
    if (endRes.offset < startRes.offset) {
      return {
        ok: false,
        code: 'INVALID_EDIT_RANGE',
        error: `Edit #${i + 1} has inverted range (end before start).`,
      };
    }
    resolved.push({
      index: i,
      range: edit.range,
      text: edit.text,
      startOffset: startRes.offset,
      endOffset: endRes.offset,
      previousText: content.slice(startRes.offset, endRes.offset),
    });
  }

  // Sort ascending to detect overlaps cleanly
  const ascending = [...resolved].sort(
    (a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset || a.index - b.index
  );

  for (let i = 1; i < ascending.length; i++) {
    const prev = ascending[i - 1];
    const curr = ascending[i];
    if (
      prev.endOffset > curr.startOffset ||
      (prev.startOffset === curr.startOffset && prev.endOffset === curr.endOffset)
    ) {
      return {
        ok: false,
        code: 'OVERLAPPING_EDIT_OPERATIONS',
        error: `Overlapping or duplicate edit ranges detected at offsets ${curr.startOffset}..${curr.endOffset}.`,
      };
    }
  }

  // Apply in reverse document order so earlier offsets stay valid
  const descending = [...ascending].reverse();
  let nextContent = content;
  for (const item of descending) {
    nextContent =
      nextContent.slice(0, item.startOffset) +
      item.text +
      nextContent.slice(item.endOffset);
  }

  const maxBytes = options?.maxBytes ?? EDITOR_LIMITS.MAX_BUFFER_BYTES;
  if (Buffer.byteLength(nextContent, 'utf8') > maxBytes) {
    return {
      ok: false,
      code: 'BUFFER_SIZE_LIMIT_EXCEEDED',
      error: `Buffer size exceeds maximum allowed ${maxBytes} bytes for text documents.`,
    };
  }

  const nextLineOffsets = computeLineOffsets(nextContent);

  const appliedRecords: AppliedTextEditRecord[] = [];
  const inverseRecords: AppliedTextEditRecord[] = [];

  let cumulativeDelta = 0;
  for (const item of ascending) {
    const newStartOffset = item.startOffset + cumulativeDelta;
    const newEndOffset = newStartOffset + item.text.length;
    const postRange: EditorRange = {
      start: offsetToPosition(nextLineOffsets, newStartOffset),
      end: offsetToPosition(nextLineOffsets, newEndOffset),
    };
    const kind = classifyEditKind(item.previousText, item.text, options?.forcedKind);
    const invKind = classifyEditKind(item.text, item.previousText, options?.forcedKind);

    appliedRecords.push({
      kind,
      previousRange: item.range,
      range: postRange,
      previousText: item.previousText,
      newText: item.text,
      startOffset: item.startOffset,
      endOffset: newEndOffset,
    });

    inverseRecords.push({
      kind: invKind,
      previousRange: postRange,
      range: item.range,
      previousText: item.text,
      newText: item.previousText,
      startOffset: newStartOffset,
      endOffset: newEndOffset,
    });

    cumulativeDelta += item.text.length - item.previousText.length;
  }

  return {
    ok: true,
    nextContent,
    nextLineOffsets,
    appliedRecords,
    inverseRecords,
  };
}
