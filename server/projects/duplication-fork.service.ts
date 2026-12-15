import { randomUUID } from 'node:crypto';
import { getTemplateById } from '@/config/templates';
import type { VfsContext } from '@/server/filesystem/types';
import { copyProjectFilesystem } from '@/server/filesystem/move-copy.service';
import {
  MAX_FORK_ANCESTRY_DEPTH,
  type ProjectActor,
  type ProjectDocument,
  type ProjectProvenance,
  type ProjectsDataStore,
} from './types';
import {
  authorizeProjectAction,
  ensureActiveProjectActor,
  verifyWorkspaceAssociation,
} from './permissions.service';
import {
  containsUnsafeProjectContent,
  duplicateProjectRequestSchema,
  findImmutableProjectFields,
  forkProjectRequestSchema,
} from './validation';
import { deriveProjectOwnerName, recordActivitySafe } from './project.service';

export interface ProjectCloneFileCopyBoundary {
  copiedMetadataOnly: boolean;
  fileCopyBoundary: 'METADATA_ONLY_PHASE_04' | 'VFS_DEEP_COPY_PHASE_05';
  copiedDirectoriesCount?: number;
  copiedFilesCount?: number;
  copiedBytes?: number;
  verifiedFileHashes?: boolean;
  vfsOperationId?: string | null;
  note: string;
}

export type ProjectCloneOutcome =
  | {
      ok: true;
      project: ProjectDocument;
      idempotentReplay: boolean;
      metadataOnlyBoundary: ProjectCloneFileCopyBoundary;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 500;
      code: string;
      error: string;
      vfsOperationId?: string;
    };

export interface ProjectCloneOptions {
  vfsContext?: VfsContext | null;
}

const METADATA_ONLY_NOTE =
  'Project metadata and supported configuration copied cleanly. No VFS files existed on the source project or VFS adapter was not attached.';

const VFS_DEEP_COPY_NOTE =
  'Phase 05 deep-copied the complete Virtual File System directory hierarchy and file contents with independent IDs, independent storage keys, and SHA-256 verification.';

function buildBoundaryFromProvenance(
  provenance: ProjectProvenance | null
): ProjectCloneFileCopyBoundary {
  if (provenance && provenance.fileCopyBoundary === 'VFS_DEEP_COPY_PHASE_05') {
    return {
      copiedMetadataOnly: false,
      fileCopyBoundary: 'VFS_DEEP_COPY_PHASE_05',
      copiedDirectoriesCount: provenance.copiedDirectoriesCount ?? 0,
      copiedFilesCount: provenance.copiedFilesCount ?? 0,
      copiedBytes: provenance.copiedBytes ?? 0,
      verifiedFileHashes: provenance.verifiedFileHashes ?? true,
      vfsOperationId: provenance.vfsOperationId ?? null,
      note: VFS_DEEP_COPY_NOTE,
    };
  }
  return {
    copiedMetadataOnly: true,
    fileCopyBoundary: 'METADATA_ONLY_PHASE_04',
    note: METADATA_ONLY_NOTE,
  };
}

function validateAncestryGraph(
  source: ProjectDocument
): { ok: true; rootProjectId: string; ancestryIds: string[] } | { ok: false; code: string; error: string } {
  const existingProvenance = source.provenance;
  const priorAncestry = existingProvenance?.ancestryIds ?? [];

  if (existingProvenance?.sourceProjectId === source.projectId) {
    return {
      ok: false,
      code: 'CIRCULAR_FORK_REFERENCE',
      error: 'Circular fork reference detected: source project references itself.',
    };
  }

  if (priorAncestry.includes(source.projectId)) {
    return {
      ok: false,
      code: 'CIRCULAR_FORK_REFERENCE',
      error: 'Circular fork reference detected in project ancestry chain.',
    };
  }

  if (new Set(priorAncestry).size !== priorAncestry.length) {
    return {
      ok: false,
      code: 'CIRCULAR_FORK_REFERENCE',
      error: 'Invalid project ancestry chain contains duplicate circular references.',
    };
  }

  if (priorAncestry.length >= MAX_FORK_ANCESTRY_DEPTH) {
    return {
      ok: false,
      code: 'FORK_DEPTH_EXCEEDED',
      error: `Project fork ancestry depth limit (${MAX_FORK_ANCESTRY_DEPTH}) exceeded.`,
    };
  }

  const rootProjectId = existingProvenance?.rootProjectId || source.projectId;
  const ancestryIds = [...priorAncestry, source.projectId];
  return { ok: true, rootProjectId, ancestryIds };
}

async function resolveTargetWorkspaceForClone(
  store: ProjectsDataStore,
  actor: ProjectActor,
  sourceWorkspaceId: string | null,
  explicitTargetWorkspaceId: string | null | undefined
): Promise<{ ok: true; workspaceId: string | null } | { ok: false; status: 403 | 404 | 409; code: string; error: string }> {
  const targetWorkspaceId =
    explicitTargetWorkspaceId !== undefined ? explicitTargetWorkspaceId : sourceWorkspaceId;

  if (targetWorkspaceId === null) {
    return { ok: true, workspaceId: null };
  }

  const wsCheck = await verifyWorkspaceAssociation(store, actor, targetWorkspaceId, 'ATTACH');
  if (!wsCheck.ok) {
    return wsCheck;
  }

  return { ok: true, workspaceId: wsCheck.workspace.workspaceId };
}

async function executeOptionalVfsDeepCopy(input: {
  vfsContext: VfsContext | null | undefined;
  sourceProjectId: string;
  targetOwnerUid: string;
  operationKey: string | null;
  defaultTargetProjectId: string;
}): Promise<
  | {
      ok: true;
      targetProjectId: string;
      deepCopied: boolean;
      copiedDirectoriesCount: number;
      copiedFilesCount: number;
      copiedBytes: number;
      verifiedFileHashes: boolean;
      vfsOperationId: string | null;
    }
  | {
      ok: false;
      status: 500;
      code: string;
      error: string;
      vfsOperationId: string;
    }
> {
  const {
    vfsContext,
    sourceProjectId,
    targetOwnerUid,
    operationKey,
    defaultTargetProjectId,
  } = input;

  if (!vfsContext) {
    return {
      ok: true,
      targetProjectId: defaultTargetProjectId,
      deepCopied: false,
      copiedDirectoriesCount: 0,
      copiedFilesCount: 0,
      copiedBytes: 0,
      verifiedFileHashes: false,
      vfsOperationId: null,
    };
  }

  // If retrying an earlier idempotent clone that hit VFS partial failure,
  // reuse the checkpointed targetProjectId and operationId so already-copied
  // directories and files are preserved without duplication.
  let targetProjectId = defaultTargetProjectId;
  let retryOperationId: string | undefined;
  if (operationKey) {
    const existingOp = await vfsContext.vfsStore.findOperationByIdempotencyKey(
      sourceProjectId,
      targetOwnerUid,
      operationKey
    );
    if (existingOp) {
      targetProjectId = existingOp.targetProjectId;
      retryOperationId = existingOp.operationId;
    }
  }

  const copyRes = await copyProjectFilesystem(
    vfsContext.vfsStore,
    vfsContext.storage,
    {
      sourceProjectId,
      targetProjectId,
      targetOwnerUid,
      idempotencyKey: operationKey,
      retryOperationId,
      config: vfsContext.config,
    }
  );

  if (!copyRes.ok) {
    return {
      ok: false,
      status: 500,
      code: copyRes.code,
      error: copyRes.error,
      vfsOperationId: copyRes.operation.operationId,
    };
  }

  if (!copyRes.hasVfsData) {
    return {
      ok: true,
      targetProjectId,
      deepCopied: false,
      copiedDirectoriesCount: 0,
      copiedFilesCount: 0,
      copiedBytes: 0,
      verifiedFileHashes: false,
      vfsOperationId: null,
    };
  }

  return {
    ok: true,
    targetProjectId,
    deepCopied: true,
    copiedDirectoriesCount: copyRes.copiedDirectoriesCount,
    copiedFilesCount: copyRes.copiedFilesCount,
    copiedBytes: copyRes.copiedBytes,
    verifiedFileHashes: copyRes.verifiedFileHashes,
    vfsOperationId: copyRes.operation?.operationId ?? null,
  };
}

/**
 * Module C / Phase 05 Module H — Project Duplication with Full VFS Deep Copy.
 * - Owner-only: prevents copying foreign-owned or restricted data.
 * - Validates target workspace ownership & ACTIVE state.
 * - When a VFS context is attached and the source project contains VFS files/directories,
 *   recursively copies the entire directory tree and file contents to independent IDs
 *   and storage keys with SHA-256 hash verification and idempotent partial-failure retry.
 * - Remains 100% backward compatible for legacy metadata-only projects.
 */
export async function duplicateProject(
  store: ProjectsDataStore,
  actor: ProjectActor,
  sourceProjectId: string,
  rawBody: unknown,
  options?: ProjectCloneOptions
): Promise<ProjectCloneOutcome> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) return activeCheck;

  const immutable = findImmutableProjectFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply immutable or server-managed fields during duplication: ${immutable.join(', ')}.`,
    };
  }

  const parsed = duplicateProjectRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DUPLICATE_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid project duplication payload.',
    };
  }

  if (
    containsUnsafeProjectContent({
      name: parsed.data.name,
      description: parsed.data.description,
    })
  ) {
    return {
      ok: false,
      status: 400,
      code: 'UNSAFE_PROJECT_METADATA',
      error: 'Duplication metadata contains disallowed executable or script-like content.',
    };
  }

  const source = await store.getProjectById(sourceProjectId);
  if (!source || source.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Source project not found.',
    };
  }

  const authz = authorizeProjectAction(actor, source, 'DUPLICATE');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden: cannot duplicate a project you do not own.',
    };
  }

  if (source.status === 'PENDING_DELETION') {
    return {
      ok: false,
      status: 409,
      code: 'PROJECT_NOT_DUPLICABLE',
      error: 'Cannot duplicate a project that is pending deletion.',
    };
  }

  const operationKey = parsed.data.idempotencyKey
    ? `dup:${source.projectId}:${parsed.data.idempotencyKey}`
    : null;

  if (operationKey) {
    const existingReplay = await store.findProjectByOperationKey(actor.uid, operationKey);
    if (existingReplay) {
      return {
        ok: true,
        project: existingReplay,
        idempotentReplay: true,
        metadataOnlyBoundary: buildBoundaryFromProvenance(existingReplay.provenance),
      };
    }
  }

  const wsRes = await resolveTargetWorkspaceForClone(
    store,
    actor,
    source.workspaceId,
    parsed.data.targetWorkspaceId
  );
  if (!wsRes.ok) {
    return wsRes;
  }

  const generatedProjectId = `proj_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const vfsCopyRes = await executeOptionalVfsDeepCopy({
    vfsContext: options?.vfsContext,
    sourceProjectId: source.projectId,
    targetOwnerUid: actor.uid,
    operationKey,
    defaultTargetProjectId: generatedProjectId,
  });

  if (!vfsCopyRes.ok) {
    return vfsCopyRes;
  }

  const nowIso = new Date().toISOString();
  const newProjectId = vfsCopyRes.targetProjectId;
  const defaultCopyName = `${source.name} (Copy)`.slice(0, 80);
  const template = getTemplateById(source.templateId);

  const provenance: ProjectProvenance = {
    kind: 'DUPLICATE',
    sourceProjectId: source.projectId,
    sourceOwnerUid: source.ownerUid,
    sourceVersion: source.version,
    rootProjectId: source.provenance?.rootProjectId ?? source.projectId,
    ancestryIds: [...(source.provenance?.ancestryIds ?? []), source.projectId].slice(
      -MAX_FORK_ANCESTRY_DEPTH
    ),
    copiedMetadataOnly: !vfsCopyRes.deepCopied,
    fileCopyBoundary: vfsCopyRes.deepCopied
      ? 'VFS_DEEP_COPY_PHASE_05'
      : 'METADATA_ONLY_PHASE_04',
    ...(vfsCopyRes.deepCopied
      ? {
          copiedDirectoriesCount: vfsCopyRes.copiedDirectoriesCount,
          copiedFilesCount: vfsCopyRes.copiedFilesCount,
          copiedBytes: vfsCopyRes.copiedBytes,
          verifiedFileHashes: vfsCopyRes.verifiedFileHashes,
          vfsOperationId: vfsCopyRes.vfsOperationId,
        }
      : {}),
    createdAt: nowIso,
  };

  const duplicateDoc: ProjectDocument = {
    id: newProjectId,
    projectId: newProjectId,
    ownerUid: actor.uid,
    ownerId: actor.uid,
    ownerName: deriveProjectOwnerName(actor),
    workspaceId: wsRes.workspaceId,
    name: parsed.data.name ?? defaultCopyName,
    description: parsed.data.description ?? source.description,
    projectType: source.projectType,
    language: source.language,
    framework: source.framework,
    board: source.board,
    templateId: source.templateId,
    status: 'ACTIVE',
    visibility: parsed.data.visibility ?? source.visibility,
    tags: [...source.tags],
    files: [
      {
        id: 'file-main',
        name: template.defaultFileName,
        language: template.language,
        content: template.starterCode,
      },
    ],
    ...(source.libraries ? { libraries: source.libraries.map((lib) => ({ ...lib })) } : {}),
    mainFile: source.mainFile ?? template.defaultFileName,
    circuitNodes: template.defaultNodes.map((n) => ({ ...n })),
    wires: template.defaultWires.map((w) => ({ ...w })),
    provenance,
    operationKey,
    latestRevisionNumber: 0,
    revisionCount: 0,
    archivedAt: null,
    archivedBy: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    version: 1,
    isDemoData: false,
  };

  try {
    const created = await store.createProject(duplicateDoc);
    await recordActivitySafe(store, {
      projectId: created.projectId,
      ownerUid: created.ownerUid,
      actor,
      eventType: 'PROJECT_DUPLICATED',
      metadata: {
        sourceProjectId: source.projectId,
        sourceVersion: source.version,
        targetWorkspaceId: created.workspaceId,
        copiedMetadataOnly: provenance.copiedMetadataOnly,
        copiedFilesCount: vfsCopyRes.copiedFilesCount,
        copiedDirectoriesCount: vfsCopyRes.copiedDirectoriesCount,
      },
    });

    return {
      ok: true,
      project: created,
      idempotentReplay: false,
      metadataOnlyBoundary: buildBoundaryFromProvenance(provenance),
    };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: 'DUPLICATION_FAILED',
      error:
        err instanceof Error
          ? `Project duplication failed and may be safely retried: ${err.message}`
          : 'Project duplication failed and may be safely retried.',
    };
  }
}

/**
 * Module D / Phase 05 Module H — Secure Project Forking with Full VFS Deep Copy.
 * - Owner-only: prevents unauthorized foreign-project forking.
 * - Enforces circular reference detection and ancestry depth limits.
 * - Deep-copies the complete VFS directory tree and file contents with SHA-256
 *   verification when VFS context & files are present.
 */
export async function forkProject(
  store: ProjectsDataStore,
  actor: ProjectActor,
  sourceProjectId: string,
  rawBody: unknown,
  options?: ProjectCloneOptions
): Promise<ProjectCloneOutcome> {
  const activeCheck = ensureActiveProjectActor(actor);
  if (!activeCheck.ok) return activeCheck;

  const immutable = findImmutableProjectFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply immutable or server-managed fields during forking: ${immutable.join(', ')}.`,
    };
  }

  const parsed = forkProjectRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_FORK_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid project fork payload.',
    };
  }

  if (
    containsUnsafeProjectContent({
      name: parsed.data.name,
      description: parsed.data.description,
      forkNote: parsed.data.forkNote,
    })
  ) {
    return {
      ok: false,
      status: 400,
      code: 'UNSAFE_PROJECT_METADATA',
      error: 'Fork metadata contains disallowed executable or script-like content.',
    };
  }

  const source = await store.getProjectById(sourceProjectId);
  if (!source || source.status === 'DELETED') {
    return {
      ok: false,
      status: 404,
      code: 'PROJECT_NOT_FOUND',
      error: 'Source project not found.',
    };
  }

  const authz = authorizeProjectAction(actor, source, 'FORK');
  if (!authz.allowed) {
    return {
      ok: false,
      status: 403,
      code: authz.code ?? 'PROJECT_ACCESS_DENIED',
      error: authz.error ?? 'Forbidden: unauthorized foreign-project forking is not permitted.',
    };
  }

  if (source.status === 'PENDING_DELETION') {
    return {
      ok: false,
      status: 409,
      code: 'PROJECT_NOT_FORKABLE',
      error: 'Cannot fork a project that is pending deletion.',
    };
  }

  const ancestryCheck = validateAncestryGraph(source);
  if (!ancestryCheck.ok) {
    return {
      ok: false,
      status: 409,
      code: ancestryCheck.code,
      error: ancestryCheck.error,
    };
  }

  const operationKey = parsed.data.idempotencyKey
    ? `fork:${source.projectId}:${parsed.data.idempotencyKey}`
    : null;

  if (operationKey) {
    const existingReplay = await store.findProjectByOperationKey(actor.uid, operationKey);
    if (existingReplay) {
      return {
        ok: true,
        project: existingReplay,
        idempotentReplay: true,
        metadataOnlyBoundary: buildBoundaryFromProvenance(existingReplay.provenance),
      };
    }
  }

  const wsRes = await resolveTargetWorkspaceForClone(
    store,
    actor,
    source.workspaceId,
    parsed.data.targetWorkspaceId
  );
  if (!wsRes.ok) {
    return wsRes;
  }

  const generatedProjectId = `proj_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const vfsCopyRes = await executeOptionalVfsDeepCopy({
    vfsContext: options?.vfsContext,
    sourceProjectId: source.projectId,
    targetOwnerUid: actor.uid,
    operationKey,
    defaultTargetProjectId: generatedProjectId,
  });

  if (!vfsCopyRes.ok) {
    return vfsCopyRes;
  }

  const nowIso = new Date().toISOString();
  const newProjectId = vfsCopyRes.targetProjectId;
  const defaultForkName = `${source.name} (Fork)`.slice(0, 80);
  const template = getTemplateById(source.templateId);

  const provenance: ProjectProvenance = {
    kind: 'FORK',
    sourceProjectId: source.projectId,
    sourceOwnerUid: source.ownerUid,
    sourceVersion: source.version,
    rootProjectId: ancestryCheck.rootProjectId,
    ancestryIds: ancestryCheck.ancestryIds,
    copiedMetadataOnly: !vfsCopyRes.deepCopied,
    fileCopyBoundary: vfsCopyRes.deepCopied
      ? 'VFS_DEEP_COPY_PHASE_05'
      : 'METADATA_ONLY_PHASE_04',
    ...(vfsCopyRes.deepCopied
      ? {
          copiedDirectoriesCount: vfsCopyRes.copiedDirectoriesCount,
          copiedFilesCount: vfsCopyRes.copiedFilesCount,
          copiedBytes: vfsCopyRes.copiedBytes,
          verifiedFileHashes: vfsCopyRes.verifiedFileHashes,
          vfsOperationId: vfsCopyRes.vfsOperationId,
        }
      : {}),
    forkNote: parsed.data.forkNote ?? null,
    createdAt: nowIso,
  };

  const forkDoc: ProjectDocument = {
    id: newProjectId,
    projectId: newProjectId,
    ownerUid: actor.uid,
    ownerId: actor.uid,
    ownerName: deriveProjectOwnerName(actor),
    workspaceId: wsRes.workspaceId,
    name: parsed.data.name ?? defaultForkName,
    description: parsed.data.description ?? source.description,
    projectType: source.projectType,
    language: source.language,
    framework: source.framework,
    board: source.board,
    templateId: source.templateId,
    status: 'ACTIVE',
    visibility: source.visibility,
    tags: [...source.tags],
    files: [
      {
        id: 'file-main',
        name: template.defaultFileName,
        language: template.language,
        content: template.starterCode,
      },
    ],
    ...(source.libraries ? { libraries: source.libraries.map((lib) => ({ ...lib })) } : {}),
    mainFile: source.mainFile ?? template.defaultFileName,
    circuitNodes: template.defaultNodes.map((n) => ({ ...n })),
    wires: template.defaultWires.map((w) => ({ ...w })),
    provenance,
    operationKey,
    latestRevisionNumber: 0,
    revisionCount: 0,
    archivedAt: null,
    archivedBy: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    version: 1,
    isDemoData: false,
  };

  try {
    const created = await store.createProject(forkDoc);
    await recordActivitySafe(store, {
      projectId: created.projectId,
      ownerUid: created.ownerUid,
      actor,
      eventType: 'PROJECT_FORKED',
      metadata: {
        sourceProjectId: source.projectId,
        rootProjectId: provenance.rootProjectId,
        ancestryDepth: provenance.ancestryIds.length,
        targetWorkspaceId: created.workspaceId,
        copiedMetadataOnly: provenance.copiedMetadataOnly,
        copiedFilesCount: vfsCopyRes.copiedFilesCount,
        copiedDirectoriesCount: vfsCopyRes.copiedDirectoriesCount,
      },
    });

    return {
      ok: true,
      project: created,
      idempotentReplay: false,
      metadataOnlyBoundary: buildBoundaryFromProvenance(provenance),
    };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: 'FORK_FAILED',
      error:
        err instanceof Error
          ? `Project fork failed and may be safely retried: ${err.message}`
          : 'Project fork failed and may be safely retried.',
    };
  }
}
