import { STORAGE_LIMITS } from '@/lib/firebase/collections';
import type { ProjectActor } from '@/server/projects/types';

export type EditorActor = ProjectActor;

export const EDITOR_LIMITS = {
  MAX_OPEN_BUFFERS_PER_PROJECT: 24,
  MAX_BUFFER_BYTES: STORAGE_LIMITS.VFS_TEXT_FILE_MAX_BYTES,
  MAX_HISTORY_ENTRIES: 200,
  DEFAULT_MERGE_WINDOW_MS: 1000,
  MAX_COMPLETION_ITEMS: 100,
  MAX_DIAGNOSTICS_RETURNED: 200,
  MAX_WORKSPACE_SYMBOLS: 150,
  MAX_EDITS_PER_BATCH: 500,
  MAX_OPEN_TABS: 32,
} as const;

export const IMMUTABLE_EDITOR_FIELDS = [
  'sessionId',
  'projectId',
  'ownerUid',
  'version',
  'createdAt',
  'updatedAt',
  'lastActiveAt',
] as const;

export type LineEndingStyle = 'LF' | 'CRLF';

export type EditorLanguageId =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'jsx'
  | 'json'
  | 'css'
  | 'html'
  | 'markdown'
  | 'cpp'
  | 'c'
  | 'arduino'
  | 'python'
  | 'yaml'
  | 'plaintext';

export type EditorCapabilityStatus =
  | 'FULL'
  | 'SYNTAX_ONLY'
  | 'LEXICAL_ONLY'
  | 'UNSUPPORTED';

export interface LanguageCapabilityMatrix {
  completion: EditorCapabilityStatus;
  hover: EditorCapabilityStatus;
  definition: EditorCapabilityStatus;
  references: EditorCapabilityStatus;
  symbols: EditorCapabilityStatus;
  diagnostics: EditorCapabilityStatus;
  formatting: EditorCapabilityStatus;
  codeActions: EditorCapabilityStatus;
}

export interface LanguageConfigurationSpec {
  languageId: EditorLanguageId;
  displayName: string;
  extensions: readonly string[];
  lineComment: string | null;
  blockComment: readonly [string, string] | null;
  autoClosingPairs: readonly (readonly [string, string])[];
  surroundingPairs: readonly (readonly [string, string])[];
  indentation: {
    tabSize: number;
    insertSpaces: boolean;
  };
  capabilities: LanguageCapabilityMatrix;
  notes?: string;
}

export interface EditorPosition {
  /** 1-based line number */
  line: number;
  /** 1-based UTF-16 column number */
  column: number;
}

export interface EditorRange {
  start: EditorPosition;
  end: EditorPosition;
}

export interface TextEditInput {
  range: EditorRange;
  text: string;
}

export type TextEditKind = 'insert' | 'delete' | 'replace' | 'format';

export interface AppliedTextEditRecord {
  kind: TextEditKind;
  previousRange: EditorRange;
  range: EditorRange;
  previousText: string;
  newText: string;
  startOffset: number;
  endOffset: number;
}

export interface HistoryEntry {
  entryId: string;
  timestampMs: number;
  label: string;
  source: 'user' | 'format' | 'code_action';
  operations: AppliedTextEditRecord[];
  inverseOperations: AppliedTextEditRecord[];
  cursorBefore: EditorPosition | null;
  cursorAfter: EditorPosition | null;
  bufferRevisionBefore: number;
  bufferRevisionAfter: number;
  canMergeWithNext: boolean;
}

export interface EditorBufferState {
  bufferId: string;
  projectId: string;
  fileId: string;
  ownerUid: string;
  virtualPath: string;
  fileName: string;
  languageId: EditorLanguageId;
  content: string;
  lineOffsets: number[];
  lineCount: number;
  lineEnding: LineEndingStyle;
  byteLength: number;
  contentHash: string;
  baseContentRevisionId: string;
  baseContentHash: string;
  baseVfsVersion: number;
  bufferRevision: number;
  dirty: boolean;
  externalConflictDetected: boolean;
  externalVfsVersion: number | null;
  externalContentHash: string | null;
  undoStack: HistoryEntry[];
  redoStack: HistoryEntry[];
  lastSaveError: string | null;
  openedAt: string;
  updatedAt: string;
  lastAccessedAt: string;
}

export interface EditorDocumentSummary {
  bufferId: string;
  projectId: string;
  fileId: string;
  virtualPath: string;
  fileName: string;
  languageId: EditorLanguageId;
  lineCount: number;
  byteLength: number;
  lineEnding: LineEndingStyle;
  contentHash: string;
  baseContentRevisionId: string;
  baseContentHash: string;
  baseVfsVersion: number;
  bufferRevision: number;
  dirty: boolean;
  conflictDetected: boolean;
  externalModificationDetected: boolean;
  externalVfsVersion: number | null;
  canUndo: boolean;
  canRedo: boolean;
  undoDepth: number;
  redoDepth: number;
  lastSaveError: string | null;
  openedAt: string;
  updatedAt: string;
}

export interface EditorVirtualFileInput {
  fileId: string;
  virtualPath: string;
  languageId: EditorLanguageId;
  content: string;
  fromActiveBuffer: boolean;
}

export type CompletionItemKind =
  | 'keyword'
  | 'function'
  | 'method'
  | 'property'
  | 'class'
  | 'interface'
  | 'type'
  | 'module'
  | 'constant'
  | 'variable'
  | 'snippet'
  | 'text';

export interface CompletionItem {
  label: string;
  kind: CompletionItemKind;
  detail?: string;
  documentation?: string;
  insertText: string;
  sortText?: string;
  filterText?: string;
}

export interface CompletionResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  isIncomplete: boolean;
  items: CompletionItem[];
}

export interface HoverResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  contents: string | null;
  range: EditorRange | null;
}

export interface LocationMatch {
  fileId: string;
  virtualPath: string;
  range: EditorRange;
  previewText?: string;
  isDefinition?: boolean;
}

export interface DefinitionResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  locations: LocationMatch[];
}

export interface ReferencesResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  locations: LocationMatch[];
}

export type SymbolKind =
  | 'module'
  | 'class'
  | 'interface'
  | 'enum'
  | 'function'
  | 'method'
  | 'property'
  | 'constant'
  | 'variable'
  | 'key'
  | 'selector';

export interface DocumentSymbol {
  name: string;
  detail?: string;
  kind: SymbolKind;
  range: EditorRange;
  selectionRange: EditorRange;
  children?: DocumentSymbol[];
}

export interface DocumentSymbolsResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  symbols: DocumentSymbol[];
}

export interface WorkspaceSymbolMatch {
  name: string;
  kind: SymbolKind;
  containerName?: string;
  fileId: string;
  virtualPath: string;
  range: EditorRange;
}

export interface SymbolsResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  documentSymbols: DocumentSymbol[];
  workspaceSymbols: WorkspaceSymbolMatch[];
}

export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

export interface EditorDiagnostic {
  code: string;
  severity: DiagnosticSeverity;
  message: string;
  source: string;
  fileId: string;
  virtualPath: string;
  range: EditorRange;
}

export interface DiagnosticsResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  diagnostics: EditorDiagnostic[];
  errorCount: number;
  warningCount: number;
}

export interface FormattingOptions {
  tabSize: number;
  insertSpaces: boolean;
  trimTrailingWhitespace?: boolean;
  insertFinalNewline?: boolean;
}

export interface FormattingResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  edits: TextEditInput[];
  formattedContent?: string;
}

export type CodeActionKind = 'quickfix' | 'refactor' | 'source.organizeImports';

export interface EditorCodeActionFileEdits {
  fileId: string;
  virtualPath: string;
  changes: TextEditInput[];
}

export interface EditorCodeAction {
  actionId: string;
  title: string;
  kind: CodeActionKind;
  diagnosticCode?: string;
  edits: EditorCodeActionFileEdits[];
}

export interface CodeActionsResult {
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  actions: EditorCodeAction[];
}

export interface LanguageIntelligenceProvider {
  readonly id: string;
  readonly supportedLanguages: readonly EditorLanguageId[];
  supportsLanguage(languageId: EditorLanguageId): boolean;
  getCapabilities(languageId: EditorLanguageId): LanguageCapabilityMatrix;
  getCompletions(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    position: EditorPosition;
    triggerCharacter?: string;
  }): CompletionResult;
  getHover(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    position: EditorPosition;
  }): HoverResult;
  getDefinition(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    position: EditorPosition;
  }): DefinitionResult;
  getReferences(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    position: EditorPosition;
    includeDeclaration?: boolean;
  }): ReferencesResult;
  getDocumentSymbols(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
  }): DocumentSymbolsResult;
  getWorkspaceSymbols?(input: {
    allFiles: EditorVirtualFileInput[];
    query: string;
  }): WorkspaceSymbolMatch[];
  getDiagnostics(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
  }): DiagnosticsResult;
  formatDocument(input: {
    targetFile: EditorVirtualFileInput;
    range?: EditorRange;
    options: FormattingOptions;
  }): FormattingResult;
  getCodeActions(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    range: EditorRange;
  }): CodeActionsResult;
}

export interface EditorPerFileViewState {
  cursor: EditorPosition;
  selection: EditorRange | null;
  scrollTop: number;
  scrollLeft: number;
  collapsedFoldStarts?: number[];
}

export interface EditorOpenTab {
  fileId: string;
  virtualPath: string;
  pinned: boolean;
  order: number;
}

export interface EditorSplitLayout {
  mode: 'single' | 'horizontal' | 'vertical';
  secondaryFileId: string | null;
  splitRatio: number;
}

export interface EditorPreferences {
  tabSize: number;
  insertSpaces: boolean;
  wordWrap: 'off' | 'on' | 'wordWrapColumn' | 'bounded';
  fontSize: number;
  minimap: boolean;
  formatOnSave: boolean;
  autoCloseBrackets: boolean;
  lineNumbers: 'on' | 'off' | 'relative';
}

export const DEFAULT_EDITOR_PREFERENCES: EditorPreferences = {
  tabSize: 2,
  insertSpaces: true,
  wordWrap: 'off',
  fontSize: 14,
  minimap: true,
  formatOnSave: false,
  autoCloseBrackets: true,
  lineNumbers: 'on',
};

export const EDITOR_CHECKPOINT_LIMITS = {
  MAX_CHECKPOINTS_PER_SESSION: 8,
  MAX_CHECKPOINT_CONTENT_BYTES: 512 * 1024,
  MAX_SESSION_CHECKPOINTS_TOTAL_BYTES: 700 * 1024,
  DEFAULT_TTL_MS: 72 * 60 * 60 * 1000,
  MAX_TTL_MS: 7 * 24 * 60 * 60 * 1000,
} as const;

export type BufferCheckpointReason =
  | 'manual'
  | 'interval'
  | 'before_unload'
  | 'autosave_fallback';

export interface DirtyBufferCheckpointRecord {
  checkpointId: string;
  projectId: string;
  fileId: string;
  ownerUid: string;
  virtualPath: string;
  fileName: string;
  languageId: EditorLanguageId;
  baseVfsVersion: number;
  baseContentRevisionId: string;
  baseContentHash: string;
  bufferRevision: number;
  content: string;
  contentHash: string;
  byteLength: number;
  integrityChecksum: string;
  reason: BufferCheckpointReason;
  lastRecoveryId: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export type SavePipelinePhase =
  | 'NOT_STARTED'
  | 'FAILED_BEFORE_VFS_COMMIT'
  | 'VFS_SAVED_PERSISTENCE_PENDING'
  | 'RECOVERY_REQUIRED'
  | 'VFS_SAVED_PERSISTENCE_COMPLETED';

export interface EditorVfsCommitRef {
  fileId: string;
  fileName: string;
  vfsVersion: number;
  contentRevisionId: string;
  storageKey: string;
  contentHash: string;
  size: number;
  expectedProjectVersion: number;
  committedAt: string;
}

export interface EditorSessionDocument {
  sessionId: string;
  projectId: string;
  ownerUid: string;
  activeFileId: string | null;
  openTabs: EditorOpenTab[];
  perFileViewStates: Record<string, EditorPerFileViewState>;
  splitLayout: EditorSplitLayout;
  preferences: EditorPreferences;
  recoveryCheckpoints?: Record<string, DirtyBufferCheckpointRecord>;
  version: number;
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface EditorSessionDataStore {
  getSession(
    projectId: string,
    ownerUid: string
  ): Promise<EditorSessionDocument | null>;
  upsertSessionTransactional(input: {
    session: EditorSessionDocument;
    expectedVersion?: number;
  }): Promise<
    | { ok: true; session: EditorSessionDocument }
    | {
        ok: false;
        code: 'VERSION_CONFLICT';
        message: string;
        currentVersion: number;
      }
  >;
  deleteSessionsByProject(projectId: string): Promise<number>;
  deleteSessionsByOwner(ownerUid: string): Promise<number>;
}

