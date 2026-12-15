'use client';

import { create } from 'zustand';
import { getTemplateById, INITIAL_DEMO_PROJECTS } from '@/config/templates';
import {
  fetchProjects,
  persistNewProject,
  persistUpdatedProject,
  removeProject,
} from '@/services/projects.service';
import {
  CommunityProject,
  ProjectRecord,
  ProjectTemplateId,
  ProjectVisibility,
  TargetBoard,
} from '@/types';
import type { ImportedProjectJson } from '@/lib/validation';

export interface CreateProjectParams {
  name: string;
  description?: string;
  board: TargetBoard;
  templateId: ProjectTemplateId;
  visibility?: ProjectVisibility;
  ownerId?: string;
  ownerName?: string;
}

interface ProjectsState {
  projects: ProjectRecord[];
  isLoading: boolean;
  isHydrated: boolean;
  loadedForOwnerId: string | null;
  error: string | null;
  storageMode: 'firebase' | 'demo';
  loadProjects: (ownerId: string, isDemoUser?: boolean) => Promise<void>;
  createProject: (params: CreateProjectParams) => Promise<ProjectRecord>;
  importProject: (
    data: ImportedProjectJson,
    ownerId: string,
    ownerName: string
  ) => Promise<ProjectRecord>;
  cloneCommunityProject: (
    communityProject: CommunityProject,
    ownerId: string,
    ownerName: string
  ) => Promise<ProjectRecord>;
  saveProject: (project: ProjectRecord) => Promise<ProjectRecord>;
  deleteProject: (projectId: string) => Promise<void>;
  getProjectById: (projectId: string) => ProjectRecord | undefined;
}

function generateLocalId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export const useProjectsStore = create<ProjectsState>((set, get) => ({
  projects: INITIAL_DEMO_PROJECTS,
  isLoading: false,
  isHydrated: false,
  loadedForOwnerId: null,
  error: null,
  storageMode: 'demo',

  loadProjects: async (ownerId, isDemoUser = ownerId.startsWith('demo-')) => {
    set({ isLoading: true, error: null });
    try {
      const { projects, mode } = await fetchProjects(ownerId, isDemoUser);
      set({
        projects,
        storageMode: mode,
        isLoading: false,
        isHydrated: true,
        loadedForOwnerId: ownerId,
      });
    } catch (err) {
      set({
        isLoading: false,
        isHydrated: true,
        loadedForOwnerId: ownerId,
        error: err instanceof Error ? err.message : 'Failed to load projects.',
      });
    }
  },

  createProject: async (params) => {
    const template = getTemplateById(params.templateId);
    const now = new Date().toISOString();
    const ownerId = params.ownerId || 'demo-user-01';
    const ownerName = params.ownerName || 'Alex Mercer';
    const isDemo = ownerId.startsWith('demo-');
    const newId = generateLocalId('proj');

    const draft: ProjectRecord = {
      id: newId,
      projectId: newId,
      name: params.name,
      description: params.description || template.subtitle,
      board: params.board,
      templateId: params.templateId,
      visibility: params.visibility ?? ProjectVisibility.PRIVATE,
      ownerId,
      ownerName,
      createdAt: now,
      updatedAt: now,
      files: [
        {
          id: generateLocalId('file'),
          name: template.defaultFileName,
          language: template.language,
          content: template.starterCode,
        },
        {
          id: generateLocalId('file'),
          name: 'ori-project.json',
          language: 'json',
          content: JSON.stringify(
            {
              project: params.name,
              board: params.board,
              template: params.templateId,
              milestone: 'sprint-01',
            },
            null,
            2
          ),
        },
      ],
      circuitNodes: template.defaultNodes.map((node) => ({ ...node })),
      wires: template.defaultWires.map((wire) => ({ ...wire })),
      tags: [...template.tags],
      isDemoData: isDemo,
    };

    const { project, mode } = await persistNewProject(draft, get().projects, isDemo);
    set((state) => ({
      projects: [project, ...state.projects],
      storageMode: mode,
    }));
    return project;
  },

  importProject: async (data, ownerId, ownerName) => {
    const now = new Date().toISOString();
    const isDemo = ownerId.startsWith('demo-');
    const newId = generateLocalId('imp');

    const draft: ProjectRecord = {
      id: newId,
      projectId: newId,
      name: data.name,
      description: data.description || 'Imported project archive',
      board: data.board,
      templateId: ProjectTemplateId.IMPORT,
      visibility: ProjectVisibility.PRIVATE,
      ownerId,
      ownerName,
      createdAt: now,
      updatedAt: now,
      files: data.files.map((file, idx) => ({
        id: generateLocalId(`impfile-${idx}`),
        name: file.name,
        language: file.language,
        content: file.content,
      })),
      circuitNodes: getTemplateById(ProjectTemplateId.BLANK).defaultNodes,
      wires: [],
      tags: data.tags.length > 0 ? data.tags : ['Imported'],
      isDemoData: isDemo,
    };

    const { project, mode } = await persistNewProject(draft, get().projects, isDemo);
    set((state) => ({
      projects: [project, ...state.projects],
      storageMode: mode,
    }));
    return project;
  },

  cloneCommunityProject: async (communityProject, ownerId, ownerName) => {
    const now = new Date().toISOString();
    const isDemo = ownerId.startsWith('demo-');
    const newId = generateLocalId('fork');

    const draft: ProjectRecord = {
      id: newId,
      projectId: newId,
      name: `${communityProject.title} (Copy)`,
      description: communityProject.description,
      board: communityProject.board,
      templateId: communityProject.templateId,
      visibility: ProjectVisibility.PRIVATE,
      ownerId,
      ownerName,
      createdAt: now,
      updatedAt: now,
      files: [
        {
          id: generateLocalId('file'),
          name: 'main.cpp',
          language: 'cpp',
          content: communityProject.starterCode,
        },
      ],
      circuitNodes: communityProject.defaultNodes.map((n) => ({ ...n })),
      wires: [],
      tags: [communityProject.category, 'Cloned'],
      isDemoData: isDemo,
    };

    const { project, mode } = await persistNewProject(draft, get().projects, isDemo);
    set((state) => ({
      projects: [project, ...state.projects],
      storageMode: mode,
    }));
    return project;
  },

  saveProject: async (project) => {
    const isDemo = project.isDemoData || project.ownerId.startsWith('demo-');
    const stamped: ProjectRecord = {
      ...project,
      projectId: project.projectId || project.id,
      updatedAt: new Date().toISOString(),
    };
    const { project: updated, mode } = await persistUpdatedProject(
      stamped,
      get().projects,
      isDemo
    );
    set((state) => ({
      projects: state.projects.map((p) => (p.id === updated.id ? updated : p)),
      storageMode: mode,
    }));
    return updated;
  },

  deleteProject: async (projectId) => {
    const existing = get().projects.find((p) => p.id === projectId);
    const ownerId = existing?.ownerId ?? 'demo-user-01';
    const isDemo = existing?.isDemoData ?? ownerId.startsWith('demo-');
    await removeProject(projectId, ownerId, get().projects, isDemo);
    set((state) => ({
      projects: state.projects.filter((p) => p.id !== projectId),
    }));
  },

  getProjectById: (projectId) => get().projects.find((p) => p.id === projectId),
}));
