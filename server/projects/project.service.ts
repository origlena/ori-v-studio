import { randomUUID } from 'node:crypto';
import { getTemplateById } from '@/config/templates';
import type { CircuitComponentNode, CircuitWire } from '@/types';
import type {
  ProjectAccessLevel,
  ProjectActivityEventType,
  ProjectActor,
  ProjectDocument as CanonicalProjectDocument,
  ProjectPaginatedResponse,
  ProjectSummary,
  ProjectUpdatePatch,
  ProjectsDataStore,
} from './types';
import {
  authorizeProjectAction,
  ensureActiveProjectActor,
  verifyWorkspaceAssociation,
} from './permissions.service';
import {
  containsUnsafeProjectContent,
  createProjectRequestSchema,
  findImmutableProjectFields,
  inferProjectMetadataDefaults,
  listProjectsQuerySchema,
  updateProjectRequestSchema,
} from './validation';

export function deriveProjectOwnerName(actor: ProjectActor): string {
  if (typeof actor.name === 'string' && actor.name.trim()) {
    return actor.name.trim().slice(0, 80);
  }
  if (typeof actor.email === 'string' && actor.email.includes('@')) {
    return actor.email.split('@')[0].slice(0, 80);
  }
  return 'ORI V Engineer';
}

export async function recordActivitySafe(
  store: ProjectsDataStore,
  input: {
    projectId: string;
    ownerUid: string;
    actor: ProjectActor;
    eventType: ProjectActivityEventType;
    metadata?: Record<string, string | number | boolean | null>;
  }
): Promise<void> {
  await store.recordProjectActivity({
    activityId: `pact_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
    projectId: input.projectId,
    ownerUid: input.ownerUid,
    actorUid: input.actor.uid,
    actorRole: input.actor.systemRole,
    eventType: input.eventType,
    metadata: input.metadata ?? {},
    createdAt: new Date().toISOString(),
  });
}

export type CreateProjectResult =
  | { ok: true; project: CanonicalProjectDocument; accessLevel: ProjectAccessLevel }
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string };

export async function createProject(
  store: ProjectsDataStore,
  actor: ProjectActor,
  rawBody: unknown
): Promise<CreateProjectResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return activeCheck;
  }

  const immutable = findImmutableProjectFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed or immutable fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = createProjectRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PROJECT_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid project creation payload.',
    };
  }

  if (
    containsUnsafeProjectContent({
      name: parsed.data.name,
      description: parsed.data.description,
      tags: parsed.data.tags,
    })
  ) {
    return {
      ok: false,
      status: 400,
      code: 'UNSAFE_PROJECT_METADATA',
      error: 'Project metadata contains disallowed executable or script-like content.',
    };
  }

  const workspaceId = parsed.data.workspaceId ?? null;
  if (workspaceId) {
    const wsCheck = await verifyWorkspaceAssociation(store, actor, workspaceId, 'ATTACH');
    if (!wsCheck.ok) {
      return wsCheck;
    }
  }

  const template = getTemplateById(parsed.data.templateId);
  const defaults = inferProjectMetadataDefaults(
    parsed.data.board,
    parsed.data.templateId,
    template.language
  );
  const nowIso = new Date().toISOString();
  const projectId = `proj_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  const doc: CanonicalProjectDocument = {
    id: projectId,
    projectId,
    ownerUid: actor.uid,
    ownerId: actor.uid,
    ownerName: deriveProjectOwnerName(actor),
    workspaceId,
    name: parsed.data.name,
    description: parsed.data.description,
    projectType: parsed.data.projectType ?? defaults.projectType,
    language: parsed.data.language ?? defaults.language,
    framework: parsed.data.framework ?? defaults.framework,
    board: parsed.data.board,
    templateId: parsed.data.templateId,
    status: 'ACTIVE',
    visibility: parsed.data.visibility,
    tags: parsed.data.tags ?? [...template.tags],
    files: [
      {
        id: 'file-main',
        name: template.defaultFileName,
        language: template.language,
        content: template.starterCode,
      },
    ],
    mainFile: template.defaultFileName,
    circuitNodes: template.defaultNodes.map((n) => ({ ...n })),
    wires: template.defaultWires.map((w) => ({ ...w })),
    provenance: null,
    operationKey: null,
    latestRevisionNumber: 0,
    revisionCount: 0,
    archivedAt: null,
    archivedBy: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    version: 1,
    isDemoData: false,
  };

  const created = await store.createProject(doc);
  await recordActivitySafe(store, {
    projectId: created.projectId,
    ownerUid: created.ownerUid,
    actor,
    eventType: 'PROJECT_CREATED',
    metadata: {
      workspaceId: created.workspaceId,
      projectType: created.projectType,
      language: created.language,
      framework: created.framework,
      version: created.version,
    },
  });

  return {
    ok: true,
    project: created,
    accessLevel: 'OWNER',
  };
}

export type GetProjectResult =
  | { ok: true; project: CanonicalProjectDocument; accessLevel: ProjectAccessLevel }
  | { ok: false; status: 403 | 404; code: string; error: string };

export async function getProject(
  store: ProjectsDataStore,
  actor: ProjectActor,
  projectId: string
): Promise<GetProjectResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return activeCheck;
  }

  const project = await store.getProjectById(projectId);
  if (!project || project.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Project not found.',
    };
  }

  const decision = authorizeProjectAction(actor, project, 'READ');
  if (!decision.allowed || !decision.accessLevel) {
    return {
      ok: false,
      status: 403,
      code: decision.code ?? 'PROJECT_ACCESS_DENIED',
      error: decision.error ?? 'Forbidden.',
    };
  }

  return {
    ok: true,
    project,
    accessLevel: decision.accessLevel,
  };
}

export type ListProjectsResult =
  | {
      ok: true;
      page: ProjectPaginatedResponse<ProjectSummary>;
      limit: number;
    }
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string };

export async function listProjectsForActor(
  store: ProjectsDataStore,
  actor: ProjectActor,
  rawQuery: Record<string, string | undefined>
): Promise<ListProjectsResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return activeCheck;
  }

  const parsed = listProjectsQuerySchema.safeParse(rawQuery);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_QUERY_PARAMS',
      error: parsed.error.issues[0]?.message ?? 'Invalid project list query parameters.',
    };
  }

  if (parsed.data.workspaceId) {
    const wsCheck = await verifyWorkspaceAssociation(
      store,
      actor,
      parsed.data.workspaceId,
      'LIST'
    );
    if (!wsCheck.ok) {
      return wsCheck;
    }
  }

  const page = await store.listProjectsByOwner({
    ownerUid: actor.uid,
    limit: parsed.data.limit,
    cursor: parsed.data.cursor,
    workspaceId: parsed.data.workspaceId,
    status: parsed.data.status,
    includeArchived: parsed.data.includeArchived,
    projectType: parsed.data.projectType,
    language: parsed.data.language,
    search: parsed.data.search,
  });

  return {
    ok: true,
    page,
    limit: parsed.data.limit,
  };
}

export type UpdateProjectResult =
  | {
      ok: true;
      project: CanonicalProjectDocument;
      changedFields: string[];
      accessLevel: ProjectAccessLevel;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      currentVersion?: number;
    };

export async function updateProject(
  store: ProjectsDataStore,
  actor: ProjectActor,
  projectId: string,
  rawBody: unknown
): Promise<UpdateProjectResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return activeCheck;
  }

  const immutable = findImmutableProjectFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot modify immutable or server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = updateProjectRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PROJECT_UPDATE',
      error: parsed.error.issues[0]?.message ?? 'Invalid project update payload.',
    };
  }

  const existing = await store.getProjectById(projectId);
  if (!existing || existing.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Project not found.',
    };
  }

  if (parsed.data.action === 'archive') {
    const authz = authorizeProjectAction(actor, existing, 'ARCHIVE');
    if (!authz.allowed || !authz.accessLevel) {
      return {
        ok: false,
        status: 403,
        code: authz.code ?? 'PROJECT_ACCESS_DENIED',
        error: authz.error ?? 'Forbidden.',
      };
    }

    if (
      typeof parsed.data.expectedVersion === 'number' &&
      existing.version !== parsed.data.expectedVersion
    ) {
      return {
        ok: false,
        status: 409,
        code: 'PROJECT_VERSION_CONFLICT',
        error: `Project version mismatch: expected ${parsed.data.expectedVersion}, current is ${existing.version}.`,
        currentVersion: existing.version,
      };
    }

    const archived = await store.archiveProjectTransactional({
      projectId,
      actorUid: actor.uid,
    });
    if (!archived.ok) {
      return {
        ok: false,
        status: archived.code === 'NOT_FOUND' ? 404 : 409,
        code: archived.code,
        error: archived.message,
      };
    }

    if (!archived.alreadyArchived) {
      await recordActivitySafe(store, {
        projectId,
        ownerUid: archived.project.ownerUid,
        actor,
        eventType: 'PROJECT_ARCHIVED',
        metadata: { version: archived.project.version },
      });
    }

    return {
      ok: true,
      project: archived.project,
      changedFields: archived.alreadyArchived ? [] : ['status'],
      accessLevel: authz.accessLevel,
    };
  }

  const authz = authorizeProjectAction(actor, existing, 'UPDATE');
  if (!authz.allowed || !authz.accessLevel) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden.',
    };
  }

  if (existing.status !== 'ACTIVE') {
    return {
      ok: false,
      status: 409,
      code: 'PROJECT_NOT_ACTIVE',
      error: `Project cannot be edited while status is ${existing.status}. Restore the project first.`,
    };
  }

  if (
    containsUnsafeProjectContent({
      name: parsed.data.name,
      description: parsed.data.description,
      tags: parsed.data.tags,
      mainFile: parsed.data.mainFile,
    })
  ) {
    return {
      ok: false,
      status: 400,
      code: 'UNSAFE_PROJECT_METADATA',
      error: 'Project metadata contains disallowed executable or script-like content.',
    };
  }

  if (
    parsed.data.workspaceId !== undefined &&
    parsed.data.workspaceId !== null &&
    parsed.data.workspaceId !== existing.workspaceId
  ) {
    const wsCheck = await verifyWorkspaceAssociation(
      store,
      actor,
      parsed.data.workspaceId,
      'ATTACH'
    );
    if (!wsCheck.ok) {
      return wsCheck;
    }
  }

  const patch: ProjectUpdatePatch = {};
  if (parsed.data.name !== undefined) patch.name = parsed.data.name;
  if (parsed.data.description !== undefined) patch.description = parsed.data.description;
  if (parsed.data.workspaceId !== undefined) patch.workspaceId = parsed.data.workspaceId;
  if (parsed.data.projectType !== undefined) patch.projectType = parsed.data.projectType;
  if (parsed.data.language !== undefined) patch.language = parsed.data.language;
  if (parsed.data.framework !== undefined) patch.framework = parsed.data.framework;
  if (parsed.data.board !== undefined) patch.board = parsed.data.board;
  if (parsed.data.visibility !== undefined) patch.visibility = parsed.data.visibility;
  if (parsed.data.tags !== undefined) patch.tags = parsed.data.tags;
  if (parsed.data.files !== undefined) patch.files = parsed.data.files;
  if (parsed.data.libraries !== undefined) patch.libraries = parsed.data.libraries;
  if (parsed.data.mainFile !== undefined) patch.mainFile = parsed.data.mainFile;
  if (parsed.data.circuitNodes !== undefined) {
    patch.circuitNodes = parsed.data.circuitNodes as unknown as CircuitComponentNode[];
  }
  if (parsed.data.wires !== undefined) {
    patch.wires = parsed.data.wires as unknown as CircuitWire[];
  }

  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_PROJECT_UPDATE',
      error: 'Provide at least one updatable project field or action.',
    };
  }

  const txResult = await store.updateProjectTransactional({
    projectId,
    patch,
    expectedVersion: parsed.data.expectedVersion,
  });

  if (!txResult.ok) {
    if (txResult.code === 'VERSION_CONFLICT') {
      return {
        ok: false,
        status: 409,
        code: 'PROJECT_VERSION_CONFLICT',
        error: txResult.message,
        currentVersion: txResult.currentVersion,
      };
    }
    return {
      ok: false,
      status: txResult.code === 'NOT_FOUND' ? 404 : 409,
      code: txResult.code,
      error: txResult.message,
    };
  }

  await recordActivitySafe(store, {
    projectId,
    ownerUid: txResult.project.ownerUid,
    actor,
    eventType: 'PROJECT_UPDATED',
    metadata: {
      changedFields: txResult.changedFields.join(','),
      version: txResult.project.version,
    },
  });

  return {
    ok: true,
    project: txResult.project,
    changedFields: txResult.changedFields,
    accessLevel: authz.accessLevel,
  };
}

export type RestoreProjectResult =
  | { ok: true; project: CanonicalProjectDocument; alreadyActive: boolean }
  | { ok: false; status: 403 | 404 | 409; code: string; error: string };

export async function restoreProject(
  store: ProjectsDataStore,
  actor: ProjectActor,
  projectId: string
): Promise<RestoreProjectResult> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) {
    return activeCheck;
  }

  const existing = await store.getProjectById(projectId);
  if (!existing || existing.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Project not found.',
    };
  }

  const authz = authorizeProjectAction(actor, existing, 'RESTORE');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden.',
    };
  }

  const restored = await store.restoreProjectTransactional({
    projectId,
    actorUid: actor.uid,
  });

  if (!restored.ok) {
    return {
      ok: false,
      status: restored.code === 'NOT_FOUND' ? 404 : 409,
      code: restored.code,
      error: restored.message,
    };
  }

  if (!restored.alreadyActive) {
    await recordActivitySafe(store, {
      projectId,
      ownerUid: restored.project.ownerUid,
      actor,
      eventType: 'PROJECT_RESTORED',
      metadata: { version: restored.project.version },
    });
  }

  return {
    ok: true,
    project: restored.project,
    alreadyActive: restored.alreadyActive,
  };
}
