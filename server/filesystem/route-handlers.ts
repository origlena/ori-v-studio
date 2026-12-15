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
import { projectIdSchema } from '@/server/projects/validation';
import type {
  VfsActor,
  VfsConfig,
  VfsContext,
} from './types';
import { createProductionVfsAdapters } from './firestore-adapter';
import {
  directoryIdParamSchema,
  fileIdParamSchema,
  operationIdParamSchema,
  vfsDeleteRequestSchema,
  vfsListQuerySchema,
  vfsTreeQuerySchema,
} from './validation';
import {
  createDirectory,
  getDirectory,
  listDirectories,
  updateDirectory,
} from './directory.service';
import {
  createFile,
  getFileMetadata,
  listFiles,
  updateFileMetadata,
} from './file.service';
import { readFileContent, updateFileContent } from './content.service';
import { generateProjectFileTree } from './tree.service';
import {
  copyEntry,
  getFilesystemOperation,
  moveEntry,
} from './move-copy.service';
import { diffProjectFiles } from './diff.service';
import { orchestrateVfsDeletion } from './deletion.service';
import { createProductionPersistenceStore } from '@/server/persistence/firestore-adapter';
import { isStorageKeyProtectedBySnapshots } from '@/server/persistence/retention.service';

export interface FilesystemRouteDependencies {
  getProjectsStore?: () => ProjectsDataStore | null;
  getVfsContext?: () => VfsContext | null;
  resolveActor?: (authUser: AuthenticatedUser) => Promise<VfsActor>;
  guardDeps?: AuthGuardDependencies;
  config?: Partial<VfsConfig>;
  isStorageKeyProtected?: (projectId: string, storageKey: string) => Promise<boolean>;
}

function resolveSnapshotStorageGuard(
  deps: FilesystemRouteDependencies
): ((projectId: string, storageKey: string) => Promise<boolean>) | undefined {
  if (deps.isStorageKeyProtected) {
    return deps.isStorageKeyProtected;
  }
  const persistenceStore = createProductionPersistenceStore();
  if (!persistenceStore) return undefined;
  return (projectId, storageKey) =>
    isStorageKeyProtectedBySnapshots(persistenceStore, projectId, storageKey);
}

function resolveAdapters(deps: FilesystemRouteDependencies): {
  projectsStore: ProjectsDataStore | null;
  vfsContext: VfsContext | null;
} {
  const projectsStore = deps.getProjectsStore
    ? deps.getProjectsStore()
    : createProductionProjectsStore();
  const vfsContext = deps.getVfsContext
    ? deps.getVfsContext()
    : createProductionVfsAdapters();
  return { projectsStore, vfsContext };
}

async function resolveDefaultActor(authUser: AuthenticatedUser): Promise<VfsActor> {
  const { store: usersStore } = createProductionUsersAdapters();
  if (!usersStore) {
    return {
      uid: authUser.uid,
      email: authUser.email,
      name: authUser.name,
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
    name: profile?.displayName ?? authUser.name,
    systemRole: role,
    accountStatus: profile?.accountStatus ?? 'ACTIVE',
  };
}

function adminUnavailableResponse(headers: Record<string, string>): NextResponse {
  return NextResponse.json(
    {
      error:
        'Firebase Admin service account credentials (FIREBASE_ADMIN_*) and Storage bucket are not configured on the server.',
      code: 'ADMIN_SERVICE_ACCOUNT_REQUIRED',
    },
    { status: 503, headers }
  );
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
        { status: 400, headers }
      ),
    };
  }
  return { ok: true, projectId: parsed.data };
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
          { status: 400, headers }
        ),
      };
    }
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
        { status: 400, headers }
      ),
    };
  }
}

export function createProjectDirectoriesRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const sp = req.nextUrl.searchParams;
    const rawParent = sp.get('parentDirectoryId');
    let parentDirectoryId: string | null | 'all' = 'all';
    if (rawParent === 'root') {
      parentDirectoryId = null;
    } else if (rawParent) {
      const check = directoryIdParamSchema.safeParse(rawParent);
      if (!check.success) {
        return NextResponse.json(
          { error: 'Invalid parentDirectoryId parameter.', code: 'INVALID_DIRECTORY_ID' },
          { status: 400, headers: auth.headers }
        );
      }
      parentDirectoryId = check.data;
    }

    const limitParam = sp.get('limit');
    const parsedLimit = limitParam ? Number(limitParam) : undefined;
    if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200)) {
      return NextResponse.json(
        { error: 'limit must be an integer between 1 and 200.', code: 'INVALID_QUERY' },
        { status: 400, headers: auth.headers }
      );
    }

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await listDirectories(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      {
        parentDirectoryId,
        limit: parsedLimit,
        cursor: sp.get('cursor') ?? undefined,
        config: deps.config ?? vfsContext.config,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        directories: result.page.items,
        pagination: {
          nextCursor: result.page.nextCursor,
          hasMore: result.page.hasMore,
          count: result.page.count,
          limit: result.limit,
        },
      },
      { headers: auth.headers }
    );
  }

  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await createDirectory(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      bodyRes.body,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      { directory: result.directory },
      { status: 201, headers: auth.headers }
    );
  }

  return { GET, POST };
}

export function createProjectDirectoryDetailRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string; directoryId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, directoryId: rawDirId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const dirIdCheck = directoryIdParamSchema.safeParse(rawDirId);
    if (!dirIdCheck.success) {
      return NextResponse.json(
        { error: 'Invalid directoryId.', code: 'INVALID_DIRECTORY_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getDirectory(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      dirIdCheck.data,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json({ directory: result.directory }, { headers: auth.headers });
  }

  async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ id: string; directoryId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, directoryId: rawDirId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const dirIdCheck = directoryIdParamSchema.safeParse(rawDirId);
    if (!dirIdCheck.success) {
      return NextResponse.json(
        { error: 'Invalid directoryId.', code: 'INVALID_DIRECTORY_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await updateDirectory(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      dirIdCheck.data,
      bodyRes.body,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      { updated: true, directory: result.directory },
      { headers: auth.headers }
    );
  }

  async function DELETE(
    req: NextRequest,
    context: { params: Promise<{ id: string; directoryId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, directoryId: rawDirId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const dirIdCheck = directoryIdParamSchema.safeParse(rawDirId);
    if (!dirIdCheck.success) {
      return NextResponse.json(
        { error: 'Invalid directoryId.', code: 'INVALID_DIRECTORY_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const parsedBody = vfsDeleteRequestSchema.safeParse(bodyRes.body);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          error: parsedBody.error.issues[0]?.message ?? 'Invalid deletion payload.',
          code: 'INVALID_DELETION_PAYLOAD',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const spRecursive = req.nextUrl.searchParams.get('recursive');
    const recursive =
      parsedBody.data.recursive ?? (spRecursive === 'true' ? true : false);

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await orchestrateVfsDeletion(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      {
        projectId: pid.projectId,
        targetType: 'DIRECTORY',
        targetId: dirIdCheck.data,
        recursive,
        retryJobId: parsedBody.data.retryJobId,
        isStorageKeyProtected: resolveSnapshotStorageGuard(deps),
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.job ? { job: result.job } : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    const status = result.job.status === 'COMPLETED' ? 200 : 202;
    return NextResponse.json(
      {
        deleted: result.job.status === 'COMPLETED',
        directoryId: dirIdCheck.data,
        job: result.job,
        idempotentReplay: result.idempotentReplay,
      },
      { status, headers: auth.headers }
    );
  }

  return { GET, PATCH, DELETE };
}

export function createProjectFilesRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const sp = req.nextUrl.searchParams;
    const parsedQuery = vfsListQuerySchema.safeParse({
      directoryId: sp.get('directoryId') ?? undefined,
      search: sp.get('search') ?? undefined,
      extension: sp.get('extension') ?? undefined,
      limit: sp.get('limit') ?? undefined,
      cursor: sp.get('cursor') ?? undefined,
    });
    if (!parsedQuery.success) {
      return NextResponse.json(
        {
          error: parsedQuery.error.issues[0]?.message ?? 'Invalid query parameters.',
          code: 'INVALID_QUERY',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await listFiles(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      {
        ...parsedQuery.data,
        config: deps.config ?? vfsContext.config,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        files: result.page.items,
        pagination: {
          nextCursor: result.page.nextCursor,
          hasMore: result.page.hasMore,
          count: result.page.count,
          limit: result.limit,
        },
      },
      { headers: auth.headers }
    );
  }

  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await createFile(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json({ file: result.file }, { status: 201, headers: auth.headers });
  }

  return { GET, POST };
}

export function createProjectFileDetailRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const fid = fileIdParamSchema.safeParse(rawFileId);
    if (!fid.success) {
      return NextResponse.json(
        { error: 'Invalid fileId.', code: 'INVALID_FILE_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getFileMetadata(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      fid.data,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json({ file: result.file }, { headers: auth.headers });
  }

  async function PATCH(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const fid = fileIdParamSchema.safeParse(rawFileId);
    if (!fid.success) {
      return NextResponse.json(
        { error: 'Invalid fileId.', code: 'INVALID_FILE_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await updateFileMetadata(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      fid.data,
      bodyRes.body,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      { updated: true, file: result.file },
      { headers: auth.headers }
    );
  }

  async function DELETE(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const fid = fileIdParamSchema.safeParse(rawFileId);
    if (!fid.success) {
      return NextResponse.json(
        { error: 'Invalid fileId.', code: 'INVALID_FILE_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const bodyRes = await parseJsonBody(req, auth.headers, true);
    if (!bodyRes.ok) return bodyRes.response;

    const parsedBody = vfsDeleteRequestSchema.safeParse(bodyRes.body);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          error: parsedBody.error.issues[0]?.message ?? 'Invalid deletion payload.',
          code: 'INVALID_DELETION_PAYLOAD',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await orchestrateVfsDeletion(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      {
        projectId: pid.projectId,
        targetType: 'FILE',
        targetId: fid.data,
        retryJobId: parsedBody.data.retryJobId,
        isStorageKeyProtected: resolveSnapshotStorageGuard(deps),
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.job ? { job: result.job } : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    const status = result.job.status === 'COMPLETED' ? 200 : 202;
    return NextResponse.json(
      {
        deleted: result.job.status === 'COMPLETED',
        fileId: fid.data,
        job: result.job,
        idempotentReplay: result.idempotentReplay,
      },
      { status, headers: auth.headers }
    );
  }

  return { GET, PATCH, DELETE };
}

export function createProjectFileContentRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const fid = fileIdParamSchema.safeParse(rawFileId);
    if (!fid.success) {
      return NextResponse.json(
        { error: 'Invalid fileId.', code: 'INVALID_FILE_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const includeSignedUrl = req.nextUrl.searchParams.get('signedUrl') === 'true';
    const result = await readFileContent(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      fid.data,
      {
        includeSignedUrl,
        config: deps.config ?? vfsContext.config,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        file: result.file,
        content: result.content,
        contentEncoding: result.contentEncoding,
        contentHash: result.contentHash,
        integrityVerified: result.integrityVerified,
        ...(result.signedDownloadUrl
          ? { signedDownloadUrl: result.signedDownloadUrl }
          : {}),
      },
      { headers: auth.headers }
    );
  }

  async function PUT(
    req: NextRequest,
    context: { params: Promise<{ id: string; fileId: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, fileId: rawFileId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const fid = fileIdParamSchema.safeParse(rawFileId);
    if (!fid.success) {
      return NextResponse.json(
        { error: 'Invalid fileId.', code: 'INVALID_FILE_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await updateFileContent(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      fid.data,
      bodyRes.body,
      deps.config ?? vfsContext.config,
      resolveSnapshotStorageGuard(deps)
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        updated: true,
        file: result.file,
        previousVersion: result.previousVersion,
        contentHash: result.contentHash,
        size: result.size,
        cleanedUpSupersededKey: result.cleanedUpSupersededKey,
      },
      { headers: auth.headers }
    );
  }

  return { GET, PUT };
}

export function createProjectTreeRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const sp = req.nextUrl.searchParams;
    const parsedQuery = vfsTreeQuerySchema.safeParse({
      directoryId: sp.get('directoryId') ?? undefined,
      maxDepth: sp.get('maxDepth') ?? undefined,
      includeHidden: sp.get('includeHidden') ?? undefined,
      limit: sp.get('limit') ?? undefined,
      cursor: sp.get('cursor') ?? undefined,
    });
    if (!parsedQuery.success) {
      return NextResponse.json(
        {
          error: parsedQuery.error.issues[0]?.message ?? 'Invalid tree query parameters.',
          code: 'INVALID_QUERY',
        },
        { status: 400, headers: auth.headers }
      );
    }

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await generateProjectFileTree(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      {
        ...parsedQuery.data,
        config: deps.config ?? vfsContext.config,
      }
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        projectId: result.projectId,
        rootDirectoryId: result.rootDirectoryId,
        nodes: result.nodes,
        pagination: result.pagination,
        stats: result.stats,
      },
      { headers: auth.headers }
    );
  }

  return { GET };
}

export function createProjectFilesystemCopyRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await copyEntry(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.operation ? { operation: result.operation } : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    const status =
      result.operation.status === 'COMPLETED'
        ? result.idempotentReplay
          ? 200
          : 201
        : 202;

    return NextResponse.json(
      {
        operation: result.operation,
        copiedRootId: result.copiedRootId,
        idempotentReplay: result.idempotentReplay,
      },
      { status, headers: auth.headers }
    );
  }

  return { POST };
}

export function createProjectFilesystemMoveRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await moveEntry(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      bodyRes.body,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(typeof result.currentVersion === 'number'
            ? { currentVersion: result.currentVersion }
            : {}),
        },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json(
      {
        moved: true,
        kind: result.kind,
        movedId: result.movedId,
        path: result.path,
        version: result.version,
      },
      { headers: auth.headers }
    );
  }

  return { POST };
}

export function createProjectFilesystemOperationRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function GET(
    req: NextRequest,
    context: { params: Promise<{ id: string; operationId: string }> }
  ) {
    const auth = await requireAuth(req, { deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId, operationId: rawOpId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const opIdCheck = operationIdParamSchema.safeParse(rawOpId);
    if (!opIdCheck.success) {
      return NextResponse.json(
        { error: 'Invalid operationId.', code: 'INVALID_OPERATION_ID' },
        { status: 400, headers: auth.headers }
      );
    }

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await getFilesystemOperation(
      projectsStore,
      vfsContext.vfsStore,
      actor,
      pid.projectId,
      opIdCheck.data
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json({ operation: result.operation }, { headers: auth.headers });
  }

  return { GET };
}

export function createProjectFilesystemDiffRouteHandlers(
  deps: FilesystemRouteDependencies = {}
) {
  async function POST(
    req: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) {
    const auth = await requireAuth(req, { requireCsrf: true, deps: deps.guardDeps });
    if (!auth.ok) return auth.response;

    const { id: rawId } = await context.params;
    const pid = validateProjectId(rawId, auth.headers);
    if (!pid.ok) return pid.response;

    const bodyRes = await parseJsonBody(req, auth.headers);
    if (!bodyRes.ok) return bodyRes.response;

    const { projectsStore, vfsContext } = resolveAdapters(deps);
    if (!projectsStore || !vfsContext) return adminUnavailableResponse(auth.headers);

    const actor = deps.resolveActor
      ? await deps.resolveActor(auth.user)
      : await resolveDefaultActor(auth.user);

    const result = await diffProjectFiles(
      projectsStore,
      vfsContext.vfsStore,
      vfsContext.storage,
      actor,
      pid.projectId,
      bodyRes.body,
      deps.config ?? vfsContext.config
    );

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status, headers: auth.headers }
      );
    }

    return NextResponse.json({ diff: result.diff }, { headers: auth.headers });
  }

  return { POST };
}
