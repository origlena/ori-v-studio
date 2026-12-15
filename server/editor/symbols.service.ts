import type { ProjectsDataStore } from '@/server/projects/types';
import type { VfsContentStorageAdapter, VfsDataStore } from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import {
  EDITOR_LIMITS,
  type DefinitionResult,
  type EditorActor,
  type ReferencesResult,
  type SymbolsResult,
  type WorkspaceSymbolMatch,
} from './types';
import { type EditorBufferManager, defaultEditorBufferManager } from './buffer.service';
import {
  LanguageProviderRegistry,
  defaultLanguageProviderRegistry,
  loadProjectVirtualFilesForAnalysis,
} from './providers';
import { positionLookupRequestSchema, symbolsRequestSchema } from './validation';

export type EditorDefinitionOutcome =
  | ({
      ok: true;
      fileId: string;
      virtualPath: string;
      languageId: string;
      providerId: string;
    } & DefinitionResult)
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string };

export type EditorReferencesOutcome =
  | ({
      ok: true;
      fileId: string;
      virtualPath: string;
      languageId: string;
      providerId: string;
    } & ReferencesResult)
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string };

export type EditorSymbolsOutcome =
  | ({
      ok: true;
      scope: 'document' | 'workspace' | 'both';
    } & SymbolsResult)
  | { ok: false; status: 400 | 403 | 404 | 409; code: string; error: string };

export async function getEditorDefinition(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown,
  options?: {
    bufferManager?: EditorBufferManager;
    registry?: LanguageProviderRegistry;
  }
): Promise<EditorDefinitionOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = positionLookupRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DEFINITION_REQUEST',
      error: parsed.error.issues[0]?.message ?? 'Invalid go-to-definition request.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const registry = options?.registry ?? defaultLanguageProviderRegistry;

  const allFiles = await loadProjectVirtualFilesForAnalysis({
    projectId,
    vfsStore,
    storage,
    bufferManager,
    focusFileId: parsed.data.fileId,
  });

  const targetFile = allFiles.find((f) => f.fileId === parsed.data.fileId);
  if (!targetFile) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: `Text file "${parsed.data.fileId}" not found in project "${projectId}".`,
    };
  }

  const provider = registry.getProviderForLanguage(targetFile.languageId);
  const res = provider.getDefinition({
    targetFile,
    allFiles,
    position: parsed.data.position,
  });

  return {
    ok: true,
    fileId: targetFile.fileId,
    virtualPath: targetFile.virtualPath,
    languageId: targetFile.languageId,
    providerId: provider.id,
    ...res,
  };
}

export async function getEditorReferences(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown,
  options?: {
    bufferManager?: EditorBufferManager;
    registry?: LanguageProviderRegistry;
  }
): Promise<EditorReferencesOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = positionLookupRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_REFERENCES_REQUEST',
      error: parsed.error.issues[0]?.message ?? 'Invalid find-references request.',
    };
  }

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const registry = options?.registry ?? defaultLanguageProviderRegistry;

  const allFiles = await loadProjectVirtualFilesForAnalysis({
    projectId,
    vfsStore,
    storage,
    bufferManager,
    focusFileId: parsed.data.fileId,
  });

  const targetFile = allFiles.find((f) => f.fileId === parsed.data.fileId);
  if (!targetFile) {
    return {
      ok: false,
      status: 404,
      code: 'FILE_NOT_FOUND',
      error: `Text file "${parsed.data.fileId}" not found in project "${projectId}".`,
    };
  }

  const provider = registry.getProviderForLanguage(targetFile.languageId);
  const res = provider.getReferences({
    targetFile,
    allFiles,
    position: parsed.data.position,
    includeDeclaration: parsed.data.includeDeclaration,
  });

  return {
    ok: true,
    fileId: targetFile.fileId,
    virtualPath: targetFile.virtualPath,
    languageId: targetFile.languageId,
    providerId: provider.id,
    ...res,
  };
}

export async function getEditorSymbols(
  projectsStore: ProjectsDataStore,
  vfsStore: VfsDataStore,
  storage: VfsContentStorageAdapter,
  actor: EditorActor,
  projectId: string,
  rawBody: unknown = {},
  options?: {
    bufferManager?: EditorBufferManager;
    registry?: LanguageProviderRegistry;
  }
): Promise<EditorSymbolsOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = symbolsRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_SYMBOLS_REQUEST',
      error: parsed.error.issues[0]?.message ?? 'Invalid symbols request.',
    };
  }

  const scope =
    parsed.data.scope ??
    (parsed.data.fileId ? 'document' : 'workspace');

  const bufferManager = options?.bufferManager ?? defaultEditorBufferManager;
  const registry = options?.registry ?? defaultLanguageProviderRegistry;

  const allFiles = await loadProjectVirtualFilesForAnalysis({
    projectId,
    vfsStore,
    storage,
    bufferManager,
    focusFileId: parsed.data.fileId,
  });

  let documentSymbols: SymbolsResult['documentSymbols'] = [];
  let supported = false;
  let capabilityStatus: SymbolsResult['capabilityStatus'] = 'UNSUPPORTED';
  let reason: string | undefined;

  if (parsed.data.fileId && (scope === 'document' || scope === 'both')) {
    const targetFile = allFiles.find((f) => f.fileId === parsed.data.fileId);
    if (!targetFile) {
      return {
        ok: false,
        status: 404,
        code: 'FILE_NOT_FOUND',
        error: `Text file "${parsed.data.fileId}" not found in project "${projectId}".`,
      };
    }
    const provider = registry.getProviderForLanguage(targetFile.languageId);
    const docRes = provider.getDocumentSymbols({ targetFile, allFiles });
    documentSymbols = docRes.symbols;
    supported = docRes.supported;
    capabilityStatus = docRes.capabilityStatus;
    reason = docRes.reason;
  }

  const workspaceSymbols: WorkspaceSymbolMatch[] = [];
  if (scope === 'workspace' || scope === 'both') {
    const needle = (parsed.data.query ?? '').trim().toLowerCase();
    const seen = new Set<string>();

    // Use native workspace indexer where available (TypeScript/JS) plus document symbol fallback for other files
    const tsProvider = registry.getProviderForLanguage('typescript');
    if (tsProvider.getWorkspaceSymbols) {
      const tsMatches = tsProvider.getWorkspaceSymbols({
        allFiles,
        query: parsed.data.query ?? '',
      });
      for (const m of tsMatches) {
        const key = `${m.fileId}:${m.name}:${m.range.start.line}:${m.range.start.column}`;
        if (!seen.has(key)) {
          seen.add(key);
          workspaceSymbols.push(m);
        }
      }
      if (allFiles.some((f) => tsProvider.supportsLanguage(f.languageId))) {
        supported = true;
        capabilityStatus = 'FULL';
      }
    }

    for (const file of allFiles) {
      if (tsProvider.supportsLanguage(file.languageId)) continue;
      const provider = registry.getProviderForLanguage(file.languageId);
      const docSyms = provider.getDocumentSymbols({ targetFile: file, allFiles });
      if (docSyms.supported) {
        supported = true;
        if (capabilityStatus === 'UNSUPPORTED') {
          capabilityStatus = docSyms.capabilityStatus;
        }
      }
      const flatten = (syms: typeof docSyms.symbols, container?: string) => {
        for (const s of syms) {
          if (!needle || s.name.toLowerCase().includes(needle)) {
            const key = `${file.fileId}:${s.name}:${s.range.start.line}:${s.range.start.column}`;
            if (!seen.has(key)) {
              seen.add(key);
              workspaceSymbols.push({
                name: s.name,
                kind: s.kind,
                ...(container ? { containerName: container } : {}),
                fileId: file.fileId,
                virtualPath: file.virtualPath,
                range: s.selectionRange,
              });
            }
          }
          if (s.children) flatten(s.children, s.name);
        }
      };
      flatten(docSyms.symbols);
    }
  }

  return {
    ok: true,
    scope,
    supported,
    capabilityStatus,
    ...(reason ? { reason } : {}),
    documentSymbols,
    workspaceSymbols: workspaceSymbols.slice(0, EDITOR_LIMITS.MAX_WORKSPACE_SYMBOLS),
  };
}
