import type { ProjectsDataStore } from '@/server/projects/types';
import type { VfsDataStore } from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import { buildVirtualPathForFile } from '@/server/filesystem/path-utils';
import {
  DEFAULT_EDITOR_PREFERENCES,
  type EditorActor,
  type EditorPerFileViewState,
  type EditorSessionDataStore,
  type EditorSessionDocument,
} from './types';
import { buildEditorSessionId } from './firestore-adapter';
import {
  findImmutableEditorFields,
  updateEditorSessionRequestSchema,
} from './validation';

export type EditorSessionOutcome =
  | {
      ok: true;
      session: EditorSessionDocument;
      prunedStaleFileIds: string[];
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
      currentVersion?: number;
    };

function createDefaultSession(
  projectId: string,
  ownerUid: string,
  nowIso: string
): EditorSessionDocument {
  return {
    sessionId: buildEditorSessionId(projectId, ownerUid),
    projectId,
    ownerUid,
    activeFileId: null,
    openTabs: [],
    perFileViewStates: {},
    splitLayout: {
      mode: 'single',
      secondaryFileId: null,
      splitRatio: 0.5,
    },
    preferences: { ...DEFAULT_EDITOR_PREFERENCES },
    version: 0,
    lastActiveAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Reconciles persisted session tabs & view states against authoritative Phase 05 VFS
 * files so deleted or renamed files never leave dangling references.
 */
async function reconcileSessionAgainstVfs(
  vfsStore: VfsDataStore,
  projectId: string,
  session: EditorSessionDocument
): Promise<{ session: EditorSessionDocument; prunedStaleFileIds: string[] }> {
  const [files, dirs] = await Promise.all([
    vfsStore.listFilesByProject(projectId),
    vfsStore.listDirectoriesByProject(projectId),
  ]);
  const filesById = new Map(files.map((f) => [f.fileId, f]));
  const dirsById = new Map(dirs.map((d) => [d.directoryId, d]));
  const pruned = new Set<string>();

  const validTabs = session.openTabs
    .filter((tab) => {
      if (!filesById.has(tab.fileId)) {
        pruned.add(tab.fileId);
        return false;
      }
      return true;
    })
    .map((tab, idx) => {
      const f = filesById.get(tab.fileId)!;
      return {
        ...tab,
        virtualPath: buildVirtualPathForFile(f.name, f.directoryId, dirsById),
        order: idx,
      };
    });

  const cleanViewStates: Record<string, EditorPerFileViewState> = {};
  for (const [fileId, viewState] of Object.entries(session.perFileViewStates)) {
    if (!filesById.has(fileId)) {
      pruned.add(fileId);
      continue;
    }
    cleanViewStates[fileId] = {
      cursor: viewState.cursor,
      selection: viewState.selection ?? null,
      scrollTop: viewState.scrollTop,
      scrollLeft: viewState.scrollLeft,
      ...(viewState.collapsedFoldStarts
        ? { collapsedFoldStarts: [...viewState.collapsedFoldStarts] }
        : {}),
    };
  }

  let activeFileId = session.activeFileId;
  if (activeFileId && !filesById.has(activeFileId)) {
    pruned.add(activeFileId);
    activeFileId = validTabs[0]?.fileId ?? null;
  }

  let secondaryFileId = session.splitLayout.secondaryFileId;
  if (secondaryFileId && !filesById.has(secondaryFileId)) {
    pruned.add(secondaryFileId);
    secondaryFileId = null;
  }

  return {
    session: {
      ...session,
      activeFileId,
      openTabs: validTabs,
      perFileViewStates: cleanViewStates,
      splitLayout: {
        ...session.splitLayout,
        secondaryFileId,
      },
    },
    prunedStaleFileIds: Array.from(pruned),
  };
}

export async function getEditorSession(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  sessionStore: EditorSessionDataStore,
  actor: EditorActor,
  projectId: string
): Promise<EditorSessionOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const nowIso = new Date().toISOString();
  const targetUid = access.project.ownerUid;
  const existing =
    (await sessionStore.getSession(projectId, targetUid)) ??
    createDefaultSession(projectId, targetUid, nowIso);

  const reconciled = await reconcileSessionAgainstVfs(vfsStore, projectId, existing);
  return {
    ok: true,
    session: reconciled.session,
    prunedStaleFileIds: reconciled.prunedStaleFileIds,
  };
}

export async function updateEditorSession(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  sessionStore: EditorSessionDataStore,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown,
  options?: { nowMs?: number }
): Promise<EditorSessionOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'WRITE');
  if (!access.ok) return access;

  const immutable = findImmutableEditorFields(rawBody);
  if (immutable.length > 0) {
    return {
      ok: false,
      status: 403,
      code: 'IMMUTABLE_FIELD_FORBIDDEN',
      error: `Cannot supply server-managed fields: ${immutable.join(', ')}.`,
    };
  }

  const parsed = updateEditorSessionRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SESSION_PAYLOAD',
      error: parsed.error.issues[0]?.message ?? 'Invalid editor session payload.',
    };
  }

  const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();
  const targetUid = access.project.ownerUid;
  const existing =
    (await sessionStore.getSession(projectId, targetUid)) ??
    createDefaultSession(projectId, targetUid, nowIso);

  const mergedViewStates: Record<string, EditorPerFileViewState> = {
    ...existing.perFileViewStates,
  };
  if (parsed.data.perFileViewStates) {
    for (const [fileId, state] of Object.entries(parsed.data.perFileViewStates)) {
      mergedViewStates[fileId] = {
        cursor: state.cursor,
        selection: state.selection ?? null,
        scrollTop: state.scrollTop,
        scrollLeft: state.scrollLeft,
        ...(state.collapsedFoldStarts
          ? { collapsedFoldStarts: [...state.collapsedFoldStarts] }
          : {}),
      };
    }
  }

  const candidate: EditorSessionDocument = {
    ...existing,
    activeFileId:
      parsed.data.activeFileId !== undefined
        ? parsed.data.activeFileId
        : existing.activeFileId,
    openTabs:
      parsed.data.openTabs !== undefined
        ? parsed.data.openTabs.map((t) => ({
            fileId: t.fileId,
            virtualPath: t.virtualPath,
            pinned: Boolean(t.pinned),
            order: t.order,
          }))
        : existing.openTabs,
    perFileViewStates: mergedViewStates,
    splitLayout: parsed.data.splitLayout
      ? { ...parsed.data.splitLayout }
      : existing.splitLayout,
    preferences: parsed.data.preferences
      ? { ...existing.preferences, ...parsed.data.preferences }
      : existing.preferences,
    lastActiveAt: nowIso,
    updatedAt: nowIso,
  };

  // Validate referenced files exist in this project BEFORE persisting
  const [files, dirs] = await Promise.all([
    vfsStore.listFilesByProject(projectId),
    vfsStore.listDirectoriesByProject(projectId),
  ]);
  const filesById = new Map(files.map((f) => [f.fileId, f]));

  if (candidate.activeFileId && !filesById.has(candidate.activeFileId)) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: `Active file "${candidate.activeFileId}" does not exist in project "${projectId}".`,
    };
  }
  if (
    candidate.splitLayout.secondaryFileId &&
    !filesById.has(candidate.splitLayout.secondaryFileId)
  ) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: `Secondary split file "${candidate.splitLayout.secondaryFileId}" does not exist in project "${projectId}".`,
    };
  }
  for (const tab of candidate.openTabs) {
    if (!filesById.has(tab.fileId)) {
      return {
        ok: false,
        status: 404,
        code: 'FILE_NOT_FOUND',
        error: `Tab references non-existent file "${tab.fileId}" in project "${projectId}".`,
      };
    }
  }

  const reconciled = await reconcileSessionAgainstVfs(vfsStore, projectId, candidate);
  // Keep explicit dirs reference resolved consistently
  void dirs;

  const saved = await sessionStore.upsertSessionTransactional({
    session: reconciled.session,
    expectedVersion: parsed.data.expectedVersion,
  });

  if (!saved.ok) {
    return {
      ok: false,
      status: 409,
      code: 'SESSION_VERSION_CONFLICT',
      error: saved.message,
      currentVersion: saved.currentVersion,
    };
  }

  return {
    ok: true,
    session: saved.session,
    prunedStaleFileIds: reconciled.prunedStaleFileIds,
  };
}
