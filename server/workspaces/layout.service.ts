import type {
  WorkspaceActor,
  WorkspaceLayout,
  WorkspacePermission,
  WorkspacesDataStore,
} from './types';
import {
  migrateAndMergeWorkspaceLayout,
  validateLayoutPayloadSafety,
  workspaceLayoutPatchSchema,
} from './validation';
import { authorizeWorkspaceAction } from './permissions.service';

export type LayoutServiceError = {
  ok: false;
  status: 400 | 403 | 404 | 409 | 413;
  code: string;
  error: string;
  currentLayoutVersion?: number;
};

export async function getWorkspaceLayout(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  workspaceId: string
): Promise<
  | { ok: true; workspaceId: string; layout: WorkspaceLayout; permission: WorkspacePermission }
  | LayoutServiceError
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
      error: authz.error ?? 'Forbidden: access denied to this workspace layout.',
    };
  }

  const layout = migrateAndMergeWorkspaceLayout(
    existing.layout,
    undefined,
    existing.layout.updatedAt || existing.updatedAt,
    false
  );

  return {
    ok: true,
    workspaceId: existing.workspaceId,
    layout,
    permission: authz.effectivePermission,
  };
}

export async function saveWorkspaceLayout(
  store: WorkspacesDataStore,
  actor: WorkspaceActor,
  workspaceId: string,
  rawPayload: unknown
): Promise<
  | {
      ok: true;
      workspaceId: string;
      layout: WorkspaceLayout;
      workspaceVersion: number;
      permission: WorkspacePermission;
    }
  | LayoutServiceError
> {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_LAYOUT_PAYLOAD',
      error: 'Layout update payload must be a JSON object.',
    };
  }

  const safety = validateLayoutPayloadSafety(rawPayload);
  if (!safety.ok) {
    return {
      ok: false,
      status: safety.code === 'LAYOUT_PAYLOAD_TOO_LARGE' ? 413 : 400,
      code: safety.code,
      error: safety.error,
    };
  }

  const parsed = workspaceLayoutPatchSchema.safeParse(rawPayload);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_LAYOUT_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid workspace layout payload.',
    };
  }

  const { expectedLayoutVersion, ...layoutPatch } = parsed.data;
  const hasAnyField =
    layoutPatch.activePreset !== undefined ||
    layoutPatch.panelVisibility !== undefined ||
    layoutPatch.panelSizes !== undefined ||
    layoutPatch.panelOrder !== undefined ||
    layoutPatch.editorLayout !== undefined ||
    layoutPatch.viewport !== undefined;

  if (!hasAnyField) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_LAYOUT_PATCH',
      error: 'Provide at least one updatable layout property.',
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

  const authz = authorizeWorkspaceAction(actor, existing, 'EDIT_LAYOUT');
  if (!authz.allowed || !authz.effectivePermission) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'INSUFFICIENT_WORKSPACE_PERMISSION',
      error: authz.error ?? 'Forbidden: insufficient permission to save workspace layout.',
    };
  }

  if (existing.workspaceStatus !== 'ACTIVE') {
    return {
      ok: false,
      status: 409,
      code: 'WORKSPACE_NOT_ACTIVE',
      error: `Conflict: layout cannot be modified while workspace is ${existing.workspaceStatus}.`,
    };
  }

  const txResult = await store.updateWorkspaceLayoutTransactional({
    workspaceId,
    layoutPatch,
    expectedLayoutVersion,
  });

  if (!txResult.ok) {
    if (txResult.code === 'LAYOUT_VERSION_CONFLICT') {
      return {
        ok: false,
        status: 409,
        code: 'LAYOUT_VERSION_CONFLICT',
        error: txResult.message,
        currentLayoutVersion: txResult.currentLayoutVersion,
      };
    }
    if (txResult.code === 'WORKSPACE_NOT_ACTIVE') {
      return {
        ok: false,
        status: 409,
        code: 'WORKSPACE_NOT_ACTIVE',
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
    workspaceId,
    layout: txResult.layout,
    workspaceVersion: txResult.workspaceVersion,
    permission: authz.effectivePermission,
  };
}
