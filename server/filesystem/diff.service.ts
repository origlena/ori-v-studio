import type { ProjectsDataStore } from '@/server/projects/types';
import {
  DEFAULT_VFS_CONFIG,
  type VfsActor,
  type VfsConfig,
  type VfsContentStorageAdapter,
  type VfsDataStore,
} from './types';
import { authorizeProjectVfsAccess } from './permissions.service';
import { readFileContent } from './content.service';
import { computeSha256Hex } from './path-utils';
import { vfsDiffRequestSchema } from './validation';

export interface DiffLineEntry {
  type: 'unchanged' | 'added' | 'removed' | 'modified';
  sourceLineNumber: number | null;
  targetLineNumber: number | null;
  sourceText?: string;
  targetText?: string;
}

export interface DiffHunk {
  sourceStart: number;
  sourceCount: number;
  targetStart: number;
  targetCount: number;
  lines: DiffLineEntry[];
}

export interface VfsDiffResult {
  identical: boolean;
  isBinaryComparison: boolean;
  source: {
    fileId: string | null;
    label: string;
    size: number;
    contentHash: string;
    isBinary: boolean;
    mimeType: string;
  };
  target: {
    fileId: string | null;
    label: string;
    size: number;
    contentHash: string;
    isBinary: boolean;
    mimeType: string;
  };
  addedLines: Array<{ lineNumber: number; text: string }>;
  removedLines: Array<{ lineNumber: number; text: string }>;
  modifiedLines: Array<{
    sourceLineNumber: number;
    targetLineNumber: number;
    before: string;
    after: string;
  }>;
  hunks: DiffHunk[];
  summary: {
    added: number;
    removed: number;
    modified: number;
    unchanged: number;
  };
}

export type VfsDiffOutcome =
  | { ok: true; diff: VfsDiffResult }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 413 | 500;
      code: string;
      error: string;
    };

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.replace(/\r\n/g, '\n').split('\n');
}

type RawOp =
  | { kind: 'equal'; sIdx: number; tIdx: number; text: string }
  | { kind: 'delete'; sIdx: number; text: string }
  | { kind: 'insert'; tIdx: number; text: string };

/**
 * Deterministic LCS line diff with common prefix/suffix trimming so typical
 * source edits run in linear time and stay bounded in memory.
 */
function computeLineOperations(sourceLines: string[], targetLines: string[]): RawOp[] {
  let prefix = 0;
  while (
    prefix < sourceLines.length &&
    prefix < targetLines.length &&
    sourceLines[prefix] === targetLines[prefix]
  ) {
    prefix++;
  }

  let sEnd = sourceLines.length - 1;
  let tEnd = targetLines.length - 1;
  while (sEnd >= prefix && tEnd >= prefix && sourceLines[sEnd] === targetLines[tEnd]) {
    sEnd--;
    tEnd--;
  }

  const ops: RawOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'equal', sIdx: i, tIdx: i, text: sourceLines[i]! });
  }

  const midS = sourceLines.slice(prefix, sEnd + 1);
  const midT = targetLines.slice(prefix, tEnd + 1);
  const m = midS.length;
  const n = midT.length;

  // Guard against quadratic DP explosion on huge divergent line counts
  const MAX_DP_CELLS = 2_000_000;
  if (m * n > MAX_DP_CELLS) {
    for (let i = 0; i < m; i++) {
      ops.push({ kind: 'delete', sIdx: prefix + i, text: midS[i]! });
    }
    for (let j = 0; j < n; j++) {
      ops.push({ kind: 'insert', tIdx: prefix + j, text: midT[j]! });
    }
  } else if (m > 0 || n > 0) {
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midS[i] === midT[j]) {
          dp[i]![j] = dp[i + 1]![j + 1]! + 1;
        } else {
          dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midS[i] === midT[j]) {
        ops.push({ kind: 'equal', sIdx: prefix + i, tIdx: prefix + j, text: midS[i]! });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ kind: 'delete', sIdx: prefix + i, text: midS[i]! });
        i++;
      } else {
        ops.push({ kind: 'insert', tIdx: prefix + j, text: midT[j]! });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: 'delete', sIdx: prefix + i, text: midS[i]! });
      i++;
    }
    while (j < n) {
      ops.push({ kind: 'insert', tIdx: prefix + j, text: midT[j]! });
      j++;
    }
  }

  const suffixCount = sourceLines.length - 1 - sEnd;
  for (let k = 0; k < suffixCount; k++) {
    const si = sEnd + 1 + k;
    const ti = tEnd + 1 + k;
    ops.push({ kind: 'equal', sIdx: si, tIdx: ti, text: sourceLines[si]! });
  }

  return ops;
}

export function computeTextLineDiff(sourceText: string, targetText: string) {
  const sourceLines = splitLines(sourceText);
  const targetLines = splitLines(targetText);
  const rawOps = computeLineOperations(sourceLines, targetLines);

  const addedLines: Array<{ lineNumber: number; text: string }> = [];
  const removedLines: Array<{ lineNumber: number; text: string }> = [];
  const modifiedLines: Array<{
    sourceLineNumber: number;
    targetLineNumber: number;
    before: string;
    after: string;
  }> = [];
  const hunks: DiffHunk[] = [];
  let unchanged = 0;

  // Group contiguous non-equal runs into hunks and pair delete+insert runs as modified lines
  let idx = 0;
  while (idx < rawOps.length) {
    const op = rawOps[idx]!;
    if (op.kind === 'equal') {
      unchanged += 1;
      idx++;
      continue;
    }

    const deletes: Array<Extract<RawOp, { kind: 'delete' }>> = [];
    const inserts: Array<Extract<RawOp, { kind: 'insert' }>> = [];
    while (idx < rawOps.length && rawOps[idx]!.kind !== 'equal') {
      const cur = rawOps[idx]!;
      if (cur.kind === 'delete') deletes.push(cur);
      else if (cur.kind === 'insert') inserts.push(cur);
      idx++;
    }

    const hunkLines: DiffLineEntry[] = [];
    const pairedCount = Math.min(deletes.length, inserts.length);
    for (let p = 0; p < pairedCount; p++) {
      const del = deletes[p]!;
      const ins = inserts[p]!;
      modifiedLines.push({
        sourceLineNumber: del.sIdx + 1,
        targetLineNumber: ins.tIdx + 1,
        before: del.text,
        after: ins.text,
      });
      hunkLines.push({
        type: 'modified',
        sourceLineNumber: del.sIdx + 1,
        targetLineNumber: ins.tIdx + 1,
        sourceText: del.text,
        targetText: ins.text,
      });
    }

    for (let d = pairedCount; d < deletes.length; d++) {
      const del = deletes[d]!;
      removedLines.push({ lineNumber: del.sIdx + 1, text: del.text });
      hunkLines.push({
        type: 'removed',
        sourceLineNumber: del.sIdx + 1,
        targetLineNumber: null,
        sourceText: del.text,
      });
    }

    for (let insIdx = pairedCount; insIdx < inserts.length; insIdx++) {
      const ins = inserts[insIdx]!;
      addedLines.push({ lineNumber: ins.tIdx + 1, text: ins.text });
      hunkLines.push({
        type: 'added',
        sourceLineNumber: null,
        targetLineNumber: ins.tIdx + 1,
        targetText: ins.text,
      });
    }

    const firstSource = deletes[0] ? deletes[0].sIdx + 1 : 0;
    const firstTarget = inserts[0] ? inserts[0].tIdx + 1 : 0;
    hunks.push({
      sourceStart: firstSource,
      sourceCount: deletes.length,
      targetStart: firstTarget,
      targetCount: inserts.length,
      lines: hunkLines,
    });
  }

  return {
    addedLines,
    removedLines,
    modifiedLines,
    hunks,
    summary: {
      added: addedLines.length,
      removed: removedLines.length,
      modified: modifiedLines.length,
      unchanged,
    },
  };
}

/**
 * Module I — Lightweight File Comparison & Diff Engine (NO Git branching).
 * - Supports comparing two text files in the same project, a project file against
 *   proposed text, or two text snapshots.
 * - Enforces configurable max diff size (`maxDiffBytes`).
 * - Handles binary files cleanly by comparing SHA-256 hashes & metadata only.
 */
export async function diffProjectFiles(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: VfsActor,
  projectId: string,
  rawBody: unknown,
  configOverride?: Partial<VfsConfig>
): Promise<VfsDiffOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = vfsDiffRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DIFF_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid diff payload.',
    };
  }

  const config: VfsConfig = { ...DEFAULT_VFS_CONFIG, ...configOverride };

  let sourceMeta: {
    fileId: string | null;
    label: string;
    size: number;
    contentHash: string;
    isBinary: boolean;
    mimeType: string;
    text: string | null;
  };
  let targetMeta: typeof sourceMeta;

  if (parsed.data.sourceFileId) {
    const srcRead = await readFileContent(
      projectsStore,
      vfsStore,
      storage,
      actor,
      projectId,
      parsed.data.sourceFileId,
      { config }
    );
    if (!srcRead.ok) return srcRead;
    sourceMeta = {
      fileId: srcRead.file.fileId,
      label: parsed.data.sourceLabel ?? srcRead.file.path,
      size: srcRead.file.size,
      contentHash: srcRead.contentHash,
      isBinary: srcRead.file.isBinary,
      mimeType: srcRead.file.mimeType,
      text: srcRead.file.isBinary ? null : srcRead.content,
    };
  } else {
    const srcText = parsed.data.sourceText ?? '';
    const srcBuf = Buffer.from(srcText, 'utf8');
    sourceMeta = {
      fileId: null,
      label: parsed.data.sourceLabel ?? 'source',
      size: srcBuf.byteLength,
      contentHash: computeSha256Hex(srcBuf),
      isBinary: false,
      mimeType: 'text/plain',
      text: srcText,
    };
  }

  if (parsed.data.targetFileId) {
    const tgtRead = await readFileContent(
      projectsStore,
      vfsStore,
      storage,
      actor,
      projectId,
      parsed.data.targetFileId,
      { config }
    );
    if (!tgtRead.ok) return tgtRead;
    targetMeta = {
      fileId: tgtRead.file.fileId,
      label: parsed.data.targetLabel ?? tgtRead.file.path,
      size: tgtRead.file.size,
      contentHash: tgtRead.contentHash,
      isBinary: tgtRead.file.isBinary,
      mimeType: tgtRead.file.mimeType,
      text: tgtRead.file.isBinary ? null : tgtRead.content,
    };
  } else {
    const tgtText = parsed.data.targetText ?? '';
    const tgtBuf = Buffer.from(tgtText, 'utf8');
    targetMeta = {
      fileId: null,
      label: parsed.data.targetLabel ?? 'target',
      size: tgtBuf.byteLength,
      contentHash: computeSha256Hex(tgtBuf),
      isBinary: false,
      mimeType: 'text/plain',
      text: tgtText,
    };
  }

  // Binary comparison: compare hashes & metadata cleanly without text line diffing
  if (sourceMeta.isBinary || targetMeta.isBinary) {
    return {
      ok: true,
      diff: {
        identical: sourceMeta.contentHash === targetMeta.contentHash,
        isBinaryComparison: true,
        source: {
          fileId: sourceMeta.fileId,
          label: sourceMeta.label,
          size: sourceMeta.size,
          contentHash: sourceMeta.contentHash,
          isBinary: sourceMeta.isBinary,
          mimeType: sourceMeta.mimeType,
        },
        target: {
          fileId: targetMeta.fileId,
          label: targetMeta.label,
          size: targetMeta.size,
          contentHash: targetMeta.contentHash,
          isBinary: targetMeta.isBinary,
          mimeType: targetMeta.mimeType,
        },
        addedLines: [],
        removedLines: [],
        modifiedLines: [],
        hunks: [],
        summary: { added: 0, removed: 0, modified: 0, unchanged: 0 },
      },
    };
  }

  // Enforce diff byte size limit
  if (sourceMeta.size > config.maxDiffBytes || targetMeta.size > config.maxDiffBytes) {
    return {
      ok: false,
      status: 413,
      code: 'DIFF_FILE_TOO_LARGE',
      error: `Files larger than ${config.maxDiffBytes} bytes cannot be line-diffed.`,
    };
  }

  const identical = sourceMeta.contentHash === targetMeta.contentHash;
  if (identical) {
    const lineCount = splitLines(sourceMeta.text ?? '').length;
    return {
      ok: true,
      diff: {
        identical: true,
        isBinaryComparison: false,
        source: {
          fileId: sourceMeta.fileId,
          label: sourceMeta.label,
          size: sourceMeta.size,
          contentHash: sourceMeta.contentHash,
          isBinary: false,
          mimeType: sourceMeta.mimeType,
        },
        target: {
          fileId: targetMeta.fileId,
          label: targetMeta.label,
          size: targetMeta.size,
          contentHash: targetMeta.contentHash,
          isBinary: false,
          mimeType: targetMeta.mimeType,
        },
        addedLines: [],
        removedLines: [],
        modifiedLines: [],
        hunks: [],
        summary: { added: 0, removed: 0, modified: 0, unchanged: lineCount },
      },
    };
  }

  const computed = computeTextLineDiff(sourceMeta.text ?? '', targetMeta.text ?? '');
  return {
    ok: true,
    diff: {
      identical: false,
      isBinaryComparison: false,
      source: {
        fileId: sourceMeta.fileId,
        label: sourceMeta.label,
        size: sourceMeta.size,
        contentHash: sourceMeta.contentHash,
        isBinary: false,
        mimeType: sourceMeta.mimeType,
      },
      target: {
        fileId: targetMeta.fileId,
        label: targetMeta.label,
        size: targetMeta.size,
        contentHash: targetMeta.contentHash,
        isBinary: false,
        mimeType: targetMeta.mimeType,
      },
      ...computed,
    },
  };
}
