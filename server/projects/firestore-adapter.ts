import {
  FieldValue,
  Timestamp,
  type Firestore,
} from 'firebase-admin/firestore';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import { getTemplateById } from '@/config/templates';
import {
  ProjectTemplateId,
  ProjectVisibility,
  TargetBoard,
  type CircuitComponentNode,
  type CircuitWire,
  type ProjectFile,
  type ProjectLibrarySpec,
} from '@/types';
import { FirestoreWorkspacesDataStore } from '@/server/workspaces/firestore-adapter';
import type { WorkspaceDocument } from '@/server/workspaces/types';
import type {
  ProjectActivityRecord,
  ProjectDeletionJob,
  ProjectDependencyBlock,
  ProjectDocument,
  ProjectFramework,
  ProjectLanguage,
  ProjectMetadataSnapshot,
  ProjectPaginatedResponse,
  ProjectProvenance,
  ProjectRevisionDeletionPolicy,
  ProjectRevisionRecord,
  ProjectStatus,
  ProjectSummary,
  ProjectType,
  ProjectUpdatePatch,
  ProjectsDataStore,
} from './types';
import {
  PROJECT_FRAMEWORKS,
  PROJECT_LANGUAGES,
  PROJECT_TYPES,
  extractProjectMetadataSnapshot,
  inferProjectMetadataDefaults,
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

function normalizeProjectStatus(raw: unknown): ProjectStatus {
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

function normalizeBoard(raw: unknown): TargetBoard {
  const values = Object.values(TargetBoard) as string[];
  return typeof raw === 'string' && values.includes(raw)
    ? (raw as TargetBoard)
    : TargetBoard.ARDUINO_UNO;
}

function normalizeTemplateId(raw: unknown): ProjectTemplateId {
  const values = Object.values(ProjectTemplateId) as string[];
  return typeof raw === 'string' && values.includes(raw)
    ? (raw as ProjectTemplateId)
    : ProjectTemplateId.ARDUINO_STARTER;
}

function normalizeVisibility(raw: unknown): ProjectVisibility {
  const values = Object.values(ProjectVisibility) as string[];
  return typeof raw === 'string' && values.includes(raw)
    ? (raw as ProjectVisibility)
    : ProjectVisibility.PRIVATE;
}

function mapFirestoreDocToProject(
  docId: string,
  data: Record<string, unknown>
): ProjectDocument {
  const board = normalizeBoard(data.board);
  const templateId = normalizeTemplateId(data.templateId);
  const template = getTemplateById(templateId);
  const defaults = inferProjectMetadataDefaults(board, templateId, template.language);

  const ownerUid =
    typeof data.ownerUid === 'string' && data.ownerUid
      ? data.ownerUid
      : typeof data.ownerId === 'string'
        ? data.ownerId
        : '';
  const ownerId =
    typeof data.ownerId === 'string' && data.ownerId ? data.ownerId : ownerUid;

  const projectType: ProjectType =
    typeof data.projectType === 'string' &&
    (PROJECT_TYPES as readonly string[]).includes(data.projectType)
      ? (data.projectType as ProjectType)
      : defaults.projectType;

  const language: ProjectLanguage =
    typeof data.language === 'string' &&
    (PROJECT_LANGUAGES as readonly string[]).includes(data.language)
      ? (data.language as ProjectLanguage)
      : defaults.language;

  const framework: ProjectFramework =
    typeof data.framework === 'string' &&
    (PROJECT_FRAMEWORKS as readonly string[]).includes(data.framework)
      ? (data.framework as ProjectFramework)
      : defaults.framework;

  const createdAt = toIsoString(data.createdAt);
  const updatedAt = toIsoString(data.updatedAt);

  return {
    id: docId,
    projectId: typeof data.projectId === 'string' && data.projectId ? data.projectId : docId,
    ownerUid,
    ownerId,
    ownerName: typeof data.ownerName === 'string' && data.ownerName ? data.ownerName : 'ORI V Engineer',
    workspaceId: typeof data.workspaceId === 'string' && data.workspaceId ? data.workspaceId : null,
    name: typeof data.name === 'string' && data.name.trim() ? data.name : 'Untitled Project',
    description: typeof data.description === 'string' ? data.description : '',
    projectType,
    language,
    framework,
    board,
    templateId,
    status: normalizeProjectStatus(data.status),
    visibility: normalizeVisibility(data.visibility),
    tags: Array.isArray(data.tags)
      ? data.tags.filter((t): t is string => typeof t === 'string')
      : [],
    files: Array.isArray(data.files) ? (data.files as ProjectFile[]) : [],
    ...(Array.isArray(data.libraries)
      ? { libraries: data.libraries as ProjectLibrarySpec[] }
      : {}),
    ...(typeof data.mainFile === 'string' ? { mainFile: data.mainFile } : {}),
    circuitNodes: Array.isArray(data.circuitNodes)
      ? (data.circuitNodes as CircuitComponentNode[])
      : [],
    wires: Array.isArray(data.wires) ? (data.wires as CircuitWire[]) : [],
    provenance:
      data.provenance && typeof data.provenance === 'object'
        ? (data.provenance as ProjectProvenance)
        : null,
    operationKey: typeof data.operationKey === 'string' ? data.operationKey : null,
    latestRevisionNumber:
      typeof data.latestRevisionNumber === 'number' &&
      Number.isInteger(data.latestRevisionNumber) &&
      data.latestRevisionNumber >= 0
        ? data.latestRevisionNumber
        : 0,
    revisionCount:
      typeof data.revisionCount === 'number' &&
      Number.isInteger(data.revisionCount) &&
      data.revisionCount >= 0
        ? data.revisionCount
        : 0,
    archivedAt: data.archivedAt ? toIsoString(data.archivedAt) : null,
    archivedBy: typeof data.archivedBy === 'string' ? data.archivedBy : null,
    createdAt,
    updatedAt,
    version:
      typeof data.version === 'number' && Number.isInteger(data.version) && data.version >= 1
        ? data.version
        : 1,
    isDemoData: false,
  };
}

function toSummary(project: ProjectDocument): ProjectSummary {
  return {
    id: project.id,
    projectId: project.projectId,
    ownerUid: project.ownerUid,
    ownerId: project.ownerId,
    ownerName: project.ownerName,
    workspaceId: project.workspaceId,
    name: project.name,
    description: project.description,
    projectType: project.projectType,
    language: project.language,
    framework: project.framework,
    board: project.board,
    templateId: project.templateId,
    status: project.status,
    visibility: project.visibility,
    tags: [...project.tags],
    provenance: project.provenance,
    latestRevisionNumber: project.latestRevisionNumber,
    revisionCount: project.revisionCount,
    archivedAt: project.archivedAt,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    version: project.version,
    isDemoData: false,
  };
}

export class FirestoreProjectsDataStore implements ProjectsDataStore {
  private readonly workspaceStore: FirestoreWorkspacesDataStore;

  constructor(private readonly db: Firestore) {
    this.workspaceStore = new FirestoreWorkspacesDataStore(db);
  }

  async createProject(project: ProjectDocument): Promise<ProjectDocument> {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(project.projectId);

    const payload: Record<string, unknown> = {
      projectId: project.projectId,
      ownerUid: project.ownerUid,
      ownerId: project.ownerId,
      ownerName: project.ownerName,
      workspaceId: project.workspaceId,
      name: project.name,
      description: project.description,
      projectType: project.projectType,
      language: project.language,
      framework: project.framework,
      board: project.board,
      templateId: project.templateId,
      status: project.status,
      visibility: project.visibility,
      tags: project.tags,
      files: project.files,
      ...(project.libraries ? { libraries: project.libraries } : {}),
      ...(project.mainFile ? { mainFile: project.mainFile } : {}),
      circuitNodes: project.circuitNodes,
      wires: project.wires,
      provenance: project.provenance,
      operationKey: project.operationKey,
      latestRevisionNumber: project.latestRevisionNumber,
      revisionCount: project.revisionCount,
      archivedAt: project.archivedAt,
      archivedBy: project.archivedBy,
      version: project.version,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };

    await docRef.set(payload);
    return project;
  }

  async getProjectById(projectId: string): Promise<ProjectDocument | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(projectId)
      .get();
    if (!snap.exists) return null;
    return mapFirestoreDocToProject(snap.id, (snap.data() ?? {}) as Record<string, unknown>);
  }

  async findProjectByOperationKey(
    ownerUid: string,
    operationKey: string
  ): Promise<ProjectDocument | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .where('ownerUid', '==', ownerUid)
      .where('operationKey', '==', operationKey)
      .limit(1)
      .get();
    if (snap.empty) return null;
    const docSnap = snap.docs[0];
    return mapFirestoreDocToProject(docSnap.id, (docSnap.data() ?? {}) as Record<string, unknown>);
  }

  async listProjectsByOwner(input: {
    ownerUid: string;
    limit: number;
    cursor?: string;
    workspaceId?: string;
    status?: ProjectStatus;
    includeArchived?: boolean;
    projectType?: ProjectType;
    language?: ProjectLanguage;
    search?: string;
  }): Promise<ProjectPaginatedResponse<ProjectSummary>> {
    // Query on ownerId (maintained identically to ownerUid on all Phase 04 docs)
    // so both legacy and Phase 04 project documents are included seamlessly.
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .where('ownerId', '==', input.ownerUid)
      .limit(250)
      .get();

    const searchLower = input.search?.trim().toLowerCase() ?? '';
    let filtered = snap.docs
      .map((docSnap) =>
        mapFirestoreDocToProject(docSnap.id, (docSnap.data() ?? {}) as Record<string, unknown>)
      )
      .filter((proj) => {
        if (proj.status === 'DELETED' || proj.status === 'PENDING_DELETION') {
          return false;
        }
        if (input.workspaceId && proj.workspaceId !== input.workspaceId) {
          return false;
        }
        if (input.status) {
          if (proj.status !== input.status) return false;
        } else if (!input.includeArchived && proj.status === 'ARCHIVED') {
          return false;
        }
        if (input.projectType && proj.projectType !== input.projectType) {
          return false;
        }
        if (input.language && proj.language !== input.language) {
          return false;
        }
        if (searchLower) {
          const hay =
            `${proj.projectId} ${proj.name} ${proj.description} ${proj.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(searchLower)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
        return diff !== 0 ? diff : b.projectId.localeCompare(a.projectId);
      });

    if (input.cursor) {
      const idx = filtered.findIndex((p) => p.projectId === input.cursor);
      filtered = idx >= 0 ? filtered.slice(idx + 1) : [];
    }

    const hasMore = filtered.length > input.limit;
    const slice = filtered.slice(0, input.limit);
    const items = slice.map(toSummary);

    return {
      items,
      nextCursor: hasMore && items.length > 0 ? items[items.length - 1].projectId : null,
      hasMore,
      count: items.length,
    };
  }

  async updateProjectTransactional(input: {
    projectId: string;
    patch: ProjectUpdatePatch;
    expectedVersion?: number;
  }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(input.projectId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return {
          ok: false as const,
          code: 'NOT_FOUND' as const,
          message: 'Project not found.',
        };
      }

      const current = mapFirestoreDocToProject(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.status !== 'ACTIVE') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Project cannot be updated while status is ${current.status}.`,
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
          message: `Project version mismatch: expected ${input.expectedVersion}, current is ${current.version}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const changedFields: string[] = [];
      const next: ProjectDocument = { ...current };
      const updatePayload: Record<string, unknown> = {
        ownerUid: current.ownerUid,
        ownerId: current.ownerId,
        status: current.status,
      };

      const applyField = <K extends keyof ProjectUpdatePatch>(key: K) => {
        if (input.patch[key] !== undefined) {
          (next as unknown as Record<string, unknown>)[key] = input.patch[key];
          updatePayload[key] = input.patch[key];
          changedFields.push(key);
        }
      };

      applyField('name');
      applyField('description');
      applyField('workspaceId');
      applyField('projectType');
      applyField('language');
      applyField('framework');
      applyField('board');
      applyField('visibility');
      applyField('tags');
      applyField('files');
      applyField('libraries');
      applyField('mainFile');
      applyField('circuitNodes');
      applyField('wires');

      next.version = current.version + 1;
      next.updatedAt = nowIso;
      updatePayload.version = next.version;
      updatePayload.updatedAt = FieldValue.serverTimestamp();

      tx.update(docRef, updatePayload);

      return {
        ok: true as const,
        project: next,
        changedFields,
      };
    });
  }

  async archiveProjectTransactional(input: { projectId: string; actorUid: string }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(input.projectId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
      }

      const current = mapFirestoreDocToProject(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.status === 'ARCHIVED') {
        return { ok: true as const, project: current, alreadyArchived: true };
      }

      if (current.status !== 'ACTIVE') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Cannot archive project in status ${current.status}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const next: ProjectDocument = {
        ...current,
        status: 'ARCHIVED',
        archivedAt: nowIso,
        archivedBy: input.actorUid,
        version: current.version + 1,
        updatedAt: nowIso,
      };

      tx.update(docRef, {
        status: 'ARCHIVED',
        archivedAt: nowIso,
        archivedBy: input.actorUid,
        version: next.version,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return { ok: true as const, project: next, alreadyArchived: false };
    });
  }

  async restoreProjectTransactional(input: { projectId: string; actorUid: string }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(input.projectId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
      }

      const current = mapFirestoreDocToProject(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.status === 'ACTIVE') {
        return { ok: true as const, project: current, alreadyActive: true };
      }

      if (current.status !== 'ARCHIVED') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Cannot restore project from status ${current.status}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const next: ProjectDocument = {
        ...current,
        status: 'ACTIVE',
        archivedAt: null,
        archivedBy: null,
        version: current.version + 1,
        updatedAt: nowIso,
      };

      tx.update(docRef, {
        status: 'ACTIVE',
        archivedAt: null,
        archivedBy: null,
        version: next.version,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return { ok: true as const, project: next, alreadyActive: false };
    });
  }

  async markProjectPendingDeletionTransactional(input: {
    projectId: string;
    actorUid: string;
  }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(input.projectId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
      }

      const current = mapFirestoreDocToProject(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );
      const nowIso = new Date().toISOString();
      const next: ProjectDocument = {
        ...current,
        status: 'PENDING_DELETION',
        version: current.version + 1,
        updatedAt: nowIso,
      };

      tx.update(docRef, {
        status: 'PENDING_DELETION',
        version: next.version,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return { ok: true as const, project: next };
    });
  }

  async deleteProjectDocument(projectId: string): Promise<boolean> {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(projectId);
    const snap = await docRef.get();
    if (!snap.exists) return false;
    await docRef.delete();
    return true;
  }

  async getWorkspaceById(workspaceId: string): Promise<WorkspaceDocument | null> {
    return this.workspaceStore.getWorkspaceById(workspaceId);
  }

  async createRevisionTransactional(input: {
    projectId: string;
    revisionId: string;
    authorUid: string;
    label: string;
    notes: string;
    retentionLimit: number;
    computeHash: (snapshot: ProjectMetadataSnapshot) => string;
  }) {
    const projectRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(input.projectId);
    const revRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_REVISIONS)
      .doc(input.revisionId);

    const txResult = await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(projectRef);
      if (!snap.exists) {
        return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
      }

      const current = mapFirestoreDocToProject(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.status === 'DELETED' || current.status === 'PENDING_DELETION') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Cannot create revision while project status is ${current.status}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const revisionNumber = current.latestRevisionNumber + 1;
      const snapshot = extractProjectMetadataSnapshot(current);
      const integrityHash = input.computeHash(snapshot);

      const revision: ProjectRevisionRecord = {
        revisionId: input.revisionId,
        projectId: current.projectId,
        ownerUid: current.ownerUid,
        authorUid: input.authorUid,
        revisionNumber,
        projectVersionAtCapture: current.version,
        label: input.label,
        notes: input.notes,
        snapshot,
        integrityHash,
        retentionStatus: 'ACTIVE',
        createdAt: nowIso,
      };

      const nextCount = Math.min(input.retentionLimit, current.revisionCount + 1);
      const nextProject: ProjectDocument = {
        ...current,
        latestRevisionNumber: revisionNumber,
        revisionCount: nextCount,
      };

      tx.set(revRef, revision);
      tx.update(projectRef, {
        latestRevisionNumber: revisionNumber,
        revisionCount: nextCount,
      });

      return {
        ok: true as const,
        revision,
        project: nextProject,
      };
    });

    if (!txResult.ok) return txResult;

    // Enforce retention policy by pruning oldest revisions beyond retentionLimit
    const allRevsSnap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_REVISIONS)
      .where('projectId', '==', input.projectId)
      .orderBy('revisionNumber', 'desc')
      .limit(input.retentionLimit + 25)
      .get();

    const prunedRevisionIds: string[] = [];
    if (allRevsSnap.docs.length > input.retentionLimit) {
      const toPrune = allRevsSnap.docs.slice(input.retentionLimit);
      const batch = this.db.batch();
      for (const oldDoc of toPrune) {
        batch.delete(oldDoc.ref);
        prunedRevisionIds.push(oldDoc.id);
      }
      await batch.commit();
    }

    return {
      ok: true as const,
      revision: txResult.revision,
      project: txResult.project,
      prunedRevisionIds,
    };
  }

  async getRevisionById(revisionId: string): Promise<ProjectRevisionRecord | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_REVISIONS)
      .doc(revisionId)
      .get();
    if (!snap.exists) return null;
    const data = snap.data() as ProjectRevisionRecord;
    return {
      ...data,
      createdAt: toIsoString(data.createdAt),
    };
  }

  async listRevisions(input: {
    projectId: string;
    limit: number;
    cursor?: string;
  }): Promise<ProjectPaginatedResponse<ProjectRevisionRecord>> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_REVISIONS)
      .where('projectId', '==', input.projectId)
      .orderBy('revisionNumber', 'desc')
      .limit(100)
      .get();

    let all = snap.docs.map((docSnap) => {
      const data = docSnap.data() as ProjectRevisionRecord;
      return {
        ...data,
        revisionId: data.revisionId || docSnap.id,
        createdAt: toIsoString(data.createdAt),
      };
    });

    if (input.cursor) {
      const idx = all.findIndex((r) => r.revisionId === input.cursor);
      all = idx >= 0 ? all.slice(idx + 1) : [];
    }

    const hasMore = all.length > input.limit;
    const items = all.slice(0, input.limit);

    return {
      items,
      nextCursor: hasMore && items.length > 0 ? items[items.length - 1].revisionId : null,
      hasMore,
      count: items.length,
    };
  }

  async rollbackProjectTransactional(input: {
    projectId: string;
    snapshot: ProjectMetadataSnapshot;
    expectedVersion: number;
  }) {
    const docRef = this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECTS)
      .doc(input.projectId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { ok: false as const, code: 'NOT_FOUND' as const, message: 'Project not found.' };
      }

      const current = mapFirestoreDocToProject(
        snap.id,
        (snap.data() ?? {}) as Record<string, unknown>
      );

      if (current.status !== 'ACTIVE') {
        return {
          ok: false as const,
          code: 'INVALID_STATE' as const,
          message: `Cannot roll back project while status is ${current.status}.`,
        };
      }

      if (current.version !== input.expectedVersion) {
        return {
          ok: false as const,
          code: 'VERSION_CONFLICT' as const,
          currentVersion: current.version,
          message: `Concurrent modification detected: expected version ${input.expectedVersion}, current version is ${current.version}.`,
        };
      }

      const nowIso = new Date().toISOString();
      const restoredFields: string[] = [];
      if (current.name !== input.snapshot.name) restoredFields.push('name');
      if (current.description !== input.snapshot.description) restoredFields.push('description');
      if (current.projectType !== input.snapshot.projectType) restoredFields.push('projectType');
      if (current.language !== input.snapshot.language) restoredFields.push('language');
      if (current.framework !== input.snapshot.framework) restoredFields.push('framework');
      if (current.board !== input.snapshot.board) restoredFields.push('board');
      if (current.visibility !== input.snapshot.visibility) restoredFields.push('visibility');
      if (current.workspaceId !== input.snapshot.workspaceId) restoredFields.push('workspaceId');
      if (JSON.stringify(current.tags) !== JSON.stringify(input.snapshot.tags)) {
        restoredFields.push('tags');
      }
      if ((current.mainFile ?? null) !== input.snapshot.mainFile) {
        restoredFields.push('mainFile');
      }

      const next: ProjectDocument = {
        ...current,
        name: input.snapshot.name,
        description: input.snapshot.description,
        projectType: input.snapshot.projectType,
        language: input.snapshot.language,
        framework: input.snapshot.framework,
        board: input.snapshot.board,
        visibility: input.snapshot.visibility,
        workspaceId: input.snapshot.workspaceId,
        tags: [...input.snapshot.tags],
        ...(input.snapshot.mainFile ? { mainFile: input.snapshot.mainFile } : {}),
        version: current.version + 1,
        updatedAt: nowIso,
      };

      tx.update(docRef, {
        name: next.name,
        description: next.description,
        projectType: next.projectType,
        language: next.language,
        framework: next.framework,
        board: next.board,
        visibility: next.visibility,
        workspaceId: next.workspaceId,
        tags: next.tags,
        ...(input.snapshot.mainFile ? { mainFile: input.snapshot.mainFile } : {}),
        version: next.version,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        ok: true as const,
        project: next,
        previousVersion: current.version,
        restoredFields,
      };
    });
  }

  async applyRevisionDeletionPolicy(input: {
    projectId: string;
    ownerUid: string;
    policy: ProjectRevisionDeletionPolicy;
  }): Promise<{ deletedCount: number; retainedCount: number }> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_REVISIONS)
      .where('projectId', '==', input.projectId)
      .where('ownerUid', '==', input.ownerUid)
      .limit(100)
      .get();

    if (snap.empty) {
      return { deletedCount: 0, retainedCount: 0 };
    }

    const batch = this.db.batch();
    if (input.policy === 'DELETE_REVISIONS') {
      for (const docSnap of snap.docs) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
      return { deletedCount: snap.docs.length, retainedCount: 0 };
    }

    for (const docSnap of snap.docs) {
      batch.update(docSnap.ref, { retentionStatus: 'RETAINED_AFTER_DELETE' });
    }
    await batch.commit();
    return { deletedCount: 0, retainedCount: snap.docs.length };
  }

  async countRevisionsForProject(projectId: string): Promise<number> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_REVISIONS)
      .where('projectId', '==', projectId)
      .limit(100)
      .get();
    return snap.size;
  }

  async recordProjectActivity(activity: ProjectActivityRecord): Promise<void> {
    await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_ACTIVITY)
      .doc(activity.activityId)
      .set(activity, { merge: false });
  }

  async listProjectActivity(input: {
    projectId: string;
    limit: number;
  }): Promise<ProjectActivityRecord[]> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_ACTIVITY)
      .where('projectId', '==', input.projectId)
      .orderBy('createdAt', 'desc')
      .limit(input.limit)
      .get();
    return snap.docs.map((docSnap) => docSnap.data() as ProjectActivityRecord);
  }

  async findProjectDeletionDependencies(
    projectId: string,
    ownerUid: string
  ): Promise<ProjectDependencyBlock[]> {
    const blocks: ProjectDependencyBlock[] = [];

    // 1. Check classroom submissions referencing this project
    const subSnap = await this.db
      .collection(FIRESTORE_COLLECTIONS.SUBMISSIONS)
      .where('projectId', '==', projectId)
      .limit(20)
      .get();

    for (const docSnap of subSnap.docs) {
      const data = docSnap.data() ?? {};
      const studentId = typeof data.studentId === 'string' ? data.studentId : null;
      blocks.push({
        collection: FIRESTORE_COLLECTIONS.SUBMISSIONS,
        resourceId: docSnap.id,
        ownerUid: studentId,
        belongsToAnotherUser: Boolean(studentId && studentId !== ownerUid),
        reason: 'Active classroom submission references this project and must be preserved.',
      });
    }

    // 2. Check communityProjects entry belonging to another user (shared resource safeguard)
    const commSnap = await this.db
      .collection(FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS)
      .doc(projectId)
      .get();

    if (commSnap.exists) {
      const data = commSnap.data() ?? {};
      const commOwner = typeof data.ownerId === 'string' ? data.ownerId : null;
      blocks.push({
        collection: FIRESTORE_COLLECTIONS.COMMUNITY_PROJECTS,
        resourceId: commSnap.id,
        ownerUid: commOwner,
        belongsToAnotherUser: Boolean(commOwner && commOwner !== ownerUid),
        reason: 'Published community project record references this project; unpublish before permanent deletion.',
      });
    }

    return blocks;
  }

  async getProjectDeletionJob(jobId: string): Promise<ProjectDeletionJob | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_DELETION_JOBS)
      .doc(jobId)
      .get();
    if (!snap.exists) return null;
    return snap.data() as ProjectDeletionJob;
  }

  async getLatestDeletionJobForProject(
    projectId: string
  ): Promise<ProjectDeletionJob | null> {
    const snap = await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_DELETION_JOBS)
      .where('projectId', '==', projectId)
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get();
    if (snap.empty) return null;
    return snap.docs[0].data() as ProjectDeletionJob;
  }

  async saveProjectDeletionJob(job: ProjectDeletionJob): Promise<void> {
    await this.db
      .collection(FIRESTORE_COLLECTIONS.PROJECT_DELETION_JOBS)
      .doc(job.jobId)
      .set(job, { merge: false });
  }
}

export function createProductionProjectsStore(): ProjectsDataStore | null {
  const db = getFirebaseAdminDb();
  return db ? new FirestoreProjectsDataStore(db) : null;
}
