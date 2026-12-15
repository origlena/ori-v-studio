'use client';

import { INITIAL_DEMO_PROJECTS } from '@/config/templates';
import { getFirebaseConfig } from '@/lib/firebase/config';
import { getFirebaseClientServices } from '@/lib/firebase/client';
import { firestoreListUserProjects } from '@/lib/firebase/firestore';
import { uploadProjectExportJson } from '@/lib/firebase/storage';
import type { ProjectRecord } from '@/types';

const DEMO_PROJECTS_STORAGE_KEY = 'ori_v_studio_demo_projects_v1';

function readDemoProjects(): ProjectRecord[] {
  if (typeof window === 'undefined') return INITIAL_DEMO_PROJECTS;
  try {
    const raw = window.localStorage.getItem(DEMO_PROJECTS_STORAGE_KEY);
    if (!raw) return INITIAL_DEMO_PROJECTS;
    const parsed = JSON.parse(raw) as ProjectRecord[];
    if (!Array.isArray(parsed) || parsed.length === 0) return INITIAL_DEMO_PROJECTS;
    return parsed.map((p) => ({ ...p, projectId: p.projectId || p.id }));
  } catch {
    return INITIAL_DEMO_PROJECTS;
  }
}

function writeDemoProjects(projects: ProjectRecord[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DEMO_PROJECTS_STORAGE_KEY, JSON.stringify(projects));
  } catch {
    // Ignore storage quota exceptions
  }
}

function canUseFirebaseForOwner(ownerId: string, isDemoUser?: boolean): boolean {
  if (isDemoUser || !ownerId || ownerId.startsWith('demo-')) return false;
  if (!getFirebaseConfig().isConfigured) return false;
  const services = getFirebaseClientServices();
  return Boolean(services?.auth.currentUser && services.auth.currentUser.uid === ownerId);
}

async function getFirebaseAuthHeaders(): Promise<Record<string, string>> {
  const services = getFirebaseClientServices();
  const user = services?.auth.currentUser;
  if (!user) {
    throw new Error('Authentication required: sign in with Firebase to modify projects.');
  }
  const idToken = await user.getIdToken();
  return {
    Authorization: `Bearer ${idToken}`,
    'Content-Type': 'application/json',
    'X-Requested-With': 'ori-v-studio',
  };
}

function mapApiProjectToRecord(
  apiProject: Record<string, unknown>,
  fallback: ProjectRecord
): ProjectRecord {
  const projectId = String(apiProject.projectId ?? apiProject.id ?? fallback.projectId ?? fallback.id);
  return {
    ...fallback,
    id: projectId,
    projectId,
    name: typeof apiProject.name === 'string' ? apiProject.name : fallback.name,
    description: typeof apiProject.description === 'string' ? apiProject.description : fallback.description,
    board: (apiProject.board as ProjectRecord['board']) ?? fallback.board,
    templateId: (apiProject.templateId as ProjectRecord['templateId']) ?? fallback.templateId,
    visibility: (apiProject.visibility as ProjectRecord['visibility']) ?? fallback.visibility,
    ownerId: typeof apiProject.ownerId === 'string' ? apiProject.ownerId : fallback.ownerId,
    ownerName: typeof apiProject.ownerName === 'string' ? apiProject.ownerName : fallback.ownerName,
    createdAt: typeof apiProject.createdAt === 'string' ? apiProject.createdAt : fallback.createdAt,
    updatedAt: typeof apiProject.updatedAt === 'string' ? apiProject.updatedAt : new Date().toISOString(),
    files: Array.isArray(apiProject.files) ? (apiProject.files as ProjectRecord['files']) : fallback.files,
    ...(Array.isArray(apiProject.libraries)
      ? { libraries: apiProject.libraries as ProjectRecord['libraries'] }
      : fallback.libraries
        ? { libraries: fallback.libraries }
        : {}),
    ...(typeof apiProject.mainFile === 'string'
      ? { mainFile: apiProject.mainFile }
      : fallback.mainFile
        ? { mainFile: fallback.mainFile }
        : {}),
    circuitNodes: Array.isArray(apiProject.circuitNodes)
      ? (apiProject.circuitNodes as ProjectRecord['circuitNodes'])
      : fallback.circuitNodes,
    wires: Array.isArray(apiProject.wires) ? (apiProject.wires as ProjectRecord['wires']) : fallback.wires,
    tags: Array.isArray(apiProject.tags) ? (apiProject.tags as string[]) : fallback.tags,
    isDemoData: false,
  };
}

async function parseApiErrorMessage(response: Response, fallbackMessage: string): Promise<string> {
  try {
    const data = (await response.json()) as { error?: string; code?: string };
    if (typeof data?.error === 'string' && data.error.trim()) {
      return data.error;
    }
  } catch {
    // Non-JSON response
  }
  return `${fallbackMessage} (HTTP ${response.status})`;
}

export async function fetchProjects(
  ownerId: string,
  isDemoUser = false
): Promise<{ projects: ProjectRecord[]; mode: 'firebase' | 'demo' }> {
  if (!canUseFirebaseForOwner(ownerId, isDemoUser)) {
    return { projects: readDemoProjects(), mode: 'demo' };
  }

  const projects = await firestoreListUserProjects(ownerId);
  return { projects, mode: 'firebase' };
}

/**
 * Creates a new project via the server-authoritative Phase 04 API (`POST /api/projects`).
 * Direct client Firestore writes to `/projects` are denied by security rules so lifecycle
 * state, workspace ownership, revisioning, and audit trails cannot be bypassed.
 */
export async function persistNewProject(
  project: ProjectRecord,
  existing: ProjectRecord[],
  isDemoUser = false
): Promise<{ project: ProjectRecord; mode: 'firebase' | 'demo' }> {
  const normalized: ProjectRecord = {
    ...project,
    projectId: project.projectId || project.id,
  };

  if (!canUseFirebaseForOwner(normalized.ownerId, isDemoUser)) {
    const localProject: ProjectRecord = { ...normalized, isDemoData: true };
    writeDemoProjects([localProject, ...existing]);
    return { project: localProject, mode: 'demo' };
  }

  const headers = await getFirebaseAuthHeaders();
  const createRes = await fetch('/api/projects', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: normalized.name.slice(0, 80),
      description: normalized.description.slice(0, 300),
      board: normalized.board,
      templateId: normalized.templateId,
      visibility: normalized.visibility,
      tags: normalized.tags.slice(0, 10),
    }),
  });

  if (!createRes.ok) {
    throw new Error(await parseApiErrorMessage(createRes, 'Failed to create project'));
  }

  const createPayload = (await createRes.json()) as { project: Record<string, unknown> };
  const created = mapApiProjectToRecord(createPayload.project ?? {}, normalized);

  // Sync caller-supplied files/circuit state if they differ from default template bootstrap
  if (
    normalized.files.length > 0 ||
    normalized.circuitNodes.length > 0 ||
    normalized.wires.length > 0 ||
    normalized.libraries?.length ||
    normalized.mainFile
  ) {
    const patchRes = await fetch(`/api/projects/${encodeURIComponent(created.projectId)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        files: normalized.files.slice(0, 25),
        ...(normalized.libraries ? { libraries: normalized.libraries.slice(0, 20) } : {}),
        ...(normalized.mainFile ? { mainFile: normalized.mainFile.slice(0, 96) } : {}),
        circuitNodes: normalized.circuitNodes.slice(0, 100),
        wires: normalized.wires.slice(0, 250),
      }),
    });

    if (patchRes.ok) {
      const patchPayload = (await patchRes.json()) as { project?: Record<string, unknown> };
      if (patchPayload.project) {
        return {
          project: mapApiProjectToRecord(patchPayload.project, created),
          mode: 'firebase',
        };
      }
    }
  }

  return { project: created, mode: 'firebase' };
}

/**
 * Updates an existing project via the server-authoritative Phase 04 API (`PATCH /api/projects/[id]`).
 */
export async function persistUpdatedProject(
  project: ProjectRecord,
  allProjects: ProjectRecord[],
  isDemoUser = false
): Promise<{ project: ProjectRecord; mode: 'firebase' | 'demo' }> {
  const normalized: ProjectRecord = {
    ...project,
    projectId: project.projectId || project.id,
  };

  if (!canUseFirebaseForOwner(normalized.ownerId, isDemoUser)) {
    const updatedList = allProjects.map((p) => (p.id === normalized.id ? normalized : p));
    writeDemoProjects(updatedList);
    return { project: normalized, mode: 'demo' };
  }

  const headers = await getFirebaseAuthHeaders();
  const patchRes = await fetch(`/api/projects/${encodeURIComponent(normalized.projectId)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      name: normalized.name.slice(0, 80),
      description: normalized.description.slice(0, 300),
      board: normalized.board,
      visibility: normalized.visibility,
      files: normalized.files.slice(0, 25),
      ...(normalized.libraries ? { libraries: normalized.libraries.slice(0, 20) } : {}),
      ...(normalized.mainFile ? { mainFile: normalized.mainFile.slice(0, 96) } : {}),
      circuitNodes: normalized.circuitNodes.slice(0, 100),
      wires: normalized.wires.slice(0, 250),
      tags: normalized.tags.slice(0, 10),
    }),
  });

  if (!patchRes.ok) {
    throw new Error(await parseApiErrorMessage(patchRes, 'Failed to update project'));
  }

  const patchPayload = (await patchRes.json()) as { project?: Record<string, unknown> };
  const updated = mapApiProjectToRecord(patchPayload.project ?? {}, normalized);
  return { project: updated, mode: 'firebase' };
}

/**
 * Deletes a project via the server-authoritative Phase 04/05 deletion orchestrator
 * (`DELETE /api/projects/[id]`), guaranteeing VFS, Storage, revision, and dependency cleanup.
 */
export async function removeProject(
  projectId: string,
  ownerId: string,
  allProjects: ProjectRecord[],
  isDemoUser = false
): Promise<{ mode: 'firebase' | 'demo' }> {
  if (!canUseFirebaseForOwner(ownerId, isDemoUser)) {
    writeDemoProjects(allProjects.filter((p) => p.id !== projectId));
    return { mode: 'demo' };
  }

  const headers = await getFirebaseAuthHeaders();
  const deleteRes = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
    headers,
    body: JSON.stringify({
      reason: 'Deleted by project owner from Ori V Studio',
    }),
  });

  if (!deleteRes.ok) {
    throw new Error(await parseApiErrorMessage(deleteRes, 'Failed to delete project'));
  }

  return { mode: 'firebase' };
}

export async function exportProjectSnapshotToStorage(
  project: ProjectRecord,
  isDemoUser = false
): Promise<{ downloadUrl?: string; mode: 'firebase' | 'demo'; message: string }> {
  const payload = JSON.stringify(
    {
      projectId: project.projectId || project.id,
      name: project.name,
      description: project.description,
      board: project.board,
      templateId: project.templateId,
      visibility: project.visibility,
      files: project.files,
      circuitNodes: project.circuitNodes,
      wires: project.wires,
      tags: project.tags,
      exportedAt: new Date().toISOString(),
    },
    null,
    2
  );

  if (!canUseFirebaseForOwner(project.ownerId, isDemoUser)) {
    return {
      mode: 'demo',
      message: 'Demo Mode export prepared locally. Sign in with Firebase to archive exports to Cloud Storage.',
    };
  }

  const safeSlug = project.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'project';
  const fileName = `${safeSlug}-${Date.now()}.json`;
  const downloadUrl = await uploadProjectExportJson(project.projectId || project.id, fileName, payload);

  return {
    downloadUrl,
    mode: 'firebase',
    message: `Project archive uploaded to Firebase Storage (${fileName}).`,
  };
}
