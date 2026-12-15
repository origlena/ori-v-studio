import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import {
  createEditorCodeActionsRouteHandlers,
  createEditorCompletionsRouteHandlers,
  createEditorDefinitionRouteHandlers,
  createEditorDiagnosticsRouteHandlers,
  createEditorDocumentDetailRouteHandlers,
  createEditorDocumentSaveRouteHandlers,
  createEditorDocumentsRouteHandlers,
  createEditorEditsRouteHandlers,
  createEditorFormatRouteHandlers,
  createEditorHoverRouteHandlers,
  createEditorRedoRouteHandlers,
  createEditorReferencesRouteHandlers,
  createEditorSessionRouteHandlers,
  createEditorSymbolsRouteHandlers,
  createEditorUndoRouteHandlers,
} from '@/server/editor/route-handlers';
import { reconcileProjectBuffersAfterExternalChange } from '@/server/editor/documents/document.service';
import { createProjectSnapshot } from '@/server/persistence/snapshot.service';
import { restoreProjectFromSnapshot } from '@/server/persistence/restore.service';
import { POST as prodDocumentsPost } from '@/app/api/projects/[id]/editor/documents/route';
import { createSeededEditorEnvironment, makeNextReq } from './test-helpers';

test('Phase 07 End-to-End Integration: 15 HTTP Route Handlers, Security & CSRF, Phase 05 VFS & Phase 06 Snapshot/Restore Reconciliation, Fail-Closed 503, and Local Firebase Configs', async () => {
  const env = await createSeededEditorEnvironment();

  const docsRoute = createEditorDocumentsRouteHandlers(env.routeDeps);
  const docDetailRoute = createEditorDocumentDetailRouteHandlers(env.routeDeps);
  const editsRoute = createEditorEditsRouteHandlers(env.routeDeps);
  const undoRoute = createEditorUndoRouteHandlers(env.routeDeps);
  const redoRoute = createEditorRedoRouteHandlers(env.routeDeps);
  const saveRoute = createEditorDocumentSaveRouteHandlers(env.routeDeps);
  const compRoute = createEditorCompletionsRouteHandlers(env.routeDeps);
  const hoverRoute = createEditorHoverRouteHandlers(env.routeDeps);
  const defRoute = createEditorDefinitionRouteHandlers(env.routeDeps);
  const refsRoute = createEditorReferencesRouteHandlers(env.routeDeps);
  const symbolsRoute = createEditorSymbolsRouteHandlers(env.routeDeps);
  const diagRoute = createEditorDiagnosticsRouteHandlers(env.routeDeps);
  const formatRoute = createEditorFormatRouteHandlers(env.routeDeps);
  const actionsRoute = createEditorCodeActionsRouteHandlers(env.routeDeps);
  const sessionRoute = createEditorSessionRouteHandlers(env.routeDeps);

  const projectCtx = { params: Promise.resolve({ id: env.projectId }) };
  const fileCtx = { params: Promise.resolve({ id: env.projectId, fileId: env.files.indexTs.fileId }) };

  // 1. CSRF check blocks cross-origin mutation
  const csrfBlocked = await docsRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents`,
      method: 'POST',
      token: 'tok-alice',
      origin: 'https://evil.example',
      body: { fileId: env.files.indexTs.fileId },
    }),
    projectCtx
  );
  assert.equal(csrfBlocked.status, 403);

  // 2. Cross-user isolation blocks bob; admin read-only allowed for GET, blocked for WRITE
  const bobOpen = await docsRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents`,
      method: 'POST',
      token: 'tok-bob',
      body: { fileId: env.files.indexTs.fileId },
    }),
    projectCtx
  );
  assert.equal(bobOpen.status, 403);

  const adminList = await docsRoute.GET(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents`,
      method: 'GET',
      token: 'tok-admin',
    }),
    projectCtx
  );
  assert.equal(adminList.status, 200);

  // 3. Alice opens index.ts over HTTP, edits, undoes, redoes, queries language endpoints, and saves
  const openRes = await docsRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId },
    }),
    projectCtx
  );
  assert.equal(openRes.status, 201);
  const openPayload = (await openRes.json()) as {
    document: { bufferRevision: number; baseVfsVersion: number };
  };
  assert.equal(openPayload.document.bufferRevision, 1);

  const editRes = await editsRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/edits`,
      method: 'POST',
      token: 'tok-alice',
      body: {
        expectedBufferRevision: 1,
        edits: [
          {
            range: { start: { line: 9, column: 1 }, end: { line: 9, column: 1 } },
            text: 'export const editedByHttp = addValues(10, 20);\n',
          },
        ],
      },
    }),
    fileCtx
  );
  assert.equal(editRes.status, 200);

  const undoRes = await undoRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/undo`,
      method: 'POST',
      token: 'tok-alice',
      body: { steps: 1, expectedBufferRevision: 2 },
    }),
    fileCtx
  );
  assert.equal(undoRes.status, 200);

  const redoRes = await redoRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/redo`,
      method: 'POST',
      token: 'tok-alice',
      body: { steps: 1, expectedBufferRevision: 3 },
    }),
    fileCtx
  );
  assert.equal(redoRes.status, 200);

  // Language HTTP endpoints all respond cleanly
  const compRes = await compRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/completions`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId, position: { line: 9, column: 30 } },
    }),
    projectCtx
  );
  assert.equal(compRes.status, 200);

  const hoverRes = await hoverRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/hover`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId, position: { line: 4, column: 12 } },
    }),
    projectCtx
  );
  assert.equal(hoverRes.status, 200);

  const defRes = await defRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/definition`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId, position: { line: 4, column: 12 } },
    }),
    projectCtx
  );
  assert.equal(defRes.status, 200);

  const refsRes = await refsRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/references`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId, position: { line: 4, column: 12 } },
    }),
    projectCtx
  );
  assert.equal(refsRes.status, 200);

  const symRes = await symbolsRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/symbols`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId, scope: 'both' },
    }),
    projectCtx
  );
  assert.equal(symRes.status, 200);

  const diagRes = await diagRoute.GET(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/diagnostics?fileId=${env.files.indexTs.fileId}`,
      method: 'GET',
      token: 'tok-alice',
    }),
    projectCtx
  );
  assert.equal(diagRes.status, 200);

  const fmtRes = await formatRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/format`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId },
    }),
    projectCtx
  );
  assert.equal(fmtRes.status, 200);

  const actRes = await actionsRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/code-actions`,
      method: 'POST',
      token: 'tok-alice',
      body: {
        fileId: env.files.indexTs.fileId,
        range: { start: { line: 1, column: 1 }, end: { line: 2, column: 1 } },
      },
    }),
    projectCtx
  );
  assert.equal(actRes.status, 200);

  // Admin cannot execute write endpoints (save/session PUT)
  const adminSave = await saveRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/save`,
      method: 'POST',
      token: 'tok-admin',
      body: { expectedBufferRevision: 4 },
    }),
    fileCtx
  );
  assert.equal(adminSave.status, 403);

  // 4. Take Phase 06 baseline snapshot BEFORE saving new editor changes (tests snapshot protection + restore reconciliation)
  const snapRes = await createProjectSnapshot(
    env.persistenceStore,
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { label: 'Pre-Edit Snapshot', trigger: 'MANUAL' }
  );
  assert.equal(snapRes.ok, true);
  if (!snapRes.ok) return;

  // 5. Alice saves buffer -> updates VFS + Storage AND triggers Phase 06 persistence autosave
  const saveRes = await saveRoute.POST(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}/save`,
      method: 'POST',
      token: 'tok-alice',
      body: {
        expectedBufferRevision: 4,
        commitMessage: 'Save editedByHttp export',
        persistToProject: true,
      },
    }),
    fileCtx
  );
  assert.equal(saveRes.status, 200);
  const savePayload = (await saveRes.json()) as {
    ok: boolean;
    vfsVersion: number;
    persistedToProject: boolean;
    document: { dirty: boolean };
  };
  assert.equal(savePayload.ok, true);
  assert.equal(savePayload.vfsVersion, 2);
  assert.equal(savePayload.persistedToProject, true);
  assert.equal(savePayload.document.dirty, false);

  // Phase 04 project activity logged cleanly
  assert.ok(
    env.projectsStore.activities.some(
      (a) =>
        a.eventType === 'PROJECT_UPDATED' &&
        a.metadata?.action === 'EDITOR_FILE_SAVED' &&
        a.metadata?.fileId === env.files.indexTs.fileId
    )
  );

  // 6. Session PUT & GET over HTTP
  const sessPut = await sessionRoute.PUT(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/session`,
      method: 'PUT',
      token: 'tok-alice',
      body: { activeFileId: env.files.indexTs.fileId, expectedVersion: 0 },
    }),
    projectCtx
  );
  assert.equal(sessPut.status, 200);
  const sessGet = await sessionRoute.GET(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/session`,
      method: 'GET',
      token: 'tok-alice',
    }),
    projectCtx
  );
  assert.equal(sessGet.status, 200);

  // 7. Restore Phase 06 baseline snapshot and reconcile active clean buffer -> reloads automatically without conflict
  const latestProject = (await env.projectsStore.getProjectById(env.projectId))!;
  const restoreRes = await restoreProjectFromSnapshot(
    env.persistenceStore,
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    {
      snapshotId: snapRes.snapshot.snapshotId,
      expectedVersion: latestProject.version,
    }
  );
  assert.equal(restoreRes.ok, true);

  const reconciled = await reconcileProjectBuffersAfterExternalChange(
    env.projectsStore,
    env.vfsStore,
    env.storage,
    env.alice,
    env.projectId,
    { bufferManager: env.bufferManager }
  );
  assert.ok(reconciled.reloadedFileIds.includes(env.files.indexTs.fileId));
  assert.equal(reconciled.conflictedFileIds.length, 0);

  // Close & inspect GET 404
  const closeRes = await docDetailRoute.DELETE(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}`,
      method: 'DELETE',
      token: 'tok-alice',
    }),
    fileCtx
  );
  assert.equal(closeRes.status, 200);

  const getClosed = await docDetailRoute.GET(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents/${env.files.indexTs.fileId}`,
      method: 'GET',
      token: 'tok-alice',
    }),
    fileCtx
  );
  assert.equal(getClosed.status, 404);

  // 8. Production route fails closed with 503 ADMIN_SERVICE_ACCOUNT_REQUIRED when unconfigured
  const failClosedRes = await prodDocumentsPost(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents`,
      method: 'POST',
      token: 'tok-alice',
      body: { fileId: env.files.indexTs.fileId },
    }),
    projectCtx
  );
  assert.ok(failClosedRes.status === 401 || failClosedRes.status === 503);

  const unavailHandler = createEditorDocumentsRouteHandlers({
    ...env.routeDeps,
    getProjectsStore: () => null,
  });
  const res503 = await unavailHandler.GET(
    makeNextReq({
      url: `http://localhost:3000/api/projects/${env.projectId}/editor/documents`,
      method: 'GET',
      token: 'tok-alice',
    }),
    projectCtx
  );
  assert.equal(res503.status, 503);
  const body503 = (await res503.json()) as { code: string };
  assert.equal(body503.code, 'ADMIN_SERVICE_ACCOUNT_REQUIRED');

  // 9. Local Firebase configs (NOT deployed) properly register editorSessions
  assert.equal(FIRESTORE_COLLECTIONS.EDITOR_SESSIONS, 'editorSessions');
  const rootDir = process.cwd();
  const rulesText = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf8');
  assert.ok(rulesText.includes('match /editorSessions/{sessionId}'));

  const indexes = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'firestore.indexes.json'), 'utf8')
  ) as { indexes: Array<{ collectionGroup: string }> };
  assert.ok(indexes.indexes.some((idx) => idx.collectionGroup === 'editorSessions'));

  const blueprint = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'firebase-blueprint.json'), 'utf8')
  ) as { firestore: Record<string, unknown> };
  assert.ok('/editorSessions/{sessionId}' in blueprint.firestore);
});
