import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BufferCapacityError,
  EditorBufferManager,
  detectLineEnding,
  toEditorDocumentSummary,
} from '@/server/editor/buffer.service';
import { EDITOR_LIMITS } from '@/server/editor/types';

test('Phase 07 Buffer Engine: CRLF/LF tracking, dirty transitions, clean LRU eviction, and dirty-capacity protection', () => {
  const manager = new EditorBufferManager();
  const projectId = 'proj_buf0000000001';

  assert.equal(detectLineEnding('a\r\nb\r\n'), 'CRLF');
  assert.equal(detectLineEnding('a\nb\n'), 'LF');

  // Open buffer 1 with CRLF content
  const first = manager.openOrGetBuffer({
    projectId,
    fileId: 'file_0000000000000001',
    ownerUid: 'uid-alice',
    virtualPath: 'f1.ts',
    fileName: 'f1.ts',
    languageId: 'typescript',
    content: 'const x = 1;\r\nconst y = 2;',
    contentRevisionId: 'crev_1',
    contentHash: 'hash_base_1',
    vfsVersion: 1,
    nowIso: '2026-12-14T10:00:00.000Z',
  });
  assert.equal(first.created, true);
  assert.equal(first.buffer.lineEnding, 'CRLF');
  assert.equal(first.buffer.lineCount, 2);

  // Clean LRU eviction when exceeding MAX_OPEN_BUFFERS_PER_PROJECT
  for (let i = 2; i <= EDITOR_LIMITS.MAX_OPEN_BUFFERS_PER_PROJECT; i++) {
    const padded = String(i).padStart(16, '0');
    const sec = String(i).padStart(2, '0');
    manager.openOrGetBuffer({
      projectId,
      fileId: `file_${padded}`,
      ownerUid: 'uid-alice',
      virtualPath: `f${i}.ts`,
      fileName: `f${i}.ts`,
      languageId: 'typescript',
      content: `export const n${i} = ${i};`,
      contentRevisionId: `crev_${i}`,
      contentHash: `hash_${i}`,
      vfsVersion: 1,
      nowIso: `2026-12-14T10:00:${sec}.000Z`,
    });
  }
  assert.equal(manager.listProjectBuffers(projectId).length, EDITOR_LIMITS.MAX_OPEN_BUFFERS_PER_PROJECT);

  // Opening one more clean buffer evicts the oldest clean buffer (file_...0001)
  const overflow = manager.openOrGetBuffer({
    projectId,
    fileId: 'file_0000000000000099',
    ownerUid: 'uid-alice',
    virtualPath: 'f99.ts',
    fileName: 'f99.ts',
    languageId: 'typescript',
    content: 'export const n99 = 99;',
    contentRevisionId: 'crev_99',
    contentHash: 'hash_99',
    vfsVersion: 1,
    nowIso: '2026-12-14T10:01:00.000Z',
  });
  assert.equal(overflow.created, true);
  assert.equal(manager.getBuffer(projectId, 'file_0000000000000001'), null);
  assert.equal(manager.listProjectBuffers(projectId).length, EDITOR_LIMITS.MAX_OPEN_BUFFERS_PER_PROJECT);

  // Mark every currently open buffer dirty; trying to open one more throws BufferCapacityError
  for (const buf of manager.listProjectBuffers(projectId)) {
    manager.updateBufferContent(buf, {
      nextContent: `${buf.content}\n// dirty`,
      nowIso: '2026-12-14T10:02:00.000Z',
    });
    assert.equal(buf.dirty, true);
  }

  assert.throws(() => {
    manager.openOrGetBuffer({
      projectId,
      fileId: 'file_0000000000000100',
      ownerUid: 'uid-alice',
      virtualPath: 'f100.ts',
      fileName: 'f100.ts',
      languageId: 'typescript',
      content: 'export const blocked = true;',
      contentRevisionId: 'crev_100',
      contentHash: 'hash_100',
      vfsVersion: 1,
    });
  }, BufferCapacityError);

  // Saving buffer clears dirty state and clears error/conflict flags
  const target = manager.getBuffer(projectId, 'file_0000000000000099')!;
  manager.markSaveFailed(target, 'Transient failure', { conflictVfsVersion: 2 });
  assert.equal(toEditorDocumentSummary(target).conflictDetected, true);
  manager.markBufferSaved(target, {
    newContentRevisionId: 'crev_99_v2',
    newContentHash: target.contentHash,
    newVfsVersion: 3,
  });
  const summary = toEditorDocumentSummary(target);
  assert.equal(summary.dirty, false);
  assert.equal(summary.conflictDetected, false);
  assert.equal(summary.lastSaveError, null);
});
