import { z } from 'zod';
import { clampPanelSize } from '@/lib/workspace-logic';
import {
  DEFAULT_PANEL_ORDER,
  DEFAULT_WORKSPACE_SETTINGS,
  MAX_LAYOUT_PAYLOAD_BYTES,
  WORKSPACE_LAYOUT_SCHEMA_VERSION,
  WORKSPACE_SETTINGS_SCHEMA_VERSION,
  createDefaultWorkspaceLayout,
  type WorkspaceLayout,
  type WorkspaceLayoutPatch,
  type WorkspacePanelId,
  type WorkspaceSettings,
  type WorkspaceSettingsPatch,
} from './types';

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

/**
 * Blocks executable / script injection patterns in persisted workspace metadata and layouts.
 */
const EXECUTABLE_CONTENT_RE =
  /<\s*\/?\s*script\b|javascript\s*:|data\s*:\s*text\/html|on(?:error|load|click|mouseover)\s*=|\beval\s*\(|\bnew\s+Function\s*\(/i;

export const PANEL_SIZE_CONSTRAINTS = {
  leftSidebarWidth: { min: 200, max: 360 },
  rightEditorWidth: { min: 280, max: 680 },
  consoleHeight: { min: 130, max: 380 },
} as const;

export const VIEWPORT_CONSTRAINTS = {
  zoomMin: 0.4,
  zoomMax: 2.2,
  panMin: -10_000,
  panMax: 10_000,
} as const;

export const IMMUTABLE_WORKSPACE_FIELDS = new Set([
  'workspaceId',
  'ownerUid',
  'ownerId',
  'permissions',
  'members',
  'collaborators',
  'role',
  'systemRole',
  'createdAt',
  'updatedAt',
  'version',
  'layoutVersion',
  'archivedAt',
  'archivedBy',
]);

export function normalizeWorkspaceText(raw: string, maxLength: number): string {
  return raw
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function normalizeWorkspaceMultiline(raw: string, maxLength: number): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLength);
}

export function containsExecutableContent(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (typeof value === 'string') {
    return EXECUTABLE_CONTENT_RE.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsExecutableContent(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (EXECUTABLE_CONTENT_RE.test(k) || containsExecutableContent(v, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

export function measurePayloadBytes(payload: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(payload), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export const workspaceIdSchema = z
  .string()
  .trim()
  .min(4, 'Invalid workspace ID.')
  .max(64, 'Invalid workspace ID.')
  .regex(/^[a-zA-Z0-9_-]+$/, 'Workspace ID contains invalid characters.');

const boardEnum = z.enum([
  'arduino-uno',
  'arduino-nano',
  'esp32-devkit',
  'rp2040-pico',
  'stm32-nucleo',
  'custom-generic',
]);

const panelIdEnum = z.enum(['components', 'canvas', 'editor', 'inspector', 'console']);

export const workspaceEditorPreferencesPatchSchema = z
  .object({
    theme: z.enum(['dark', 'light', 'system']).optional(),
    fontSize: z.number().int().min(10).max(28).optional(),
    tabSize: z.union([z.literal(2), z.literal(4)]).optional(),
    wordWrap: z.boolean().optional(),
    minimap: z.boolean().optional(),
    lineNumbers: z.boolean().optional(),
    autoSaveDelayMs: z.number().int().min(500).max(30_000).optional(),
  })
  .strict();

export const workspaceSettingsPatchSchema = z
  .object({
    defaultBoard: boardEnum.optional(),
    gridSizePx: z.number().int().min(8).max(64).optional(),
    snapToGrid: z.boolean().optional(),
    showElectricalHints: z.boolean().optional(),
    autoValidateCircuit: z.boolean().optional(),
    editor: workspaceEditorPreferencesPatchSchema.optional(),
  })
  .strict();

export const workspaceLayoutPatchSchema = z
  .object({
    activePreset: z.enum(['standard', 'code-focus', 'hardware-focus', 'compact']).optional(),
    panelVisibility: z
      .object({
        components: z.boolean().optional(),
        canvas: z.boolean().optional(),
        editor: z.boolean().optional(),
        inspector: z.boolean().optional(),
        console: z.boolean().optional(),
      })
      .strict()
      .optional(),
    panelSizes: z
      .object({
        leftSidebarWidth: z
          .number()
          .finite()
          .min(PANEL_SIZE_CONSTRAINTS.leftSidebarWidth.min)
          .max(PANEL_SIZE_CONSTRAINTS.leftSidebarWidth.max)
          .optional(),
        rightEditorWidth: z
          .number()
          .finite()
          .min(PANEL_SIZE_CONSTRAINTS.rightEditorWidth.min)
          .max(PANEL_SIZE_CONSTRAINTS.rightEditorWidth.max)
          .optional(),
        consoleHeight: z
          .number()
          .finite()
          .min(PANEL_SIZE_CONSTRAINTS.consoleHeight.min)
          .max(PANEL_SIZE_CONSTRAINTS.consoleHeight.max)
          .optional(),
      })
      .strict()
      .optional(),
    panelOrder: z
      .array(panelIdEnum)
      .min(1)
      .max(5)
      .refine((arr) => new Set(arr).size === arr.length, {
        message: 'panelOrder must not contain duplicate panel IDs.',
      })
      .optional(),
    editorLayout: z
      .object({
        splitDirection: z.enum(['horizontal', 'vertical']).optional(),
        showTabs: z.boolean().optional(),
        bottomPanelTab: z
          .enum(['build', 'diagnostics', 'history', 'validation', 'netlist', 'console', 'terminal'])
          .optional(),
        mobileTab: z.enum(['circuit', 'code', 'components', 'inspect', 'console']).optional(),
      })
      .strict()
      .optional(),
    viewport: z
      .object({
        zoom: z
          .number()
          .finite()
          .min(VIEWPORT_CONSTRAINTS.zoomMin)
          .max(VIEWPORT_CONSTRAINTS.zoomMax)
          .optional(),
        panX: z
          .number()
          .finite()
          .min(VIEWPORT_CONSTRAINTS.panMin)
          .max(VIEWPORT_CONSTRAINTS.panMax)
          .optional(),
        panY: z
          .number()
          .finite()
          .min(VIEWPORT_CONSTRAINTS.panMin)
          .max(VIEWPORT_CONSTRAINTS.panMax)
          .optional(),
        showGrid: z.boolean().optional(),
      })
      .strict()
      .optional(),
    expectedLayoutVersion: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();

export const createWorkspaceSchema = z
  .object({
    name: z
      .string()
      .transform((v) => normalizeWorkspaceText(v, 80))
      .pipe(z.string().min(2, 'Workspace name must be at least 2 characters.').max(80)),
    description: z
      .string()
      .transform((v) => normalizeWorkspaceMultiline(v, 300))
      .pipe(z.string().max(300, 'Description cannot exceed 300 characters.'))
      .optional()
      .default(''),
    settings: workspaceSettingsPatchSchema.optional(),
    layout: workspaceLayoutPatchSchema.omit({ expectedLayoutVersion: true }).optional(),
  })
  .strict();

export const updateWorkspaceSchema = z
  .object({
    name: z
      .string()
      .transform((v) => normalizeWorkspaceText(v, 80))
      .pipe(z.string().min(2, 'Workspace name must be at least 2 characters.').max(80))
      .optional(),
    description: z
      .string()
      .transform((v) => normalizeWorkspaceMultiline(v, 300))
      .pipe(z.string().max(300, 'Description cannot exceed 300 characters.'))
      .optional(),
    workspaceStatus: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
    settings: workspaceSettingsPatchSchema.optional(),
    expectedVersion: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.name !== undefined ||
      data.description !== undefined ||
      data.workspaceStatus !== undefined ||
      data.settings !== undefined,
    { message: 'Provide at least one updatable workspace field.' }
  );

export const listWorkspacesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(128).optional(),
  status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
  includeArchived: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .optional()
    .transform((v) => v === true || v === 'true'),
  search: z
    .string()
    .transform((v) => normalizeWorkspaceText(v, 80))
    .optional(),
});

export const deleteWorkspaceRequestSchema = z
  .object({
    reason: z
      .string()
      .transform((v) => normalizeWorkspaceText(v, 240))
      .pipe(z.string().max(240))
      .optional()
      .default('Owner-requested workspace deletion'),
    retryJobId: z
      .string()
      .trim()
      .regex(/^wsdel_[a-zA-Z0-9_-]{8,64}$/, 'Invalid workspace deletion job ID format.')
      .optional(),
  })
  .strict();

/**
 * Backward-compatible workspace settings merger & migrator.
 * Normalizes legacy/partial settings objects onto the canonical schema version.
 */
export function migrateAndMergeWorkspaceSettings(
  existing: Partial<WorkspaceSettings> | undefined,
  patch?: WorkspaceSettingsPatch
): WorkspaceSettings {
  const baseEditor: Partial<WorkspaceSettings['editor']> = existing?.editor ?? {};
  const patchEditor: Partial<WorkspaceSettings['editor']> = patch?.editor ?? {};

  return {
    schemaVersion: WORKSPACE_SETTINGS_SCHEMA_VERSION,
    defaultBoard:
      patch?.defaultBoard ?? existing?.defaultBoard ?? DEFAULT_WORKSPACE_SETTINGS.defaultBoard,
    gridSizePx: Math.max(
      8,
      Math.min(
        64,
        Math.round(
          patch?.gridSizePx ?? existing?.gridSizePx ?? DEFAULT_WORKSPACE_SETTINGS.gridSizePx
        )
      )
    ),
    snapToGrid: patch?.snapToGrid ?? existing?.snapToGrid ?? DEFAULT_WORKSPACE_SETTINGS.snapToGrid,
    showElectricalHints:
      patch?.showElectricalHints ??
      existing?.showElectricalHints ??
      DEFAULT_WORKSPACE_SETTINGS.showElectricalHints,
    autoValidateCircuit:
      patch?.autoValidateCircuit ??
      existing?.autoValidateCircuit ??
      DEFAULT_WORKSPACE_SETTINGS.autoValidateCircuit,
    editor: {
      theme: patchEditor.theme ?? baseEditor.theme ?? DEFAULT_WORKSPACE_SETTINGS.editor.theme,
      fontSize: Math.max(
        10,
        Math.min(
          28,
          Math.round(
            patchEditor.fontSize ?? baseEditor.fontSize ?? DEFAULT_WORKSPACE_SETTINGS.editor.fontSize
          )
        )
      ),
      tabSize:
        patchEditor.tabSize === 4 || patchEditor.tabSize === 2
          ? patchEditor.tabSize
          : baseEditor.tabSize === 4 || baseEditor.tabSize === 2
            ? baseEditor.tabSize
            : DEFAULT_WORKSPACE_SETTINGS.editor.tabSize,
      wordWrap:
        patchEditor.wordWrap ?? baseEditor.wordWrap ?? DEFAULT_WORKSPACE_SETTINGS.editor.wordWrap,
      minimap:
        patchEditor.minimap ?? baseEditor.minimap ?? DEFAULT_WORKSPACE_SETTINGS.editor.minimap,
      lineNumbers:
        patchEditor.lineNumbers ??
        baseEditor.lineNumbers ??
        DEFAULT_WORKSPACE_SETTINGS.editor.lineNumbers,
      autoSaveDelayMs: Math.max(
        500,
        Math.min(
          30_000,
          Math.round(
            patchEditor.autoSaveDelayMs ??
              baseEditor.autoSaveDelayMs ??
              DEFAULT_WORKSPACE_SETTINGS.editor.autoSaveDelayMs
          )
        )
      ),
    },
  };
}

/**
 * Backward-compatible layout merger & sanitizer.
 * Reuses `clampPanelSize` from `@/lib/workspace-logic` so server-persisted panel dimensions
 * enforce the exact same Studio constraints as client resizing.
 */
export function migrateAndMergeWorkspaceLayout(
  existing: Partial<WorkspaceLayout> | undefined,
  patch: WorkspaceLayoutPatch | undefined,
  nowIso: string,
  incrementVersion = false
): WorkspaceLayout {
  const defaults = createDefaultWorkspaceLayout(nowIso);
  const baseVis = existing?.panelVisibility ?? defaults.panelVisibility;
  const baseSizes = existing?.panelSizes ?? defaults.panelSizes;
  const baseEditor = existing?.editorLayout ?? defaults.editorLayout;
  const baseViewport = existing?.viewport ?? defaults.viewport;

  const rawZoom = patch?.viewport?.zoom ?? baseViewport.zoom ?? defaults.viewport.zoom;
  const clampedZoom = Math.max(
    VIEWPORT_CONSTRAINTS.zoomMin,
    Math.min(VIEWPORT_CONSTRAINTS.zoomMax, Number(Number(rawZoom).toFixed(2)))
  );

  const clampPan = (val: number) =>
    Math.max(VIEWPORT_CONSTRAINTS.panMin, Math.min(VIEWPORT_CONSTRAINTS.panMax, Math.round(val)));

  const rawOrder = patch?.panelOrder ?? existing?.panelOrder ?? DEFAULT_PANEL_ORDER;
  const normalizedOrder: WorkspacePanelId[] = [];
  for (const panelId of rawOrder) {
    if (
      DEFAULT_PANEL_ORDER.includes(panelId) &&
      !normalizedOrder.includes(panelId)
    ) {
      normalizedOrder.push(panelId);
    }
  }
  const finalOrder =
    normalizedOrder.length > 0 ? normalizedOrder : [...DEFAULT_PANEL_ORDER];

  const baseVersion =
    typeof existing?.layoutVersion === 'number' &&
    Number.isInteger(existing.layoutVersion) &&
    existing.layoutVersion >= 1
      ? existing.layoutVersion
      : 1;

  return {
    schemaVersion: WORKSPACE_LAYOUT_SCHEMA_VERSION,
    layoutVersion: incrementVersion ? baseVersion + 1 : baseVersion,
    activePreset: patch?.activePreset ?? existing?.activePreset ?? defaults.activePreset,
    panelVisibility: {
      components: patch?.panelVisibility?.components ?? baseVis.components ?? true,
      canvas: patch?.panelVisibility?.canvas ?? baseVis.canvas ?? true,
      editor: patch?.panelVisibility?.editor ?? baseVis.editor ?? true,
      inspector: patch?.panelVisibility?.inspector ?? baseVis.inspector ?? true,
      console: patch?.panelVisibility?.console ?? baseVis.console ?? true,
    },
    panelSizes: {
      leftSidebarWidth: clampPanelSize(
        patch?.panelSizes?.leftSidebarWidth ?? baseSizes.leftSidebarWidth,
        PANEL_SIZE_CONSTRAINTS.leftSidebarWidth
      ),
      rightEditorWidth: clampPanelSize(
        patch?.panelSizes?.rightEditorWidth ?? baseSizes.rightEditorWidth,
        PANEL_SIZE_CONSTRAINTS.rightEditorWidth
      ),
      consoleHeight: clampPanelSize(
        patch?.panelSizes?.consoleHeight ?? baseSizes.consoleHeight,
        PANEL_SIZE_CONSTRAINTS.consoleHeight
      ),
    },
    panelOrder: finalOrder,
    editorLayout: {
      splitDirection:
        patch?.editorLayout?.splitDirection ??
        baseEditor.splitDirection ??
        defaults.editorLayout.splitDirection,
      showTabs: patch?.editorLayout?.showTabs ?? baseEditor.showTabs ?? true,
      bottomPanelTab:
        patch?.editorLayout?.bottomPanelTab ??
        baseEditor.bottomPanelTab ??
        defaults.editorLayout.bottomPanelTab,
      mobileTab:
        patch?.editorLayout?.mobileTab ?? baseEditor.mobileTab ?? defaults.editorLayout.mobileTab,
    },
    viewport: {
      zoom: clampedZoom,
      panX: clampPan(patch?.viewport?.panX ?? baseViewport.panX ?? defaults.viewport.panX),
      panY: clampPan(patch?.viewport?.panY ?? baseViewport.panY ?? defaults.viewport.panY),
      showGrid: patch?.viewport?.showGrid ?? baseViewport.showGrid ?? true,
    },
    updatedAt: nowIso,
  };
}

export function validateLayoutPayloadSafety(rawPayload: unknown):
  | { ok: true }
  | { ok: false; code: 'LAYOUT_PAYLOAD_TOO_LARGE' | 'UNSAFE_LAYOUT_CONTENT'; error: string } {
  const bytes = measurePayloadBytes(rawPayload);
  if (bytes > MAX_LAYOUT_PAYLOAD_BYTES) {
    return {
      ok: false,
      code: 'LAYOUT_PAYLOAD_TOO_LARGE',
      error: `Layout payload exceeds maximum allowed size of ${MAX_LAYOUT_PAYLOAD_BYTES} bytes.`,
    };
  }
  if (containsExecutableContent(rawPayload)) {
    return {
      ok: false,
      code: 'UNSAFE_LAYOUT_CONTENT',
      error: 'Layout payload contains disallowed executable or script-like content.',
    };
  }
  return { ok: true };
}
