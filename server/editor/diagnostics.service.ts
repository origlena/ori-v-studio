import type { ProjectsDataStore } from '@/server/projects/types';
import type { VfsContentStorageAdapter, VfsDataStore } from '@/server/filesystem/types';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import {
  EDITOR_LIMITS,
  type EditorActor,
  type EditorCapabilityStatus,
  type EditorDiagnostic,
} from './types';
import { type EditorBufferManager, defaultEditorBufferManager } from './buffer.service';
import {
  LanguageProviderRegistry,
  defaultLanguageProviderRegistry,
  loadProjectVirtualFilesForAnalysis,
} from './providers';
import { diagnosticsRequestSchema } from './validation';

export interface FileDiagnosticCapabilityReport {
  fileId: string;
  virtualPath: string;
  languageId: string;
  providerId: string;
  supported: boolean;
  capabilityStatus: EditorCapabilityStatus;
  reason?: string;
  errorCount: number;
  warningCount: number;
}

export type EditorDiagnosticsOutcome =
  | {
      ok: true;
      supported: boolean;
      diagnostics: EditorDiagnostic[];
      errorCount: number;
      warningCount: number;
      totalCount: number;
      truncated: boolean;
      files: FileDiagnosticCapabilityReport[];
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      code: string;
      error: string;
    };

export async function analyzeEditorDiagnostics(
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
): Promise<EditorDiagnosticsOutcome> {
  const access = await authorizeProjectVfsAccess(projectsStore, actor, projectId, 'READ');
  if (!access.ok) return access;

  const parsed = diagnosticsRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DIAGNOSTICS_REQUEST',
      error: parsed.error.issues[0]?.message ?? 'Invalid diagnostics request.',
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

  let targets = allFiles;
  if (parsed.data.fileId) {
    const found = allFiles.find((f) => f.fileId === parsed.data.fileId);
    if (!found) {
      return {
        ok: false,
        status: 404,
        code: 'FILE_NOT_FOUND',
        error: `Text file "${parsed.data.fileId}" not found in project "${projectId}".`,
      };
    }
    if (!parsed.data.includeWorkspaceFiles) {
      targets = [found];
    }
  }

  const allDiagnostics: EditorDiagnostic[] = [];
  const fileReports: FileDiagnosticCapabilityReport[] = [];

  for (const targetFile of targets) {
    const provider = registry.getProviderForLanguage(targetFile.languageId);
    const res = provider.getDiagnostics({ targetFile, allFiles });

    fileReports.push({
      fileId: targetFile.fileId,
      virtualPath: targetFile.virtualPath,
      languageId: targetFile.languageId,
      providerId: provider.id,
      supported: res.supported,
      capabilityStatus: res.capabilityStatus,
      ...(res.reason ? { reason: res.reason } : {}),
      errorCount: res.errorCount,
      warningCount: res.warningCount,
    });

    allDiagnostics.push(...res.diagnostics);
  }

  const truncated = allDiagnostics.length > EDITOR_LIMITS.MAX_DIAGNOSTICS_RETURNED;
  const returnedDiagnostics = allDiagnostics.slice(0, EDITOR_LIMITS.MAX_DIAGNOSTICS_RETURNED);

  return {
    ok: true,
    supported: fileReports.some((r) => r.supported),
    diagnostics: returnedDiagnostics,
    errorCount: allDiagnostics.filter((d) => d.severity === 'error').length,
    warningCount: allDiagnostics.filter((d) => d.severity === 'warning').length,
    totalCount: allDiagnostics.length,
    truncated,
    files: fileReports,
  };
}
