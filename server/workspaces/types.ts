import type { SystemRole } from '@/server/users/types';

export type WorkspaceStatus = 'ACTIVE' | 'ARCHIVED' | 'PENDING_DELETION' | 'DELETED';

/**
 * Server-authoritative workspace permission levels.
 *
 * NOTE: Multi-user workspace sharing / collaborator invitations are NOT part of
 * the current Phase 03 product architecture. In Phase 03:
 * - Workspace owners receive `OWNER`.
 * - Global `ADMIN` / `SUPER_ADMIN` accounts (from Phase 02) receive read-only
 *   administrative `READ` inspection access to non-owned workspaces.
 * - `EDIT` is modeled and enforced in the permission capability matrix for
 *   forward-compatible server-side authorization checks without exposing fake sharing.
 */
export type WorkspacePermission = 'OWNER' | 'EDIT' | 'READ';

export type WorkspacePanelId =
  | 'components'
  | 'canvas'
  | 'editor'
  | 'inspector'
  | 'console';

export type WorkspaceLayoutPreset = 'standard' | 'code-focus' | 'hardware-focus' | 'compact';

export type WorkspaceBottomTab =
  | 'build'
  | 'diagnostics'
  | 'history'
  | 'validation'
  | 'netlist'
  | 'console'
  | 'terminal';

export type WorkspaceMobileTab = 'circuit' | 'code' | 'components' | 'inspect' | 'console';

export interface WorkspaceEditorPreferences {
  theme: 'dark' | 'light' | 'system';
  fontSize: number;
  tabSize: 2 | 4;
  wordWrap: boolean;
  minimap: boolean;
  lineNumbers: boolean;
  autoSaveDelayMs: number;
}

export interface WorkspaceSettings {
  schemaVersion: number;
  defaultBoard:
    | 'arduino-uno'
    | 'arduino-nano'
    | 'esp32-devkit'
    | 'rp2040-pico'
    | 'stm32-nucleo'
    | 'custom-generic';
  gridSizePx: number;
  snapToGrid: boolean;
  showElectricalHints: boolean;
  autoValidateCircuit: boolean;
  editor: WorkspaceEditorPreferences;
}

export interface WorkspacePanelVisibility {
  components: boolean;
  canvas: boolean;
  editor: boolean;
  inspector: boolean;
  console: boolean;
}

export interface WorkspacePanelSizes {
  leftSidebarWidth: number;
  rightEditorWidth: number;
  consoleHeight: number;
}

export interface WorkspaceViewportState {
  zoom: number;
  panX: number;
  panY: number;
  showGrid: boolean;
}

export interface WorkspaceLayout {
  schemaVersion: number;
  layoutVersion: number;
  activePreset: WorkspaceLayoutPreset;
  panelVisibility: WorkspacePanelVisibility;
  panelSizes: WorkspacePanelSizes;
  panelOrder: WorkspacePanelId[];
  editorLayout: {
    splitDirection: 'horizontal' | 'vertical';
    showTabs: boolean;
    bottomPanelTab: WorkspaceBottomTab;
    mobileTab: WorkspaceMobileTab;
  };
  viewport: WorkspaceViewportState;
  updatedAt: string;
}

export interface WorkspaceDocument {
  workspaceId: string;
  ownerUid: string;
  name: string;
  description: string;
  workspaceStatus: WorkspaceStatus;
  settings: WorkspaceSettings;
  layout: WorkspaceLayout;
  version: number;
  archivedAt: string | null;
  archivedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSummary {
  workspaceId: string;
  ownerUid: string;
  name: string;
  description: string;
  workspaceStatus: WorkspaceStatus;
  version: number;
  layoutVersion: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspacePaginatedResponse<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  count: number;
}

export interface WorkspaceActor {
  uid: string;
  email: string | null;
  systemRole: SystemRole;
  accountStatus: 'ACTIVE' | 'SUSPENDED' | 'PENDING_DELETION' | 'DELETED';
  /**
   * Optional server-resolved explicit grant for permission matrix enforcement
   * (used only by trusted server callers/tests; never sourced from client payloads).
   */
  explicitGrants?: Record<string, WorkspacePermission>;
}

export interface WorkspaceDependencyBlock {
  collection: string;
  resourceId: string;
  ownerUid: string | null;
  reason: string;
  belongsToAnotherUser: boolean;
}

export type WorkspaceDeletionStatus =
  | 'IN_PROGRESS'
  | 'BLOCKED'
  | 'PARTIAL_FAILURE'
  | 'COMPLETED';

export type WorkspaceDeletionStepName =
  | 'preflight_dependency_check'
  | 'mark_pending_deletion'
  | 'delete_workspace_document'
  | 'verify_workspace_removed';

export interface WorkspaceDeletionJob {
  jobId: string;
  workspaceId: string;
  ownerUid: string;
  requestedByUid: string;
  status: WorkspaceDeletionStatus;
  reason: string;
  attempts: number;
  completedSteps: WorkspaceDeletionStepName[];
  failedSteps: Array<{
    step: WorkspaceDeletionStepName;
    message: string;
    failedAt: string;
  }>;
  blockedDependencies: WorkspaceDependencyBlock[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface WorkspaceSettingsPatch {
  defaultBoard?: WorkspaceSettings['defaultBoard'];
  gridSizePx?: number;
  snapToGrid?: boolean;
  showElectricalHints?: boolean;
  autoValidateCircuit?: boolean;
  editor?: Partial<WorkspaceEditorPreferences>;
}

export interface WorkspaceUpdatePatch {
  name?: string;
  description?: string;
  workspaceStatus?: 'ACTIVE' | 'ARCHIVED';
  settings?: WorkspaceSettingsPatch;
}

export interface WorkspaceLayoutPatch {
  activePreset?: WorkspaceLayoutPreset;
  panelVisibility?: Partial<WorkspacePanelVisibility>;
  panelSizes?: Partial<WorkspacePanelSizes>;
  panelOrder?: WorkspacePanelId[];
  editorLayout?: Partial<WorkspaceLayout['editorLayout']>;
  viewport?: Partial<WorkspaceViewportState>;
}

export const WORKSPACE_SETTINGS_SCHEMA_VERSION = 1;
export const WORKSPACE_LAYOUT_SCHEMA_VERSION = 1;
export const MAX_LAYOUT_PAYLOAD_BYTES = 16 * 1024; // 16 KiB hard ceiling

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  schemaVersion: WORKSPACE_SETTINGS_SCHEMA_VERSION,
  defaultBoard: 'arduino-uno',
  gridSizePx: 24,
  snapToGrid: true,
  showElectricalHints: true,
  autoValidateCircuit: true,
  editor: {
    theme: 'dark',
    fontSize: 14,
    tabSize: 2,
    wordWrap: false,
    minimap: false,
    lineNumbers: true,
    autoSaveDelayMs: 1500,
  },
};

export const DEFAULT_PANEL_ORDER: WorkspacePanelId[] = [
  'components',
  'canvas',
  'editor',
  'inspector',
  'console',
];

export function createDefaultWorkspaceLayout(nowIso: string): WorkspaceLayout {
  return {
    schemaVersion: WORKSPACE_LAYOUT_SCHEMA_VERSION,
    layoutVersion: 1,
    activePreset: 'standard',
    panelVisibility: {
      components: true,
      canvas: true,
      editor: true,
      inspector: true,
      console: true,
    },
    panelSizes: {
      leftSidebarWidth: 264,
      rightEditorWidth: 420,
      consoleHeight: 204,
    },
    panelOrder: [...DEFAULT_PANEL_ORDER],
    editorLayout: {
      splitDirection: 'horizontal',
      showTabs: true,
      bottomPanelTab: 'validation',
      mobileTab: 'circuit',
    },
    viewport: {
      zoom: 0.9,
      panX: 24,
      panY: 24,
      showGrid: true,
    },
    updatedAt: nowIso,
  };
}

export interface WorkspacesDataStore {
  createWorkspace(input: {
    workspaceId: string;
    ownerUid: string;
    name: string;
    description: string;
    settings: WorkspaceSettings;
    layout: WorkspaceLayout;
  }): Promise<WorkspaceDocument>;

  getWorkspaceById(workspaceId: string): Promise<WorkspaceDocument | null>;

  listWorkspacesByOwner(input: {
    ownerUid: string;
    limit: number;
    cursor?: string;
    status?: WorkspaceStatus;
    search?: string;
    includeArchived?: boolean;
  }): Promise<WorkspacePaginatedResponse<WorkspaceSummary>>;

  updateWorkspaceTransactional(input: {
    workspaceId: string;
    patch: WorkspaceUpdatePatch;
    actorUid: string;
    expectedVersion?: number;
  }): Promise<
    | { ok: true; workspace: WorkspaceDocument; changedFields: string[] }
    | {
        ok: false;
        code: 'NOT_FOUND' | 'VERSION_CONFLICT' | 'INVALID_STATE';
        currentVersion?: number;
        message: string;
      }
  >;

  updateWorkspaceLayoutTransactional(input: {
    workspaceId: string;
    layoutPatch: WorkspaceLayoutPatch;
    expectedLayoutVersion?: number;
  }): Promise<
    | { ok: true; layout: WorkspaceLayout; workspaceVersion: number }
    | {
        ok: false;
        code: 'NOT_FOUND' | 'LAYOUT_VERSION_CONFLICT' | 'WORKSPACE_NOT_ACTIVE';
        currentLayoutVersion?: number;
        message: string;
      }
  >;

  archiveWorkspaceTransactional(input: {
    workspaceId: string;
    actorUid: string;
  }): Promise<
    | { ok: true; workspace: WorkspaceDocument; alreadyArchived: boolean }
    | { ok: false; code: 'NOT_FOUND' | 'INVALID_STATE'; message: string }
  >;

  restoreWorkspaceTransactional(input: {
    workspaceId: string;
    actorUid: string;
  }): Promise<
    | { ok: true; workspace: WorkspaceDocument; alreadyActive: boolean }
    | { ok: false; code: 'NOT_FOUND' | 'INVALID_STATE'; message: string }
  >;

  markWorkspacePendingDeletionTransactional(input: {
    workspaceId: string;
    actorUid: string;
  }): Promise<
    | { ok: true; workspace: WorkspaceDocument }
    | { ok: false; code: 'NOT_FOUND'; message: string }
  >;

  findWorkspaceProjectDependencies(
    workspaceId: string,
    workspaceOwnerUid: string
  ): Promise<WorkspaceDependencyBlock[]>;

  deleteWorkspaceDocument(workspaceId: string): Promise<boolean>;

  getWorkspaceDeletionJob(jobId: string): Promise<WorkspaceDeletionJob | null>;
  getLatestDeletionJobForWorkspace(workspaceId: string): Promise<WorkspaceDeletionJob | null>;
  saveWorkspaceDeletionJob(job: WorkspaceDeletionJob): Promise<void>;
}
