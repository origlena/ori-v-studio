import type { VfsContentStorageAdapter, VfsDataStore } from '@/server/filesystem/types';
import { buildVirtualPathForFile } from '@/server/filesystem/path-utils';
import type { EditorBufferManager } from '../buffer.service';
import { detectLanguageId } from '../language.service';
import type { EditorVirtualFileInput } from '../types';
import { LanguageProviderRegistry } from './registry';
import { TypeScriptLanguageProvider } from './typescript.provider';
import { JsonLanguageProvider } from './json.provider';
import { CssLanguageProvider } from './css.provider';
import { FallbackLexicalLanguageProvider } from './fallback.provider';

export function createDefaultLanguageProviderRegistry(): LanguageProviderRegistry {
  const registry = new LanguageProviderRegistry();
  registry.registerProvider(new TypeScriptLanguageProvider());
  registry.registerProvider(new JsonLanguageProvider());
  registry.registerProvider(new CssLanguageProvider());
  registry.registerProvider(new FallbackLexicalLanguageProvider(), {
    isFallback: true,
    overrideExisting: false,
  });
  return registry;
}

export const defaultLanguageProviderRegistry = createDefaultLanguageProviderRegistry();

/**
 * Loads all text files for a project using active dirty editor buffers first,
 * falling back to persisted Phase 05 VFS + Storage contents for unopened/clean files.
 */
export async function loadProjectVirtualFilesForAnalysis(input: {
  projectId: string;
  vfsStore: VfsDataStore;
  storage: VfsContentStorageAdapter;
  bufferManager: EditorBufferManager;
  focusFileId?: string;
}): Promise<EditorVirtualFileInput[]> {
  const [vfsFiles, vfsDirs] = await Promise.all([
    input.vfsStore.listFilesByProject(input.projectId),
    input.vfsStore.listDirectoriesByProject(input.projectId),
  ]);
  const dirsById = new Map(vfsDirs.map((d) => [d.directoryId, d]));

  const out: EditorVirtualFileInput[] = [];
  for (const fileDoc of vfsFiles) {
    if (fileDoc.isBinary) continue;
    const virtualPath = buildVirtualPathForFile(
      fileDoc.name,
      fileDoc.directoryId,
      dirsById
    );

    const activeBuffer = input.bufferManager.getBuffer(input.projectId, fileDoc.fileId);
    if (activeBuffer) {
      out.push({
        fileId: fileDoc.fileId,
        virtualPath: activeBuffer.virtualPath || virtualPath,
        languageId: activeBuffer.languageId,
        content: activeBuffer.content,
        fromActiveBuffer: true,
      });
      continue;
    }

    // Load persisted content from storage for workspace context
    const obj = await input.storage.getObject({
      projectId: input.projectId,
      storageKey: fileDoc.storageKey,
    });
    if (!obj) continue;

    out.push({
      fileId: fileDoc.fileId,
      virtualPath,
      languageId: detectLanguageId({
        fileName: fileDoc.name,
        extension: fileDoc.extension,
      }),
      content: obj.content.toString('utf8'),
      fromActiveBuffer: false,
    });
  }

  return out;
}

export {
  LanguageProviderRegistry,
  TypeScriptLanguageProvider,
  JsonLanguageProvider,
  CssLanguageProvider,
  FallbackLexicalLanguageProvider,
};
