import test from 'node:test';
import assert from 'node:assert/strict';
import { orchestrateVfsDeletion } from '@/server/filesystem/deletion.service';
import { getEditorSession, updateEditorSession } from '@/server/editor/session.service';
import { createSeededEditorEnvironment } from './test-helpers';

test('Phase 07 Editor Session Engine: persistence, partial merge, optimistic concurrency, immutable guards, and VFS deletion pruning', async () => {
  const env = await createSeededEditorEnvironment();

  // 1. Initial GET creates default session shape at version 0
  const initial = await getEditorSession(
    env.projectsStore,
    env.vfsStore,
    env.sessionStore,
    env.alice,
    env.projectId
  );
  assert.equal(initial.ok, true);
  if (!initial.ok) return;
  assert.equal(initial.session.version, 0);
  assert.equal(initial.session.activeFileId, null);

  // 2. Immutable server-managed fields rejected with 403
  const immut = await updateEditorSession(
    env.projectsStore,
    env.vfsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    {
      ownerUid: 'uid-bob',
      activeFileId: env.files.indexTs.fileId,
    }
  );
  assert.equal(immut.ok, false);
  if (!immut.ok) {
    assert.equal(immut.status, 403);
    assert.equal(immut.code, 'IMMUTABLE_FIELD_FORBIDDEN');
  }

  // 3. References to non-existent VFS file fail with 404 FILE_NOT_FOUND
  const missingFile = await updateEditorSession(
    env.projectsStore,
    env.vfsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    {
      activeFileId: 'file_ffffffffffffffff',
    }
  );
  assert.equal(missingFile.ok, false);
  if (!missingFile.ok) {
    assert.equal(missingFile.status, 404);
    assert.equal(missingFile.code, 'FILE_NOT_FOUND');
  }

  // 4. First PUT saves session v1 with tabs, viewState, splitLayout, and preferences
  const saved1 = await updateEditorSession(
    env.projectsStore,
    env.vfsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    {
      activeFileId: env.files.indexTs.fileId,
      openTabs: [
        {
          fileId: env.files.indexTs.fileId,
          virtualPath: env.files.indexTs.path,
          pinned: true,
          order: 0,
        },
        {
          fileId: env.files.mathTs.fileId,
          virtualPath: env.files.mathTs.path,
          pinned: false,
          order: 1,
        },
      ],
      perFileViewStates: {
        [env.files.indexTs.fileId]: {
          cursor: { line: 4, column: 10 },
          selection: null,
          scrollTop: 120,
          scrollLeft: 0,
        },
      },
      splitLayout: {
        mode: 'vertical',
        secondaryFileId: env.files.mathTs.fileId,
        splitRatio: 0.6,
      },
      preferences: {
        tabSize: 4,
        formatOnSave: true,
      },
      expectedVersion: 0,
    },
    { nowMs: 1_700_000_000_000 }
  );
  assert.equal(saved1.ok, true);
  if (!saved1.ok) return;
  assert.equal(saved1.session.version, 1);
  assert.equal(saved1.session.preferences.tabSize, 4);
  assert.equal(saved1.session.preferences.formatOnSave, true);
  assert.equal(saved1.session.splitLayout.secondaryFileId, env.files.mathTs.fileId);

  // 5. Stale expectedVersion returns 409 SESSION_VERSION_CONFLICT
  const conflict = await updateEditorSession(
    env.projectsStore,
    env.vfsStore,
    env.sessionStore,
    env.alice,
    env.projectId,
    {
      activeFileId: env.files.mathTs.fileId,
      expectedVersion: 0,
    }
  );
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.equal(conflict.status, 409);
    assert.equal(conflict.code, 'SESSION_VERSION_CONFLICT');
    assert.equal(conflict.currentVersion, 1);
  }

  // 6. Deleting math.ts via VFS deletion automatically prunes stale tab & split secondaryFileId on read
  const delRes = await orchestrateVfsDeletion(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    {
      projectId: env.projectId,
      targetType: 'FILE',
      targetId: env.files.mathTs.fileId,
    }
  );
  assert.equal(delRes.ok, true);

  const afterVfsDelete = await getEditorSession(
    env.projectsStore,
    env.vfsStore,
    env.sessionStore,
    env.alice,
    env.projectId
  );
  assert.equal(afterVfsDelete.ok, true);
  if (afterVfsDelete.ok) {
    assert.ok(afterVfsDelete.prunedStaleFileIds.includes(env.files.mathTs.fileId));
    assert.equal(afterVfsDelete.session.openTabs.length, 1);
    assert.equal(afterVfsDelete.session.splitLayout.secondaryFileId, null);
  }
});
