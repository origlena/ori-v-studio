'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Code2,
  FileCode2,
  FilePlus2,
  FolderTree,
  Pencil,
  Plus,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { useWorkspaceStore } from '@/stores/useWorkspaceStore';
import { useThemeStore } from '@/stores/useThemeStore';
import { useCompilerStore } from '@/stores/useCompilerStore';
import {
  CURATED_ARDUINO_LIBRARIES,
  detectMissingLibraries,
} from '@/features/compiler/types/compiler.types';
import {
  buildMonacoMarkersForFile,
  doesDiagnosticMatchFile,
} from '@/features/compiler/services/diagnostic-parser';

const MonacoEditor = dynamic(
  () => import('@monaco-editor/react').then((mod) => mod.default),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full items-center justify-center bg-[#090F1D] text-xs text-slate-400">
        Loading Monaco Editor...
      </div>
    ),
  }
);

type MonacoEditorHandle = {
  getModel: () => unknown;
  revealPositionInCenter: (pos: { lineNumber: number; column: number }) => void;
  setPosition: (pos: { lineNumber: number; column: number }) => void;
  focus: () => void;
};

type MonacoApiHandle = {
  editor: {
    setModelMarkers: (model: unknown, owner: string, markers: unknown[]) => void;
    defineTheme: (name: string, theme: Record<string, unknown>) => void;
  };
};

export function CodeEditorPanel() {
  const activeProject = useWorkspaceStore((state) => state.activeProject);
  const activeFileId = useWorkspaceStore((state) => state.activeFileId);
  const selectFile = useWorkspaceStore((state) => state.selectFile);
  const updateActiveFileContent = useWorkspaceStore(
    (state) => state.updateActiveFileContent
  );
  const createProjectFile = useWorkspaceStore((state) => state.createProjectFile);
  const renameProjectFile = useWorkspaceStore((state) => state.renameProjectFile);
  const deleteProjectFile = useWorkspaceStore((state) => state.deleteProjectFile);
  const setMainProjectFile = useWorkspaceStore((state) => state.setMainProjectFile);
  const addProjectLibrary = useWorkspaceStore((state) => state.addProjectLibrary);
  const removeProjectLibrary = useWorkspaceStore((state) => state.removeProjectLibrary);

  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);

  const inspectedBuild = useCompilerStore((state) => state.inspectedBuild);
  const environment = useCompilerStore((state) => state.environment);
  const editorRevealRequest = useCompilerStore((state) => state.editorRevealRequest);

  const [usePlainFallback, setUsePlainFallback] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'none' | 'files' | 'libraries'>('none');
  const [newFileName, setNewFileName] = useState('');
  const [fileError, setFileError] = useState<string | null>(null);
  const [renamingFileId, setRenamingFileId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const editorRef = useRef<MonacoEditorHandle | null>(null);
  const monacoRef = useRef<MonacoApiHandle | null>(null);

  const activeFile = useMemo(() => {
    if (!activeProject) return null;
    return activeProject.files.find((f) => f.id === activeFileId) ?? activeProject.files[0] ?? null;
  }, [activeProject, activeFileId]);

  const diagnostics = useMemo(
    () => inspectedBuild?.diagnostics ?? [],
    [inspectedBuild]
  );

  const missingLibraries = useMemo(() => {
    if (!activeProject) return [];
    return detectMissingLibraries(activeProject.files, activeProject.libraries ?? []);
  }, [activeProject]);

  const installedLibMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const lib of environment?.installedLibraries ?? []) {
      map.set(lib.name.toLowerCase(), lib.version);
    }
    return map;
  }, [environment]);

  // Apply real compiler error/warning markers directly inside Monaco Editor
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !activeFile) return;

    const model = editor.getModel();
    if (!model) return;

    const markers = buildMonacoMarkersForFile(diagnostics, activeFile.name);
    monaco.editor.setModelMarkers(model, 'oriv-compiler', markers);
  }, [diagnostics, activeFile]);

  // Jump Monaco cursor & viewport directly to clicked diagnostic line/column
  useEffect(() => {
    if (!editorRevealRequest || !activeFile) return;
    if (!doesDiagnosticMatchFile(editorRevealRequest.file, activeFile.name)) return;
    const editor = editorRef.current;
    if (!editor) return;

    const pos = {
      lineNumber: Math.max(1, editorRevealRequest.line),
      column: Math.max(1, editorRevealRequest.column),
    };
    editor.revealPositionInCenter(pos);
    editor.setPosition(pos);
    editor.focus();
  }, [editorRevealRequest, activeFile]);

  if (!activeProject) return null;

  const mainFileName = activeProject.mainFile || activeProject.files[0]?.name || '';
  const projectLibraries = activeProject.libraries ?? [];

  const handleCreateFile = (e: React.FormEvent) => {
    e.preventDefault();
    const res = createProjectFile(newFileName);
    if (!res.ok) {
      setFileError(res.error ?? 'Invalid file name.');
      return;
    }
    setFileError(null);
    setNewFileName('');
  };

  const handleCommitRename = (fileId: string) => {
    const res = renameProjectFile(fileId, renameDraft);
    if (!res.ok) {
      setFileError(res.error ?? 'Invalid file name.');
      return;
    }
    setFileError(null);
    setRenamingFileId(null);
    setRenameDraft('');
  };

  const activeFileErrorCount = activeFile
    ? diagnostics.filter(
        (d) => d.severity === 'error' && doesDiagnosticMatchFile(d.file, activeFile.name)
      ).length
    : 0;
  const activeFileWarnCount = activeFile
    ? diagnostics.filter(
        (d) => d.severity === 'warning' && doesDiagnosticMatchFile(d.file, activeFile.name)
      ).length
    : 0;

  return (
    <div className="flex h-full flex-col bg-white dark:bg-[#090F1D]">
      {/* File Tabs & Explorer/Library Controls */}
      <div className="flex items-center justify-between gap-1.5 border-b border-slate-200 bg-slate-50 px-2 dark:border-slate-800 dark:bg-[#0D1526]">
        <div
          role="tablist"
          aria-label="Project source files"
          className="flex min-w-0 items-center overflow-x-auto"
        >
          {activeProject.files.map((file) => {
            const isActive = file.id === activeFile?.id;
            const isMain = file.name === mainFileName;
            const hasErrors = diagnostics.some(
              (d) => d.severity === 'error' && doesDiagnosticMatchFile(d.file, file.name)
            );
            const hasWarnings =
              !hasErrors &&
              diagnostics.some(
                (d) => d.severity === 'warning' && doesDiagnosticMatchFile(d.file, file.name)
              );

            return (
              <button
                key={file.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => selectFile(file.id)}
                className={`inline-flex h-9 items-center gap-1.5 border-b-2 px-2.5 font-mono text-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  isActive
                    ? 'border-blue-600 bg-white font-semibold text-slate-950 dark:border-cyan-400 dark:bg-[#090F1D] dark:text-white'
                    : 'border-transparent text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                <FileCode2
                  className={`h-3.5 w-3.5 ${
                    hasErrors
                      ? 'text-red-500'
                      : hasWarnings
                      ? 'text-amber-500'
                      : 'text-blue-600 dark:text-cyan-400'
                  }`}
                />
                <span>{file.name}</span>
                {isMain && activeProject.files.length > 1 && (
                  <span
                    className="rounded bg-blue-500/15 px-1 py-0.5 text-[9px] font-semibold uppercase text-blue-600 dark:text-cyan-300"
                    title="Main firmware entry file"
                  >
                    main
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setDrawerTab((prev) => (prev === 'files' ? 'none' : 'files'))}
            aria-label="Toggle project file explorer"
            aria-expanded={drawerTab === 'files'}
            data-testid="toggle-file-explorer"
            className={`inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors cursor-pointer ${
              drawerTab === 'files'
                ? 'bg-blue-600 text-white'
                : 'text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
            title="Manage project source files (create, rename, delete, set main entry)"
          >
            <FolderTree className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">Files</span>
          </button>

          <button
            type="button"
            onClick={() => setDrawerTab((prev) => (prev === 'libraries' ? 'none' : 'libraries'))}
            aria-label="Toggle Arduino library manager"
            aria-expanded={drawerTab === 'libraries'}
            data-testid="toggle-library-manager"
            className={`relative inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors cursor-pointer ${
              drawerTab === 'libraries'
                ? 'bg-blue-600 text-white'
                : 'text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
            title="Manage verified Arduino library dependencies"
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">Libs</span>
            {missingLibraries.length > 0 && (
              <span
                className="h-1.5 w-1.5 rounded-full bg-amber-400"
                title={`${missingLibraries.length} missing #include library detected`}
              />
            )}
          </button>

          <button
            type="button"
            onClick={() => setUsePlainFallback((prev) => !prev)}
            className="inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] font-medium text-slate-600 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            title="Switch between Monaco Editor and lightweight plain text editor"
          >
            <Code2 className="h-3.5 w-3.5" />
            <span className="hidden 2xl:inline">{usePlainFallback ? 'Monaco' : 'Plain'}</span>
          </button>
        </div>
      </div>

      {/* Collapsible Multi-File Explorer Drawer */}
      {drawerTab === 'files' && (
        <div
          data-testid="file-explorer-panel"
          className="border-b border-slate-200 bg-slate-50/95 p-2.5 text-xs dark:border-slate-800 dark:bg-[#0B1325]"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              Project Files ({activeProject.files.length}/25)
            </span>
            <button
              type="button"
              onClick={() => setDrawerTab('none')}
              aria-label="Close file explorer"
              className="rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <form onSubmit={handleCreateFile} className="mb-2 flex gap-1.5">
            <input
              type="text"
              value={newFileName}
              onChange={(e) => {
                setNewFileName(e.target.value);
                if (fileError) setFileError(null);
              }}
              placeholder="e.g. src/sensors.cpp or include/sensors.h"
              aria-label="New firmware file path"
              className="h-7 min-w-0 flex-1 rounded border border-slate-300 bg-white px-2 font-mono text-[11px] text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#090F1D] dark:text-slate-100"
            />
            <button
              type="submit"
              className="inline-flex h-7 items-center gap-1 rounded bg-blue-600 px-2.5 text-[11px] font-semibold text-white hover:bg-blue-500 cursor-pointer"
            >
              <FilePlus2 className="h-3 w-3" />
              <span>Add</span>
            </button>
          </form>

          {fileError && (
            <p className="mb-2 text-[11px] text-red-600 dark:text-red-400">{fileError}</p>
          )}

          <ul className="max-h-36 space-y-1 overflow-y-auto">
            {activeProject.files.map((file) => {
              const isMain = file.name === mainFileName;
              const isRenaming = renamingFileId === file.id;
              return (
                <li
                  key={file.id}
                  className="flex items-center justify-between gap-1.5 rounded border border-slate-200 bg-white px-2 py-1 dark:border-slate-800 dark:bg-[#090F1D]"
                >
                  {isRenaming ? (
                    <div className="flex flex-1 items-center gap-1">
                      <input
                        type="text"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        aria-label={`Rename ${file.name}`}
                        className="h-6 min-w-0 flex-1 rounded border border-blue-500 bg-transparent px-1.5 font-mono text-[11px] focus:outline-none"
                        autoFocus
                      />
                      <button
                        type="button"
                        onClick={() => handleCommitRename(file.id)}
                        aria-label="Confirm rename"
                        className="rounded p-1 text-emerald-500 hover:bg-emerald-500/10 cursor-pointer"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setRenamingFileId(null)}
                        aria-label="Cancel rename"
                        className="rounded p-1 text-slate-400 hover:bg-slate-700/20 cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => selectFile(file.id)}
                        className="min-w-0 flex-1 truncate text-left font-mono text-[11px] text-slate-800 hover:text-blue-600 dark:text-slate-200 dark:hover:text-cyan-300 cursor-pointer"
                      >
                        {file.name}
                      </button>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => setMainProjectFile(file.name)}
                          aria-label={`Set ${file.name} as main entry file`}
                          title={isMain ? 'Main entry file' : 'Set as main entry file'}
                          className={`rounded p-1 cursor-pointer ${
                            isMain
                              ? 'text-amber-500'
                              : 'text-slate-400 hover:text-amber-400'
                          }`}
                        >
                          <Star className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingFileId(file.id);
                            setRenameDraft(file.name);
                            setFileError(null);
                          }}
                          aria-label={`Rename ${file.name}`}
                          className="rounded p-1 text-slate-400 hover:text-slate-800 dark:hover:text-white cursor-pointer"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={activeProject.files.length <= 1}
                          onClick={() => {
                            const res = deleteProjectFile(file.id);
                            if (!res.ok) setFileError(res.error ?? 'Cannot delete file.');
                          }}
                          aria-label={`Delete ${file.name}`}
                          className="rounded p-1 text-slate-400 hover:text-red-500 disabled:opacity-30 cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Collapsible Library Manager Drawer */}
      {drawerTab === 'libraries' && (
        <div
          data-testid="library-manager-panel"
          className="border-b border-slate-200 bg-slate-50/95 p-2.5 text-xs dark:border-slate-800 dark:bg-[#0B1325]"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              Verified Arduino Libraries ({projectLibraries.length} locked)
            </span>
            <button
              type="button"
              onClick={() => setDrawerTab('none')}
              aria-label="Close library manager"
              className="rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {missingLibraries.length > 0 && (
            <div className="mb-2 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-800 dark:text-amber-300">
              <div className="mb-1 flex items-center gap-1 font-semibold">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>Detected undeclared #include dependencies:</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {missingLibraries.map((lib) => (
                  <button
                    key={lib.name}
                    type="button"
                    onClick={() => addProjectLibrary({ name: lib.name, version: lib.version })}
                    className="inline-flex items-center gap-1 rounded bg-amber-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-amber-500 cursor-pointer"
                  >
                    <Plus className="h-3 w-3" />
                    <span>
                      Add {lib.name}@{lib.version}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="max-h-44 space-y-1 overflow-y-auto">
            {CURATED_ARDUINO_LIBRARIES.map((lib) => {
              const added = projectLibraries.some(
                (p) => p.name.toLowerCase() === lib.name.toLowerCase()
              );
              const workerInstalledVersion =
                lib.builtIn ? lib.version : installedLibMap.get(lib.name.toLowerCase()) ?? null;

              return (
                <div
                  key={lib.name}
                  className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-white px-2 py-1.5 dark:border-slate-800 dark:bg-[#090F1D]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-semibold text-slate-900 dark:text-slate-100">
                        {lib.name}
                      </span>
                      <span className="font-mono text-[10px] text-slate-500">
                        v{workerInstalledVersion ?? lib.version}
                      </span>
                      {workerInstalledVersion && (
                        <span className="rounded bg-emerald-500/15 px-1 text-[9px] font-medium text-emerald-700 dark:text-emerald-400">
                          {lib.builtIn ? 'core' : 'installed'}
                        </span>
                      )}
                    </div>
                    <p className="truncate text-[10px] text-slate-500 dark:text-slate-400">
                      #include &lt;{lib.header}&gt; · {lib.description}
                    </p>
                  </div>

                  {added ? (
                    <button
                      type="button"
                      onClick={() => removeProjectLibrary(lib.name)}
                      className="shrink-0 rounded border border-slate-300 px-2 py-0.5 text-[10px] font-medium text-slate-600 hover:border-red-400 hover:text-red-500 dark:border-slate-700 dark:text-slate-300 cursor-pointer"
                    >
                      Remove
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        addProjectLibrary({
                          name: lib.name,
                          version: workerInstalledVersion ?? lib.version,
                        })
                      }
                      className="shrink-0 inline-flex items-center gap-0.5 rounded bg-blue-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-blue-500 cursor-pointer"
                    >
                      <Plus className="h-3 w-3" />
                      <span>Add</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          <p className="mt-1.5 text-[10px] text-slate-500">
            Only verified, version-locked libraries pre-installed in the isolated worker are permitted. Arbitrary package URLs are blocked.
          </p>
        </div>
      )}

      {/* Editor Body */}
      <div className="relative min-h-0 flex-1">
        {!activeFile ? (
          <div className="flex h-full items-center justify-center p-4 text-xs text-slate-500">
            No source file selected.
          </div>
        ) : usePlainFallback ? (
          <textarea
            aria-label={`Code editor for ${activeFile.name}`}
            value={activeFile.content}
            onChange={(e) => updateActiveFileContent(e.target.value)}
            spellCheck={false}
            className="h-full w-full resize-none bg-white p-4 font-mono text-xs leading-6 text-slate-900 focus:outline-none dark:bg-[#090F1D] dark:text-slate-100"
          />
        ) : (
          <MonacoEditor
            height="100%"
            path={activeFile.name}
            language={activeFile.language === 'cpp' ? 'cpp' : activeFile.language}
            theme={resolvedTheme === 'dark' ? 'ori-v-navy' : 'light'}
            beforeMount={(monaco) => {
              monacoRef.current = monaco as unknown as MonacoApiHandle;
              monaco.editor.defineTheme('ori-v-navy', {
                base: 'vs-dark',
                inherit: true,
                rules: [
                  { token: 'comment', foreground: '64748B', fontStyle: 'italic' },
                  { token: 'keyword', foreground: '60A5FA' },
                  { token: 'type', foreground: '22D3EE' },
                  { token: 'string', foreground: '34D399' },
                  { token: 'number', foreground: 'FBBF24' },
                ],
                colors: {
                  'editor.background': '#090F1D',
                  'editor.foreground': '#E2E8F0',
                  'editorGutter.background': '#090F1D',
                  'editorLineNumber.foreground': '#475569',
                  'editorLineNumber.activeForeground': '#94A3B8',
                  'editor.lineHighlightBackground': '#0F1A30',
                  'editor.selectionBackground': '#1D4ED844',
                  'editorCursor.foreground': '#22D3EE',
                },
              });
            }}
            onMount={(editor, monaco) => {
              editorRef.current = editor as unknown as MonacoEditorHandle;
              monacoRef.current = monaco as unknown as MonacoApiHandle;
              const model = editor.getModel();
              if (model && activeFile) {
                const markers = buildMonacoMarkersForFile(diagnostics, activeFile.name);
                monaco.editor.setModelMarkers(model, 'oriv-compiler', markers);
              }
            }}
            value={activeFile.content}
            onChange={(val) => updateActiveFileContent(val ?? '')}
            options={{
              fontFamily: 'JetBrains Mono, ui-monospace, monospace',
              fontSize: 13,
              minimap: { enabled: false },
              lineNumbers: 'on',
              scrollBeyondLastLine: false,
              automaticLayout: true,
              padding: { top: 12, bottom: 12 },
              tabSize: 2,
              wordWrap: 'on',
            }}
          />
        )}
      </div>

      {/* Editor Status Bar */}
      {activeFile && (
        <div className="flex h-6 shrink-0 items-center justify-between border-t border-slate-200 bg-slate-50 px-2.5 font-mono text-[10px] text-slate-500 dark:border-slate-800 dark:bg-[#0B1221] dark:text-slate-400">
          <div className="flex items-center gap-2 truncate">
            <span>{activeFile.name}</span>
            <span>·</span>
            <span>{projectLibraries.length} lib(s)</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className={activeFileErrorCount > 0 ? 'font-semibold text-red-500' : ''}>
              {activeFileErrorCount} err
            </span>
            <span className={activeFileWarnCount > 0 ? 'font-semibold text-amber-500' : ''}>
              {activeFileWarnCount} warn
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
