import { randomUUID } from 'node:crypto';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  createDefaultWorkspaceLayout,
  type WorkspaceActor,
  type WorkspaceDocument,
  type WorkspacePaginatedResponse,
  type WorkspacePermission,
  type WorkspaceStatus,
  type WorkspaceSummary,
  type WorkspacesDataStore,
} from './types';
import {
  IMMUTABLE_WORKSPACE_FIELDS,
  containsExecutableContent,
  createWorkspaceSchema,
  listWorkspacesQuerySchema,
  migrateAndMergeWorkspaceLayout,
  migrateAndMergeWorkspaceSettings,
  updateWorkspaceSchema,
  validateLayoutPayloadSafety,
} from './validation';
import { authorizeWorkspaceAction } from './permissions.service';

export type WorkspaceServiceError = {
  ok: false;
  status: 400 | 403 | 404 | 409;
  code: string;
  error: string;
  currentVersion?: number;
};

function findAttemptedImmutableFields(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw as Record<string, unknown>).filter((key) =>
    IMMUTABLE_WORKSPACE_FIELDS.has(key)
  );
}

export async function createWorkspace(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  rawPayload: unknown
): Promise<
  | { ok: true; workspace: WorkspaceDocument; permission: WorkspacePermission }
  | WorkspaceServiceError
> {
  if (actor.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      status: 403,
      code: 'ACCOUNT_INACTIVE',
      error: 'Forbidden: suspended or inactive accounts cannot create workspaces.',
    };
  }

  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WORKSPACE_PAYLOAD',
      error: 'Workspace creation payload must be a JSON object.',
    };
  }

  const forbidden = findAttemptedImmutableFields(rawPayload);
  if (forbidden.length > 0) {
    return {
      ok: false,
      status: 400,
      code: 'IMMUTABLE_FIELD_MODIFICATION',
      error: `Server-managed or forbidden fields cannot be supplied on creation: ${forbidden.join(', ')}.`,
    };
  }

  const rawObj = rawPayload as Record<string, unknown>;
  if (rawObj.layout !== undefined) {
    const layoutSafety = validateLayoutPayloadSafety(rawObj.layout);
    if (!layoutSafety.ok) {
      return {
        ok: false,
        status: 400,
        code: layoutSafety.code,
        error: layoutSafety.error,
      };
    }
  }

  if (containsExecutableContent(rawPayload)) {
    return {
      ok: false,
      status: 400,
      code: 'UNSAFE_WORKSPACE_CONTENT',
      error: 'Workspace payload contains disallowed executable or script-like content.',
    };
  }

  const parsed = createWorkspaceSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WORKSPACE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid workspace creation payload.',
    };
  }

  const nowIso = new Date().toISOString();
  const workspaceId = `ws_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const settings = migrateAndMergeWorkspaceSettings(
    DEFAULT_WORKSPACE_SETTINGS,
    parsed.data.settings
  );
  const layout = migrateAndMergeWorkspaceLayout(
    createDefaultWorkspaceLayout(nowIso),
    parsed.data.layout,
    nowIso,
    false
  );

  const created = await store.createWorkspace({
    workspaceId,
    ownerUid: actor.uid, // Always authoritative from verified Firebase token
    name: parsed.data.name,
    description: parsed.data.description,
    settings,
    layout,
  });

  return {
    ok: true,
    workspace: created,
    permission: 'OWNER',
  };
}

export async function getWorkspace(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  workspaceId: string
): Promise<
  | { ok: true; workspace: WorkspaceDocument; permission: WorkspacePermission }
  | WorkspaceServiceError
> {
  const existing = await store.getWorkspaceById(workspaceId);
  if (!existing || existing.workspaceStatus === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'WORKSPACE_NOT_FOUND',
      error: 'Workspace not found.',
    };
  }

  const authz = authorizeWorkspaceAction(actor, existing, 'READ');
  if (!authz.allowed || !authz.effectivePermission) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'WORKSPACE_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden: access denied to this workspace.',
    };
  }

  // Transparently migrate settings & layout to latest schema version on read
  const migratedWorkspace: WorkspaceDocument = {
    ...existing,
    settings: migrateAndMergeWorkspaceSettings(existing.settings),
    layout: migrateAndMergeWorkspaceLayout(existing.layout, undefined, existing.layout.updatedAt || existing.updatedAt, false),
  };

  return {
    ok: true,
    workspace: migratedWorkspace,
    permission: authz.effectivePermission,
  };
}

export async function listWorkspacesForActor(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  rawQuery: unknown
): Promise<
  | { ok: true; page: WorkspacePaginatedResponse<WorkspaceSummary>; limit: number }
  | WorkspaceServiceError
> {
  if (actor.accountStatus !== 'ACTIVE') {
    return {
      ok: false,
      status: 403,
      code: 'ACCOUNT_INACTIVE',
      error: 'Forbidden: suspended or inactive accounts cannot list workspaces.',
    };
  }

  const parsed = listWorkspacesQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_QUERY',
      error: parsed.error.issues[0]?.message ?? 'Invalid workspace list query parameters.',
    };
  }

  const page = await store.listWorkspacesByOwner({
    ownerUid: actor.uid,
    limit: parsed.data.limit,
    cursor: parsed.data.cursor,
    status: parsed.data.status as WorkspaceStatus | undefined,
    includeArchived: parsed.data.includeArchived,
    search: parsed.data.search,
  });

  return {
    ok: true,
    page,
    limit: parsed.data.limit,
  };
}

export async function updateWorkspace(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  workspaceId: string,
  rawPayload: unknown
): Promise<
  | {
      ok: true;
      workspace: WorkspaceDocument;
      changedFields: string[];
      permission: WorkspacePermission;
    }
  | WorkspaceServiceError
> {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WORKSPACE_PAYLOAD',
      error: 'Workspace update payload must be a JSON object.',
    };
  }

  const forbidden = findAttemptedImmutableFields(rawPayload);
  if (forbidden.length > 0) {
    return {
      ok: false,
      status: 400,
      code: 'IMMUTABLE_FIELD_MODIFICATION',
      error: `Immutable or server-managed workspace fields cannot be modified: ${forbidden.join(', ')}.`,
    };
  }

  if (containsExecutableContent(rawPayload)) {
    return {
      ok: false,
      status: 400,
      code: 'UNSAFE_WORKSPACE_CONTENT',
      error: 'Workspace update payload contains disallowed executable content.',
    };
  }

  const parsed = updateWorkspaceSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_WORKSPACE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid workspace update payload.',
    };
  }

  const existing = await store.getWorkspaceById(workspaceId);
  if (!existing || existing.workspaceStatus === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'WORKSPACE_NOT_FOUND',
      error: 'Workspace not found.',
    };
  }

  // Archiving or changing workspaceStatus is strictly OWNER-only; metadata/settings allow OWNER or EDIT
  const requiredAction =
    parsed.data.workspaceStatus === 'ARCHIVED'
      ? 'ARCHIVE'
      : parsed.data.workspaceStatus === 'ACTIVE'
        ? 'RESTORE'
        : parsed.data.settings !== undefined
          ? 'EDIT_SETTINGS'
          : 'EDIT_METADATA';

  const authz = authorizeWorkspaceAction(actor, existing, requiredAction);
  if (!authz.allowed || !authz.effectivePermission) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'WORKSPACE_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden: insufficient workspace permission.',
    };
  }

  if (existing.workspaceStatus === 'PENDING_DELETION') {
    return {
      ok: false,
      status: 409,
      code: 'WORKSPACE_PENDING_DELETION',
      error: 'Conflict: workspace is pending permanent deletion and cannot be modified.',
    };
  }

  if (existing.workspaceStatus === 'ARCHIVED' && parsed.data.workspaceStatus !== 'ACTIVE') {
    return {
      ok: false,
      status: 409,
      code: 'WORKSPACE_ARCHIVED',
      error: 'Conflict: restore an archived workspace before updating its metadata or settings.',
    };
  }

  const txResult = await store.updateWorkspaceTransactional({
    workspaceId,
    actorUid: actor.uid,
    expectedVersion: parsed.data.expectedVersion,
    patch: {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
      ...(parsed.data.workspaceStatus !== undefined
        ? { workspaceStatus: parsed.data.workspaceStatus }
        : {}),
      ...(parsed.data.settings !== undefined ? { settings: parsed.data.settings } : {}),
    },
  });

  if (!txResult.ok) {
    if (txResult.code === 'VERSION_CONFLICT') {
      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_VERSION_CONFLICT',
        error: txResult.message,
        currentVersion: txResult.currentVersion,
      };
    }
    if (txResult.code === 'INVALID_STATE') {
      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_INVALID_STATE',
        error: txResult.message,
      };
    }
    return {
      ok: false,
      status: 404,
      code: 'WORKSPACE_NOT_FOUND',
      error: txResult.message,
    };
  }

  return {
    ok: true,
    workspace: txResult.workspace,
    changedFields: txResult.changedFields,
    permission: authz.effectivePermission,
  };
}

export async function archiveWorkspace(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  workspaceId: string
): Promise<
  | { ok: true; workspace: WorkspaceDocument; alreadyArchived: boolean }
  | WorkspaceServiceError
> {
  const existing = await store.getWorkspaceById(workspaceId);
  if (!existing || existing.workspaceStatus === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'WORKSPACE_NOT_FOUND',
      error: 'Workspace not found.',
    };
  }

  const authz = authorizeWorkspaceAction(actor, existing, 'ARCHIVE');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'INSUFFICIENT_WORKSPACE_PERMISSION',
      error: authz.error ?? 'Forbidden: only the workspace owner can archive this workspace.',
    };
  }

  const res = await store.archiveWorkspaceTransactional({
    workspaceId,
    actorUid: actor.uid,
  });

  if (!res.ok) {
    return {
      ok: false,
      status: res.code === 'NOT_FOUND' ? 404 : 409,
      code: res.code === 'NOT_FOUND' ? 'WORKSPACE_NOT_FOUND' : 'WORKSPACE_INVALID_STATE',
      error: res.message,
    };
  }

  return {
    ok: true,
    workspace: res.workspace,
    alreadyArchived: res.alreadyArchived,
  };
}

export async function restoreWorkspace(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  workspaceId: string
): Promise<
  | { ok: true; workspace: WorkspaceDocument; alreadyActive: boolean }
  | WorkspaceServiceError
> {
  const existing = await store.getWorkspaceById(workspaceId);
  if (!existing || existing.workspaceStatus === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'WORKSPACE_NOT_FOUND',
      error: 'Workspace not found.',
    };
  }

  const authz = authorizeWorkspaceAction(actor, existing, 'RESTORE');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'INSUFFICIENT_WORKSPACE_PERMISSION',
      error: authz.error ?? 'Forbidden: only the workspace owner can restore this workspace.',
    };
  }

  const res = await store.restoreWorkspaceTransactional({
    workspaceId,
    actorUid: actor.uid,
  });

  if (!res.ok) {
    return {
      ok: false,
      status: res.code === 'NOT_FOUND' ? 404 : 409,
      code: res.code === 'NOT_FOUND' ? 'WORKSPACE_NOT_FOUND' : 'WORKSPACE_INVALID_STATE',
      error: res.message,
    };
  }

  return {
    ok: true,
    workspace: res.workspace,
    alreadyActive: res.alreadyActive,
  };
}
