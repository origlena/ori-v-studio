import { z } from 'zod';
import {
  EDITOR_LIMITS,
  IMMUTABLE_EDITOR_FIELDS,
  type EditorLanguageId,
} from './types';

export const projectIdSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_-]{4,64}$/, 'Invalid project ID format.');

export const fileIdSchema = z
  .string()
  .trim()
  .regex(/^file_[a-f0-9]{16}$/, 'Invalid fileId format.');

export const EDITOR_LANGUAGE_IDS: readonly [EditorLanguageId, ...EditorLanguageId[]] = [
  'typescript',
  'tsx',
  'javascript',
  'jsx',
  'json',
  'css',
  'html',
  'markdown',
  'cpp',
  'c',
  'arduino',
  'python',
  'yaml',
  'plaintext',
];

export const editorLanguageIdSchema = z.enum(EDITOR_LANGUAGE_IDS);

export const editorPositionSchema = z
  .object({
    line: z.number().int().min(1).max(1_000_000),
    column: z.number().int().min(1).max(1_000_000),
  })
  .strict();

export const editorRangeSchema = z
  .object({
    start: editorPositionSchema,
    end: editorPositionSchema,
  })
  .strict()
  .refine(
    (r) =>
      r.start.line < r.end.line ||
      (r.start.line === r.end.line && r.start.column <= r.end.column),
    {
      message: 'Range end must be greater than or equal to range start.',
    }
  );

export const textEditInputSchema = z
  .object({
    range: editorRangeSchema,
    text: z.string().max(EDITOR_LIMITS.MAX_BUFFER_BYTES),
  })
  .strict();

export const openDocumentRequestSchema = z
  .object({
    fileId: fileIdSchema,
    forceReload: z.boolean().optional(),
    languageId: editorLanguageIdSchema.optional(),
  })
  .strict();

export const closeDocumentRequestSchema = z
  .object({
    force: z.boolean().optional(),
  })
  .strict();

export const applyEditsRequestSchema = z
  .object({
    edits: z
      .array(textEditInputSchema)
      .min(1, 'At least one text edit is required.')
      .max(EDITOR_LIMITS.MAX_EDITS_PER_BATCH),
    expectedBufferRevision: z.number().int().min(1).optional(),
    label: z.string().trim().min(1).max(80).optional(),
    cursorBefore: editorPositionSchema.nullable().optional(),
    cursorAfter: editorPositionSchema.nullable().optional(),
    preventMerge: z.boolean().optional(),
  })
  .strict();

export const undoRedoRequestSchema = z
  .object({
    steps: z.number().int().min(1).max(50).optional(),
    expectedBufferRevision: z.number().int().min(1).optional(),
  })
  .strict();

export const saveDocumentRequestSchema = z
  .object({
    expectedBufferRevision: z.number().int().min(1).optional(),
    expectedVfsVersion: z.number().int().min(1).optional(),
    expectedProjectVersion: z.number().int().min(1).optional(),
    persistToProject: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
    recoveryJobId: z
      .string()
      .trim()
      .regex(/^pjob_[a-f0-9]{16}$/, 'Invalid recoveryJobId format.')
      .optional(),
    commitMessage: z.string().trim().max(240).optional(),
  })
  .strict();

export const checkpointBufferRequestSchema = z
  .object({
    expectedBufferRevision: z.number().int().min(1).optional(),
    reason: z
      .enum(['manual', 'interval', 'before_unload', 'autosave_fallback'])
      .optional(),
    ttlMs: z
      .number()
      .int()
      .min(1_000)
      .max(7 * 24 * 60 * 60 * 1000)
      .optional(),
  })
  .strict();

export const recoverCheckpointRequestSchema = z
  .object({
    recoveryId: z.string().trim().min(4).max(128).optional(),
    loadAsConflictedBuffer: z.boolean().optional(),
  })
  .strict();

export const completionRequestSchema = z
  .object({
    fileId: fileIdSchema,
    position: editorPositionSchema,
    triggerCharacter: z.string().min(1).max(4).optional(),
    limit: z.number().int().min(1).max(EDITOR_LIMITS.MAX_COMPLETION_ITEMS).optional(),
  })
  .strict();

export const positionLookupRequestSchema = z
  .object({
    fileId: fileIdSchema,
    position: editorPositionSchema,
    includeDeclaration: z.boolean().optional(),
  })
  .strict();

export const symbolsRequestSchema = z
  .object({
    fileId: fileIdSchema.optional(),
    scope: z.enum(['document', 'workspace', 'both']).optional(),
    query: z.string().max(120).optional(),
  })
  .strict();

export const diagnosticsRequestSchema = z
  .object({
    fileId: fileIdSchema.optional(),
    includeWorkspaceFiles: z.boolean().optional(),
  })
  .strict();

export const formattingOptionsPatchSchema = z
  .object({
    tabSize: z.number().int().min(1).max(8).optional(),
    insertSpaces: z.boolean().optional(),
    trimTrailingWhitespace: z.boolean().optional(),
    insertFinalNewline: z.boolean().optional(),
  })
  .strict();

export const formatDocumentRequestSchema = z
  .object({
    fileId: fileIdSchema,
    range: editorRangeSchema.optional(),
    applyToBuffer: z.boolean().optional(),
    expectedBufferRevision: z.number().int().min(1).optional(),
    options: formattingOptionsPatchSchema.optional(),
  })
  .strict();

export const codeActionsRequestSchema = z
  .object({
    fileId: fileIdSchema,
    range: editorRangeSchema,
    applyActionId: z.string().trim().min(1).max(128).optional(),
    expectedBufferRevision: z.number().int().min(1).optional(),
  })
  .strict();

export const editorPerFileViewStateSchema = z
  .object({
    cursor: editorPositionSchema,
    selection: editorRangeSchema.nullable().optional(),
    scrollTop: z.number().min(0).max(10_000_000),
    scrollLeft: z.number().min(0).max(10_000_000),
    collapsedFoldStarts: z.array(z.number().int().min(1)).max(500).optional(),
  })
  .strict();

export const editorOpenTabSchema = z
  .object({
    fileId: fileIdSchema,
    virtualPath: z.string().trim().min(1).max(512),
    pinned: z.boolean().optional(),
    order: z.number().int().min(0).max(100),
  })
  .strict();

export const editorSplitLayoutSchema = z
  .object({
    mode: z.enum(['single', 'horizontal', 'vertical']),
    secondaryFileId: fileIdSchema.nullable(),
    splitRatio: z.number().min(0.1).max(0.9),
  })
  .strict();

export const editorPreferencesPatchSchema = z
  .object({
    tabSize: z.number().int().min(1).max(8).optional(),
    insertSpaces: z.boolean().optional(),
    wordWrap: z.enum(['off', 'on', 'wordWrapColumn', 'bounded']).optional(),
    fontSize: z.number().int().min(10).max(32).optional(),
    minimap: z.boolean().optional(),
    formatOnSave: z.boolean().optional(),
    autoCloseBrackets: z.boolean().optional(),
    lineNumbers: z.enum(['on', 'off', 'relative']).optional(),
  })
  .strict();

export const updateEditorSessionRequestSchema = z
  .object({
    activeFileId: fileIdSchema.nullable().optional(),
    openTabs: z
      .array(editorOpenTabSchema)
      .max(EDITOR_LIMITS.MAX_OPEN_TABS)
      .optional(),
    perFileViewStates: z
      .record(fileIdSchema, editorPerFileViewStateSchema)
      .optional(),
    splitLayout: editorSplitLayoutSchema.optional(),
    preferences: editorPreferencesPatchSchema.optional(),
    expectedVersion: z.number().int().min(0).optional(),
  })
  .strict();

export function findImmutableEditorFields(rawBody: unknown): string[] {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return [];
  }
  const obj = rawBody as Record<string, unknown>;
  const immutableSet = new Set<string>(IMMUTABLE_EDITOR_FIELDS);
  return Object.keys(obj).filter((k) => immutableSet.has(k));
}
