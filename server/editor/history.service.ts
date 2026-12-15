import { randomBytes } from 'node:crypto';
import {
  EDITOR_LIMITS,
  type AppliedTextEditRecord,
  type EditorBufferState,
  type EditorPosition,
  type HistoryEntry,
} from './types';
import { applyTextEditsToContent } from './operations.service';
import type { EditorBufferManager } from './buffer.service';

export interface RecordEditHistoryInput {
  bufferManager: EditorBufferManager;
  buffer: EditorBufferState;
  appliedRecords: AppliedTextEditRecord[];
  inverseRecords: AppliedTextEditRecord[];
  nextContent: string;
  nextLineOffsets: number[];
  source: HistoryEntry['source'];
  label: string;
  cursorBefore: EditorPosition | null;
  cursorAfter: EditorPosition | null;
  preventMerge?: boolean;
  nowMs?: number;
  mergeWindowMs?: number;
  maxHistoryEntries?: number;
}

function isSimpleSingleTypingEdit(
  entry: HistoryEntry | undefined,
  newRecords: AppliedTextEditRecord[],
  nowMs: number,
  mergeWindowMs: number
): boolean {
  if (!entry || !entry.canMergeWithNext || entry.source !== 'user') return false;
  if (nowMs - entry.timestampMs > mergeWindowMs) return false;
  if (entry.operations.length !== 1 || newRecords.length !== 1) return false;

  const prevOp = entry.operations[0];
  const nextOp = newRecords[0];

  // Coalesce contiguous single-line inserts (typing) or contiguous single-char deletes
  if (prevOp.kind === 'insert' && nextOp.kind === 'insert') {
    const noNewline = !prevOp.newText.includes('\n') && !nextOp.newText.includes('\n');
    if (!noNewline || nextOp.newText.length > 4) return false;
    return (
      prevOp.range.end.line === nextOp.previousRange.start.line &&
      prevOp.range.end.column === nextOp.previousRange.start.column
    );
  }

  if (prevOp.kind === 'delete' && nextOp.kind === 'delete') {
    const noNewline = !prevOp.previousText.includes('\n') && !nextOp.previousText.includes('\n');
    if (!noNewline || nextOp.previousText.length > 4) return false;
    return (
      prevOp.range.start.line === nextOp.previousRange.end.line &&
      prevOp.range.start.column === nextOp.previousRange.end.column
    );
  }

  return false;
}

export function commitEditWithHistory(input: RecordEditHistoryInput): {
  buffer: EditorBufferState;
  entry: HistoryEntry;
  mergedWithPrevious: boolean;
} {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const mergeWindowMs = input.mergeWindowMs ?? EDITOR_LIMITS.DEFAULT_MERGE_WINDOW_MS;
  const maxEntries = input.maxHistoryEntries ?? EDITOR_LIMITS.MAX_HISTORY_ENTRIES;

  const bufferRevisionBefore = input.buffer.bufferRevision;
  input.bufferManager.updateBufferContent(input.buffer, {
    nextContent: input.nextContent,
    nextLineOffsets: input.nextLineOffsets,
    nowIso,
  });
  const bufferRevisionAfter = input.buffer.bufferRevision;

  // Any new edit invalidates redo stack
  input.buffer.redoStack = [];

  const lastEntry = input.buffer.undoStack[input.buffer.undoStack.length - 1];
  if (
    !input.preventMerge &&
    input.source === 'user' &&
    isSimpleSingleTypingEdit(lastEntry, input.appliedRecords, nowMs, mergeWindowMs)
  ) {
    const prevOp = lastEntry.operations[0];
    const nextOp = input.appliedRecords[0];
    const prevInv = lastEntry.inverseOperations[0];
    const nextInv = input.inverseRecords[0];

    if (prevOp.kind === 'insert' && nextOp.kind === 'insert') {
      lastEntry.operations = [
        {
          ...prevOp,
          range: { start: prevOp.range.start, end: nextOp.range.end },
          newText: prevOp.newText + nextOp.newText,
          endOffset: nextOp.endOffset,
        },
      ];
      lastEntry.inverseOperations = [
        {
          ...prevInv,
          previousRange: { start: prevOp.range.start, end: nextOp.range.end },
          previousText: prevInv.previousText + nextInv.previousText,
        },
      ];
    } else if (prevOp.kind === 'delete' && nextOp.kind === 'delete') {
      lastEntry.operations = [
        {
          ...prevOp,
          previousRange: { start: nextOp.previousRange.start, end: prevOp.previousRange.end },
          range: nextOp.range,
          previousText: nextOp.previousText + prevOp.previousText,
        },
      ];
      lastEntry.inverseOperations = [
        {
          ...prevInv,
          previousRange: nextOp.range,
          range: { start: nextOp.previousRange.start, end: prevOp.previousRange.end },
          newText: nextInv.newText + prevInv.newText,
        },
      ];
    }

    lastEntry.timestampMs = nowMs;
    lastEntry.cursorAfter = input.cursorAfter;
    lastEntry.bufferRevisionAfter = bufferRevisionAfter;
    return { buffer: input.buffer, entry: lastEntry, mergedWithPrevious: true };
  }

  const canMergeWithNext =
    !input.preventMerge &&
    input.source === 'user' &&
    input.appliedRecords.length === 1 &&
    !input.appliedRecords[0].newText.includes('\n') &&
    !input.appliedRecords[0].previousText.includes('\n');

  const entry: HistoryEntry = {
    entryId: `hist_${randomBytes(6).toString('hex')}`,
    timestampMs: nowMs,
    label: input.label,
    source: input.source,
    operations: input.appliedRecords,
    inverseOperations: input.inverseRecords,
    cursorBefore: input.cursorBefore,
    cursorAfter: input.cursorAfter,
    bufferRevisionBefore,
    bufferRevisionAfter,
    canMergeWithNext,
  };

  input.buffer.undoStack.push(entry);
  if (input.buffer.undoStack.length > maxEntries) {
    input.buffer.undoStack.splice(0, input.buffer.undoStack.length - maxEntries);
  }

  return { buffer: input.buffer, entry, mergedWithPrevious: false };
}

export type UndoRedoOutcome =
  | {
      ok: true;
      buffer: EditorBufferState;
      stepsApplied: number;
      cursorPosition: EditorPosition | null;
      historyEntryIds: string[];
    }
  | {
      ok: false;
      status: 400 | 409;
      code: string;
      error: string;
    };

export function performUndo(
  bufferManager: EditorBufferManager,
  buffer: EditorBufferState,
  steps = 1,
  nowMs?: number
): UndoRedoOutcome {
  if (buffer.undoStack.length === 0) {
    return {
      ok: false,
      status: 409,
      code: 'NOTHING_TO_UNDO',
      error: 'Undo stack is empty for this document.',
    };
  }

  const count = Math.min(Math.max(1, steps), buffer.undoStack.length);
  const appliedIds: string[] = [];
  let cursorPos: EditorPosition | null = null;
  const nowIso = new Date(nowMs ?? Date.now()).toISOString();

  for (let i = 0; i < count; i++) {
    const entry = buffer.undoStack.pop();
    if (!entry) break;

    const edits = entry.inverseOperations.map((inv) => ({
      range: inv.previousRange,
      text: inv.newText,
    }));

    const applied = applyTextEditsToContent(buffer.content, edits);
    if (!applied.ok) {
      // Restore stack entry on unexpected failure
      buffer.undoStack.push(entry);
      return {
        ok: false,
        status: 409,
        code: 'UNDO_REPLAY_CONFLICT',
        error: `Cannot undo history entry "${entry.entryId}": ${applied.error}`,
      };
    }

    bufferManager.updateBufferContent(buffer, {
      nextContent: applied.nextContent,
      nextLineOffsets: applied.nextLineOffsets,
      nowIso,
    });

    // After undo, push back onto redo stack with merging disabled
    entry.canMergeWithNext = false;
    buffer.redoStack.push(entry);
    appliedIds.push(entry.entryId);
    cursorPos = entry.cursorBefore ?? entry.inverseOperations[0]?.range.end ?? null;
  }

  return {
    ok: true,
    buffer,
    stepsApplied: appliedIds.length,
    cursorPosition: cursorPos,
    historyEntryIds: appliedIds,
  };
}

export function performRedo(
  bufferManager: EditorBufferManager,
  buffer: EditorBufferState,
  steps = 1,
  nowMs?: number
): UndoRedoOutcome {
  if (buffer.redoStack.length === 0) {
    return {
      ok: false,
      status: 409,
      code: 'NOTHING_TO_REDO',
      error: 'Redo stack is empty for this document.',
    };
  }

  const count = Math.min(Math.max(1, steps), buffer.redoStack.length);
  const appliedIds: string[] = [];
  let cursorPos: EditorPosition | null = null;
  const nowIso = new Date(nowMs ?? Date.now()).toISOString();

  for (let i = 0; i < count; i++) {
    const entry = buffer.redoStack.pop();
    if (!entry) break;

    const edits = entry.operations.map((op) => ({
      range: op.previousRange,
      text: op.newText,
    }));

    const applied = applyTextEditsToContent(buffer.content, edits);
    if (!applied.ok) {
      buffer.redoStack.push(entry);
      return {
        ok: false,
        status: 409,
        code: 'REDO_REPLAY_CONFLICT',
        error: `Cannot redo history entry "${entry.entryId}": ${applied.error}`,
      };
    }

    bufferManager.updateBufferContent(buffer, {
      nextContent: applied.nextContent,
      nextLineOffsets: applied.nextLineOffsets,
      nowIso,
    });

    entry.canMergeWithNext = false;
    buffer.undoStack.push(entry);
    appliedIds.push(entry.entryId);
    cursorPos = entry.cursorAfter ?? entry.operations[entry.operations.length - 1]?.range.end ?? null;
  }

  return {
    ok: true,
    buffer,
    stepsApplied: appliedIds.length,
    cursorPosition: cursorPos,
    historyEntryIds: appliedIds,
  };
}
