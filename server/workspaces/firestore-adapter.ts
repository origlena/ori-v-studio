import {
  FieldValue,
  Timestamp,
  type Firestore,
} from 'firebase-admin/firestore';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import {
  createDefaultWorkspaceLayout,
  type WorkspaceDeletionJob,
  type WorkspaceDependencyBlock,
  type WorkspaceDocument,
  type WorkspaceLayout,
  type WorkspaceLayoutPatch,
  type WorkspacePaginatedResponse,
  type WorkspaceSettings,
  type WorkspaceStatus,
  type WorkspaceSummary,
  type WorkspaceUpdatePatch,
  type WorkspacesDataStore,
} from './types';
import {
  migrateAndMergeWorkspaceLayout,
  migrateAndMergeWorkspaceSettings,
} from './validation';

function toIsoString(val: unknown): string {
  if (val instanceof Timestamp) {
    return val.toDate().toISOString();
  }
  if (typeof val === 'string' && val.trim()) {
    return val;
  }
  if (
    val &&
    typeof val === 'object' &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate().toISOString();
  }
  return new Date().toISOString();
}

function normalizeWorkspaceStatus(raw: unknown): WorkspaceStatus {
  if (
    raw === 'ACTIVE' ||
    raw === 'ARCHIVED' ||
    raw === 'PENDING_DELETION' ||
    raw === 'DELETED'
  ) {
    return raw;
  }
  return 'ACTIVE';
}

function mapFirestoreDocToWorkspace(
  workspaceId: string,
  data: Record<string, unknown>
): WorkspaceDocument {
  const createdAt = toIsoString(data.createdAt);
  const updatedAt = toIsoString(data.updatedAt);
  const rawLayout =
    typeof data.layout === 'object' && data.layout !== null
      ? (data.layout as Partial<WorkspaceLayout>)
      : createDefaultWorkspaceLayout(updatedAt);
  const layoutUpdatedAt =
    rawLayout.updatedAt ? toIsoString(rawLayout.updatedAt) : updatedAt;

  return {
    workspaceId,
    ownerUid: typeof data.ownerUid === 'string' ? data.ownerUid : '',
    name: typeof data.name === 'string' && data.name.trim() ? data.name : 'Untitled Workspace',
    description: typeof data.description === 'string' ? data.description : '',
    workspaceStatus: normalizeWorkspaceStatus(data.workspaceStatus),
    settings: migrateAndMergeWorkspaceSettings(
      typeof data.settings === 'object' && data.settings !== null
        ? (data.settings as Partial<WorkspaceSettings>)
        : undefined
    ),
    layout: migrateAndMergeWorkspaceLayout(rawLayout, undefined, layoutUpdatedAt, false),
    version:
      typeof data.version === 'number' && Number.isInteger(data.version) && data.version >= 1
        ? data.version
        : 1,
    archivedAt: data.archivedAt ? toIsoString(data.archivedAt) : null,
    archivedBy: typeof data.archivedBy === 'string' ? data.archivedBy : null,
    createdAt,
    updatedAt,
  };
}

function toSummary(ws: WorkspaceDocument): WorkspaceSummary {
  return {
    workspaceId: ws.workspaceId,
    ownerUid: ws.ownerUid,
    name: ws.name,
    description: ws.description,
    workspaceStatus: ws.workspaceStatus,
    version: ws.version,
    layoutVersion: ws.layout.layoutVersion,
    archivedAt: ws.archivedAt,
    createdAt: ws.createdAt,
    updatedAt: ws.updatedAt,
  };
}

export class FirestoreWorkspacesDataStore implements WorkspacesDataStore {
  constructor(private readonly db: Firestore) {}

  async createWorkspace(input: {
    workspaceId: string;
    ownerUid: string;
    name: string;
    description: string;
    settings: WorkspaceSettings;
    layout: WorkspaceLayout;
  }): Promise<WorkspaceDocument> {
    const nowIso = new Date().toISOString();
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .doc(input.workspaceId);

    const layoutWithTs: WorkspaceLayout = {
      ...input.layout,
      layoutVersion: 1,
      updatedAt: nowIso,
    };

    await docRef.set({
      workspaceId: input.workspaceId,
      ownerUid: input.ownerUid,
      name: input.name,
      description: input.description,
      workspaceStatus: 'ACTIVE',
      settings: input.settings,
      layout: layoutWithTs,
      version: 1,
      archivedAt: null,
      archivedBy: null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      workspaceId: input.workspaceId,
      ownerUid: input.ownerUid,
      name: input.name,
      description: input.description,
      workspaceStatus: 'ACTIVE',
      settings: input.settings,
      layout: layoutWithTs,
      version: 1,
      archivedAt: null,
      archivedBy: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  async getWorkspaceById(workspaceId: string): Promise<WorkspaceDocument | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .doc(workspaceId)
      .get();
    if (!snap.exists) return null;
    return mapFirestoreDocToWorkspace(snap.id, (snap.data() ?? {}) as Record<string, unknown>);
  }

  async listWorkspacesByOwner(input: {
    ownerUid: string;
    limit: number;
    cursor?: string;
    status?: WorkspaceStatus;
    search?: string;
    includeArchived?: boolean;
  }): Promise<WorkspacePaginatedResponse<WorkspaceSummary>> {
    let query = this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .where('ownerUid', '==', input.ownerUid) as FirebaseFirestore.Query;

    if (input.status) {
      query = query.where('workspaceStatus', '==', input.status);
    }

    query = query.orderBy('updatedAt', 'desc').limit(200);
    const snap = await query.get();

    const searchLower = input.search?.trim().toLowerCase() ?? '';
    let filtered = snap.docs
      .map((docSnap) =>
        mapFirestoreDocToWorkspace(docSnap.id, (docSnap.data() ?? {}) as Record<string, unknown>)
      )
      .filter((ws) => {
        if (ws.workspaceStatus === 'DELETED' || ws.workspaceStatus === 'PENDING_DELETION') {
          return false;
        }
        if (!input.status && !input.includeArchived && ws.workspaceStatus === 'ARCHIVED') {
          return false;
        }
        if (searchLower) {
          const hay = `${ws.workspaceId} ${ws.name} ${ws.description}`.toLowerCase();
          if (!hay.includes(searchLower)) return false;
        }
        return true;
      });

    if (input.cursor) {
      const idx = filtered.findIndex((ws) => ws.workspaceId === input.cursor);
      filtered = idx >= 0 ? filtered.slice(idx + 1) : [];
    }

    const hasMore = filtered.length > input.limit;
    const slice = filtered.slice(0, input.limit);
    const items = slice.map(toSummary);

    return {
      items,
      nextCursor: hasMore && items.length > 0 ? items[items.length - 1].workspaceId : null,
      hasMore,
      count: items.length,
    };
  }

  async updateWorkspaceTransactional(input: {
    workspaceId: string;
    patch: WorkspaceUpdatePatch;
    actorUid: string;
    expectedVersion?: number;
  }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .doc(input.workspaceId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Workspace not found.',
        };
      }

      const current = mapFirestoreDocToWorkspace(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.workspaceStatus === 'DELETED' || current.workspaceStatus === 'PENDING_DELETION') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Workspace cannot be updated while status is ${current.workspaceStatus}.`,
        };
      }

      if (
        typeof input.expectedVersion === 'number' &&
        current.version !== input.expectedVersion
      ) {
        return {
          ok: false as const,
          code: 'VERSION_CONFLICT' as const,
          currentVersion: current.version,
          message: `Workspace version mismatch: expected ${input.expectedVersion}, current is ${current.version}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const changedFields: string[] = [];
      const next: WorkspaceDocument = { ...current };

      if (input.patch.name !== undefined) {
        next.name = input.patch.name;
        changedFields.push('name');
      }
      if (input.patch.description !== undefined) {
        next.description = input.patch.description;
        changedFields.push('description');
      }
      if (input.patch.settings !== undefined) {
        next.settings = migrateAndMergeWorkspaceSettings(current.settings, input.patch.settings);
        changedFields.push('settings');
      }
      if (input.patch.workspaceStatus !== undefined) {
        next.workspaceStatus = input.patch.workspaceStatus;
        if (input.patch.workspaceStatus === 'ARCHIVED') {
          next.archivedAt = nowIso;
          next.archivedBy = input.actorUid;
        } else {
          next.archivedAt = null;
          next.archivedBy = null;
        }
        changedFields.push('workspaceStatus');
      }

      next.version = current.version + 1;
      next.updatedAt = nowIso;

      tx.update(docRef, {
        name: next.name,
        description: next.description,
        workspaceStatus: next.workspaceStatus,
        settings: next.settings,
        version: next.version,
        archivedAt: next.archivedAt,
        archivedBy: next.archivedBy,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true as const,
        workspace: next,
        changedFields,
      };
    });
  }

  async updateWorkspaceLayoutTransactional(input: {
    workspaceId: string;
    layoutPatch: WorkspaceLayoutPatch;
    expectedLayoutVersion?: number;
  }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .doc(input.workspaceId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Workspace not found.',
        };
      }

      const current = mapFirestoreDocToWorkspace(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.workspaceStatus !== 'ACTIVE') {
        return {
          ok: false as const,
          code: 'WORKSPACE_NOT_ACTIVE' as const,
          message: `Layout cannot be modified while workspace is ${current.workspaceStatus}.`,
        };
      }

      if (
        typeof input.expectedLayoutVersion === 'number' &&
        current.layout.layoutVersion !== input.expectedLayoutVersion
      ) {
        return {
          ok: false as const,
          code: 'LAYOUT_VERSION_CONFLICT' as const,
          currentLayoutVersion: current.layout.layoutVersion,
          message: `Layout version mismatch: expected ${input.expectedLayoutVersion}, current is ${current.layout.layoutVersion}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const nextLayout = migrateAndMergeWorkspaceLayout(
        current.layout,
        input.layoutPatch,
        nowIso,
        true
      );
      const nextWorkspaceVersion = current.version + 1;

      tx.update(docRef, {
        layout: nextLayout,
        version: nextWorkspaceVersion,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true as const,
        layout: nextLayout,
        workspaceVersion: nextWorkspaceVersion,
      };
    });
  }

  async archiveWorkspaceTransactional(input: { workspaceId: string; actorUid: string }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .doc(input.workspaceId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Workspace not found.',
        };
      }

      const current = mapFirestoreDocToWorkspace(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.workspaceStatus === 'ARCHIVED') {
        return {
          ok: true as const,
          workspace: current,
          alreadyArchived: true,
        };
      }

      if (current.workspaceStatus !== 'ACTIVE') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Cannot archive workspace in status ${current.workspaceStatus}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const next: WorkspaceDocument = {
        ...current,
        workspaceStatus: 'ARCHIVED',
        archivedAt: nowIso,
        archivedBy: input.actorUid,
        version: current.version + 1,
        updatedAt: nowIso,
      };

      tx.update(docRef, {
        workspaceStatus: 'ARCHIVED',
        archivedAt: nowIso,
        archivedBy: input.actorUid,
        version: next.version,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true as const,
        workspace: next,
        alreadyArchived: false,
      };
    });
  }

  async restoreWorkspaceTransactional(input: { workspaceId: string; actorUid: string }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .doc(input.workspaceId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Workspace not found.',
        };
      }

      const current = mapFirestoreDocToWorkspace(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.workspaceStatus === 'ACTIVE') {
        return {
          ok: true as const,
          workspace: current,
          alreadyActive: true,
        };
      }

      if (current.workspaceStatus !== 'ARCHIVED') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Cannot restore workspace from status ${current.workspaceStatus}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const next: WorkspaceDocument = {
        ...current,
        workspaceStatus: 'ACTIVE',
        archivedAt: null,
        archivedBy: null,
        version: current.version + 1,
        updatedAt: nowIso,
      };

      tx.update(docRef, {
        workspaceStatus: 'ACTIVE',
        archivedAt: null,
        archivedBy: null,
        version: next.version,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true as const,
        workspace: next,
        alreadyActive: false,
      };
    });
  }

  async markWorkspacePendingDeletionTransactional(input: {
    workspaceId: string;
    actorUid: string;
  }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .doc(input.workspaceId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Workspace not found.',
        };
      }

      const current = mapFirestoreDocToWorkspace(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );
      const nowIso = new Date().toISOString();
      const next: WorkspaceDocument = {
        ...current,
        workspaceStatus: 'PENDING_DELETION',
        version: current.version + 1,
        updatedAt: nowIso,
      };

      tx.update(docRef, {
        workspaceStatus: 'PENDING_DELETION',
        version: next.version,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return { ok: true as const, workspace: next };
    });
  }

  async findWorkspaceProjectDependencies(
    workspaceId: string,
    workspaceOwnerUid: string
  ): Promise<WorkspaceDependencyBlock[]> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .where('workspaceId', '==', workspaceId)
      .limit(50)
      .get();

    const blocks: WorkspaceDependencyBlock[] = [];
    for (const docSnap of snap.docs) {
      const data = docSnap.data() ?? {};
      const ownerId = typeof data.ownerId === 'string' ? data.ownerId : null;
      const belongsToAnotherUser = Boolean(ownerId && ownerId !== workspaceOwnerUid);
      blocks.push({
        collection: FIRESTORE_COLLECTIONS.PROJECTS,
        resourceId: docSnap.id,
        ownerUid: ownerId,
        belongsToAnotherUser,
        reason: belongsToAnotherUser
          ? 'Project belongs to another user and cannot be deleted or orphaned.'
          : 'Active project references this workspace; reassign or remove project before workspace deletion.',
      });
    }
    return blocks;
  }

  async deleteWorkspaceDocument(workspaceId: string): Promise<boolean> {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACES)
      .doc(workspaceId);
    const snap = await docRef.get();
    if (!snap.exists) return false;
    await docRef.delete();
    return true;
  }

  async getWorkspaceDeletionJob(jobId: string): Promise<WorkspaceDeletionJob | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACE_DELETION_JOBS)
      .doc(jobId)
      .get();
    if (!snap.exists) return null;
    return snap.data() as WorkspaceDeletionJob;
  }

  async getLatestDeletionJobForWorkspace(
    workspaceId: string
  ): Promise<WorkspaceDeletionJob | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACE_DELETION_JOBS)
      .where('workspaceId', '==', workspaceId)
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get();
    if (snap.empty) return null;
    return snap.docs[0].data() as WorkspaceDeletionJob;
  }

  async saveWorkspaceDeletionJob(job: WorkspaceDeletionJob): Promise<void> {
    await this.db
      .collection(FIRESTORE_COLLECTIONS.WORKSPACE_DELETION_JOBS)
      .doc(job.jobId)
      .set(job, { merge: false });
  }
}

export function createProductionWorkspacesStore(): WorkspacesDataStore | null {
  const db = getFirebaseAdminDb();
  return db ? new FirestoreWorkspacesDataStore(db) : null;
}
