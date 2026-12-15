import { NextRequest, NextResponse } from 'next/server';
import {
  type AuthGuardDependencies,
  type AuthenticatedUser,
  requireAuth,
} from '@/server/auth/auth-guard';
import { createProductionUsersAdapters } from '@/server/users/firestore-adapter';
import { resolveAuthoritativeSystemRole } from '@/server/users/role.service';
import type { ProjectsDataStore } from '@/server/projects/types';
import { createProductionProjectsStore } from '@/server/projects/firestore-adapter';
import type { VfsContext } from '@/server/filesystem/types';
import { createProductionVfsAdapters } from '@/server/filesystem/firestore-adapter';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import type { PersistenceDataStore } from '@/server/persistence/types';
import { createProductionPersistenceStore } from '@/server/persistence/firestore-adapter';
import type { EditorActor, EditorSessionDataStore } from './types';
import {
  type EditorBufferManager,
  defaultEditorBufferManager,
} from './buffer.service';
import { createProductionEditorSessionStore } from './firestore-adapter';
import {
  type LanguageProviderRegistry,
  defaultLanguageProviderRegistry,
} from './providers';
import { fileIdSchema, projectIdSchema } from './validation';
import {
  assertEditorSingleInstanceTopology,
  UnsupportedEditorTopologyError,
} from './deployment-guardrail.service';
import {
  checkpointEditorBuffer,
  clearBufferCheckpoint,
  getDirtyBufferCheckpoint,
  restoreDirtyBufferFromCheckpoint,
} from './checkpoint.service';
import {
  applyEditorDocumentEdits,
  closeEditorDocument,
  getEditorDocumentState,
  listActiveEditorDocuments,
  openEditorDocument,
  redoEditorDocument,
  saveEditorDocument,
  undoEditorDocument,
} from './documents/document.service';
import { getEditorCompletions, getEditorHover } from './completion.service';
import { analyzeEditorDiagnostics } from './diagnostics.service';
import {
  formatEditorDocument,
  getAndApplyCodeActions,
} from './formatting.service';
import {
  getEditorDefinition,
  getEditorReferences,
  getEditorSymbols,
} from './symbols.service';
import { getEditorSession, updateEditorSession } from './session.service';

export interface EditorRouteDependencies {
  getProjectsStore?: () => ProjectsDataStore | null;
  getVfsContext?: () => VfsContext | null;
  getPersistenceStore?: () => PersistenceDataStore | null;
  getSessionStore?: () => EditorSessionDataStore | null;
  getBufferManager?: () => EditorBufferManager;
  getProviderRegistry?: () => LanguageProviderRegistry;
  getDeploymentEnv?: () => Record<string, string | undefined>;
  resolveActor?: (authUser: AuthenticatedUser) => Promise<EditorActor>;
  guardDeps?: AuthGuardDependencies;
  nowMs?: () => number;
}

function noStoreHeaders(base: Record<string, string>): Record<string, string> {
  return {
    ...base,
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
  };
}

function adminUnavailableResponse(headers: Record<string, string>): NextResponse {
  return NextResponse.json(
    {
      error:
        'Firebase Admin service account credentials (FIREBASE_ADMIN_*) and Storage bucket are not configured on the server.',
      code: 'ADMIN_SERVICE_ACCOUNT_REQUIRED',
    },
    { status: 503, headers: noStoreHeaders(headers) }
  );
}

function topologyCheckResponse(
  deps: EditorRouteDependencies,
  headers: Record<string, string>
): NextResponse | null {
  try {
    const env = deps.getDeploymentEnv ? deps.getDeploymentEnv() : process.env;
    assertEditorSingleInstanceTopology(env);
    return null;
  } catch (err) {
    if (err instanceof UnsupportedEditorTopologyError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
          topology: err.report,
        },
        { status: 503, headers: noStoreHeaders(headers) }
      );
    }
    throw err;
  }
}

async function resolveDefaultActor(authUser: AuthenticatedUser): Promise<EditorActor> {
  const { store: usersStore } = createProductionUsersAdapters();
  if (!usersStore) {
    return {
      uid: authUser.uid,
      email: authUser.email,
      name: authUser.name ?? authUser.email ?? 'User',
      systemRole: 'USER',
      accountStatus: 'ACTIVE',
    };
  }
  const [role, profile] = await Promise.all([
    resolveAuthoritativeSystemRole(usersStore, authUser.uid),
    usersStore.getUserProfile(authUser.uid),
  ]);
  return {
    uid: authUser.uid,
    email: authUser.email,
    name: profile?.displayName ?? authUser.name ?? authUser.email ?? 'User',
    systemRole: role,
    accountStatus: profile?.accountStatus ?? 'ACTIVE',
  };
}

function validateProjectId(
  rawId: string,
  headers: Record<string, string>
): { ok: true; projectId: string } | { ok: false; response: NextResponse } {
  const parsed = projectIdSchema.safeParse(rawId);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: parsed.error.issues[0]?.message ?? 'Invalid project ID.',
          code: 'INVALID_PROJECT_ID',
        },
        { status: 400, headers: noStoreHeaders(headers) }
      ),
    };
  }
  return { ok: true, projectId: parsed.data };
}

function validateFileId(
  rawId: string,
  headers: Record<string, string>
): { ok: true; fileId: string } | { ok: false; response: NextResponse } {
  const parsed = fileIdSchema.safeParse(rawId);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: parsed.error.issues[0]?.message ?? 'Invalid fileId.',
          code: 'INVALID_FILE_ID',
        },
        { status: 400, headers: noStoreHeaders(headers) }
      ),
    };
  }
  return { ok: true, fileId: parsed.data };
}

async function parseJsonBody(
  req: NextRequest,
  headers: Record<string, string>,
  optional = false
): Promise<{ ok: true; body: unknown } | { ok: false; response: NextResponse }> {
  const contentType = req.headers.get('content-type') ?? '';
  const contentLength = req.headers.get('content-length');
  if (optional && (!contentType.includes('application/json') || contentLength === '0')) {
    return { ok: true, body: {} };
  }
  try {
    const text = await req.text();
    if (!text.trim()) {
      if (optional) return { ok: true, body: {} };
      return {
        ok: false,
        response: NextResponse.json(
          { error: 'Request body must be valid JSON.', code: 'INVALID_JSON' },
          { status: 400, headers: noStoreHeaders(headers) }
        ),
      };
    }
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
        { status: 400, headers: noStoreHeaders(headers) }
      ),
    };
  }
}

function resolveCommonDeps(deps: EditorRouteDependencies) {
  return {
    projectsStore: deps.getProjectsStore
      ? deps.getProjectsStore()
      : createProductionProjectsStore(),
    vfsContext: deps.getVfsContext
      ? deps.getVfsContext()
      : createProductionVfsAdapters(),
    persistenceStore: deps.getPersistenceStore
      ? deps.getPersistenceStore()
      : createProductionPersistenceStore(),
    sessionStore: deps.getSessionStore
      ? deps.getSessionStore()
      : createProductionEditorSessionStore(),
    bufferManager: deps.getBufferManager
      ? deps.getBufferManager()
      : defaultEditorBufferManager,
    registry: deps.getProviderRegistry
      ? deps.getProviderRegistry()
      : defaultLanguageProviderRegistry,
  };
}

// 1. GET, POST /api/projects/[id]/editor/documents
export function createEditorDocumentsRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { projectsStore, bufferManager } = resolveCommonDeps(deps);
    if (!projectsStore) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await listActiveEditorDocuments(projectsStore, actor, pid.projectId, {
      bufferManager,
    });
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(
      { documents: res.documents },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await openEditorDocument(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(
      {
        document: res.document,
        content: res.content,
        languageConfig: res.languageConfig,
        created: res.created,
        reloaded: res.reloaded,
        conflictDetected: res.conflictDetected,
        externalModificationDetected: res.externalModificationDetected,
      },
      { status: res.created ? 201 : 200, headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET, POST };
}

// 2. GET, DELETE /api/projects/[id]/editor/documents/[fileId]
export function createEditorDocumentDetailRouteHandlers(
  deps: EditorRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const { projectsStore, vfsContext, bufferManager } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const includeContent = req.nextUrl.searchParams.get('includeContent') !== 'false';
    const res = await getEditorDocumentState(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      fid.fileId,
      { bufferManager, includeContent }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(
      {
        document: res.document,
        ...(res.content !== undefined ? { content: res.content } : {}),
        languageConfig: res.languageConfig,
      },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  async function DELETE(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;
    const forceQuery = req.nextUrl.searchParams.get('force') === 'true';
    const bodyObj =
      bodyRes.body && typeof bodyRes.body === 'object' && !Array.isArray(bodyRes.body)
        ? { ...(bodyRes.body as Record<string, unknown>), ...(forceQuery ? { force: true } : {}) }
        : forceQuery
          ? { force: true }
          : {};

    const { projectsStore, sessionStore, bufferManager } = resolveCommonDeps(deps);
    if (!projectsStore) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await closeEditorDocument(
      projectsStore,
      actor,
      pid.projectId,
      fid.fileId,
      bodyObj,
      { bufferManager, sessionStore, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }

  return { GET, DELETE };
}

// 3. POST /api/projects/[id]/editor/documents/[fileId]/edits
export function createEditorEditsRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, bufferManager } = resolveCommonDeps(deps);
    if (!projectsStore) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await applyEditorDocumentEdits(
      projectsStore,
      actor,
      pid.projectId,
      fid.fileId,
      bodyRes.body,
      { bufferManager, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error: res.error,
          code: res.code,
          ...(typeof res.currentBufferRevision === 'number'
            ? { currentBufferRevision: res.currentBufferRevision }
            : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 4. POST /api/projects/[id]/editor/documents/[fileId]/undo
export function createEditorUndoRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, bufferManager } = resolveCommonDeps(deps);
    if (!projectsStore) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await undoEditorDocument(
      projectsStore,
      actor,
      pid.projectId,
      fid.fileId,
      bodyRes.body,
      { bufferManager, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error: res.error,
          code: res.code,
          ...(typeof res.currentBufferRevision === 'number'
            ? { currentBufferRevision: res.currentBufferRevision }
            : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 5. POST /api/projects/[id]/editor/documents/[fileId]/redo
export function createEditorRedoRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, bufferManager } = resolveCommonDeps(deps);
    if (!projectsStore) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await redoEditorDocument(
      projectsStore,
      actor,
      pid.projectId,
      fid.fileId,
      bodyRes.body,
      { bufferManager, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error: res.error,
          code: res.code,
          ...(typeof res.currentBufferRevision === 'number'
            ? { currentBufferRevision: res.currentBufferRevision }
            : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 6. POST /api/projects/[id]/editor/documents/[fileId]/save
export function createEditorDocumentSaveRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, persistenceStore, sessionStore, bufferManager } =
      resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await saveEditorDocument(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      fid.fileId,
      bodyRes.body,
      {
        bufferManager,
        persistenceStore,
        sessionStore,
        nowMs: deps.nowMs?.(),
      }
    );

    if (!res.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: res.error,
          code: res.code,
          savePhase: res.savePhase,
          vfsSaved: res.vfsSaved,
          persistedToProject: res.persistedToProject,
          recoveryRequired: res.recoveryRequired,
          ...(typeof res.recoveryJobId === 'string'
            ? { recoveryJobId: res.recoveryJobId }
            : {}),
          ...(res.vfsCommit ? { vfsCommit: res.vfsCommit } : {}),
          ...(typeof res.currentVersion === 'number'
            ? { currentVersion: res.currentVersion }
            : {}),
          ...(typeof res.currentBufferRevision === 'number'
            ? { currentBufferRevision: res.currentBufferRevision }
            : {}),
          ...(res.document ? { document: res.document } : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 7. POST /api/projects/[id]/editor/completions
export function createEditorCompletionsRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await getEditorCompletions(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, registry }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 8. POST /api/projects/[id]/editor/hover
export function createEditorHoverRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await getEditorHover(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, registry }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 9. POST /api/projects/[id]/editor/definition
export function createEditorDefinitionRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await getEditorDefinition(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, registry }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 10. POST /api/projects/[id]/editor/references
export function createEditorReferencesRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await getEditorReferences(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, registry }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 11. POST /api/projects/[id]/editor/symbols
export function createEditorSymbolsRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await getEditorSymbols(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, registry }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 12. GET, POST /api/projects/[id]/editor/diagnostics
export function createEditorDiagnosticsRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const sp = req.nextUrl.searchParams;
    const res = await analyzeEditorDiagnostics(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      {
        ...(sp.get('fileId') ? { fileId: sp.get('fileId')! } : {}),
        ...(sp.get('includeWorkspaceFiles') === 'true'
          ? { includeWorkspaceFiles: true }
          : {}),
      },
      { bufferManager, registry }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }

  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await analyzeEditorDiagnostics(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, registry }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }

  return { GET, POST };
}

// 13. POST /api/projects/[id]/editor/format
export function createEditorFormatRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await formatEditorDocument(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, registry, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error: res.error,
          code: res.code,
          ...(typeof res.currentBufferRevision === 'number'
            ? { currentBufferRevision: res.currentBufferRevision }
            : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 14. POST /api/projects/[id]/editor/code-actions
export function createEditorCodeActionsRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, bufferManager, registry } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await getAndApplyCodeActions(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      { bufferManager, registry, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error: res.error,
          code: res.code,
          ...(typeof res.currentBufferRevision === 'number'
            ? { currentBufferRevision: res.currentBufferRevision }
            : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }
  return { POST };
}

// 15. GET, PUT /api/projects/[id]/editor/session
export function createEditorSessionRouteHandlers(deps: EditorRouteDependencies = {}) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { projectsStore, vfsContext, sessionStore } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext || !sessionStore) {
      return adminUnavailableResponse(auth.headers);
    }
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await getEditorSession(
      projectsStore,
      vfsContext.vfsStore,
      sessionStore,
      actor,
      pid.projectId
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }

  async function PUT(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, sessionStore } = resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext || !sessionStore) {
      return adminUnavailableResponse(auth.headers);
    }
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await updateEditorSession(
      projectsStore,
      vfsContext.vfsStore,
      sessionStore,
      actor,
      pid.projectId,
      bodyRes.body,
      { nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error: res.error,
          code: res.code,
          ...(typeof res.currentVersion === 'number'
            ? { currentVersion: res.currentVersion }
            : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }

  return { GET, PUT };
}

// 16. GET, POST, DELETE /api/projects/[id]/editor/documents/[fileId]/checkpoint
export function createEditorDocumentCheckpointRouteHandlers(
  deps: EditorRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const { projectsStore, sessionStore } = resolveCommonDeps(deps);
    if (!projectsStore || !sessionStore) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await getDirtyBufferCheckpoint(
      projectsStore,
      sessionStore,
      actor,
      pid.projectId,
      fid.fileId,
      { nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, code: res.code },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }

  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, sessionStore, bufferManager } = resolveCommonDeps(deps);
    if (!projectsStore || !sessionStore) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await checkpointEditorBuffer(
      projectsStore,
      sessionStore,
      actor,
      pid.projectId,
      fid.fileId,
      bodyRes.body,
      { bufferManager, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error: res.error,
          code: res.code,
          ...(typeof res.currentBufferRevision === 'number'
            ? { currentBufferRevision: res.currentBufferRevision }
            : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }

  async function DELETE(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const { projectsStore, sessionStore } = resolveCommonDeps(deps);
    if (!projectsStore || !sessionStore) return adminUnavailableResponse(auth.headers);
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const access = await authorizeProjectVfsAccess(
      projectsStore,
      actor,
      pid.projectId,
      'WRITE'
    );
    if (!access.ok) {
      return NextResponse.json(
        { error: access.error, code: access.code },
        { status: access.status, headers: noStoreHeaders(auth.headers) }
      );
    }

    const cleared = await clearBufferCheckpoint(
      sessionStore,
      pid.projectId,
      access.project.ownerUid,
      fid.fileId,
      { nowMs: deps.nowMs?.() }
    );
    return NextResponse.json(
      { ok: true, cleared: cleared.cleared },
      { headers: noStoreHeaders(auth.headers) }
    );
  }

  return { GET, POST, DELETE };
}

// 17. POST /api/projects/[id]/editor/documents/[fileId]/recover
export function createEditorDocumentRecoverRouteHandlers(
  deps: EditorRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;
    const topoBlocked = topologyCheckResponse(deps, auth.headers);
    if (topoBlocked) return topoBlocked;
    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;
    const fid = validateFileId(rawFileId, auth.headers);
    if (!fid.ok) return fid.response;

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext, sessionStore, bufferManager } =
      resolveCommonDeps(deps);
    if (!projectsStore || !vfsContext || !sessionStore) {
      return adminUnavailableResponse(auth.headers);
    }
    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const res = await restoreDirtyBufferFromCheckpoint(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      sessionStore,
      actor,
      pid.projectId,
      fid.fileId,
      bodyRes.body,
      { bufferManager, nowMs: deps.nowMs?.() }
    );
    if (!res.ok) {
      return NextResponse.json(
        {
          error: res.error,
          code: res.code,
          ...(typeof res.baseVfsVersion === 'number'
            ? { baseVfsVersion: res.baseVfsVersion }
            : {}),
          ...(typeof res.newerVfsVersion === 'number'
            ? { newerVfsVersion: res.newerVfsVersion }
            : {}),
          ...(typeof res.newerContentRevisionId === 'string'
            ? { newerContentRevisionId: res.newerContentRevisionId }
            : {}),
        },
        { status: res.status, headers: noStoreHeaders(auth.headers) }
      );
    }
    return NextResponse.json(res, { headers: noStoreHeaders(auth.headers) });
  }

  return { POST };
}

