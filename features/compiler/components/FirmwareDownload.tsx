'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Download, FileCode2 } from 'lucide-react';
import { useCompiler } from '../hooks/useCompiler';

function formatBytes(bytes: number): string {
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

export function FirmwareDownload() {
  const { activeBuild, inspectedBuild, downloadArtifact } = useCompiler();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const downloadableBuild =
    activeBuild?.status === 'succeeded' && activeBuild.artifacts.length > 0
      ? activeBuild
      : inspectedBuild?.status === 'succeeded' && inspectedBuild.artifacts.length > 0
      ? inspectedBuild
      : null;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [menuOpen]);

  if (!downloadableBuild) return null;

  const primaryArtifact =
    downloadableBuild.artifacts.find((a) => a.isPrimary) ?? downloadableBuild.artifacts[0];

  return (
    <div ref={menuRef} className="relative inline-flex items-center">
      <button
        type="button"
        data-testid="download-firmware-button"
        onClick={() => void downloadArtifact(downloadableBuild, primaryArtifact.fileName)}
        title={`Download verified firmware ${primaryArtifact.fileName} (${formatBytes(primaryArtifact.sizeBytes)})`}
        className={`inline-flex h-8 items-center gap-1.5 border border-emerald-600/40 bg-emerald-600/10 px-2.5 text-xs font-semibold text-emerald-800 transition-colors hover:bg-emerald-600/20 dark:border-emerald-500/40 dark:text-emerald-300 cursor-pointer whitespace-nowrap ${
          downloadableBuild.artifacts.length > 1 ? 'rounded-l-md border-r-0' : 'rounded-md'
        }`}
      >
        <Download className="h-3.5 w-3.5" />
        <span className="hidden md:inline">
          Download {primaryArtifact.extension.toUpperCase()}
        </span>
      </button>

      {downloadableBuild.artifacts.length > 1 && (
        <button
          type="button"
          aria-label="Choose firmware artifact format"
          onClick={() => setMenuOpen((prev) => !prev)}
          className="inline-flex h-8 items-center justify-center rounded-r-md border border-emerald-600/40 bg-emerald-600/10 px-1.5 text-emerald-800 transition-colors hover:bg-emerald-600/20 dark:border-emerald-500/40 dark:text-emerald-300 cursor-pointer"
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      )}

      {menuOpen && (
        <div
          role="menu"
          className="absolute right-0 top-10 z-50 w-64 rounded-md border border-slate-200 bg-white p-1.5 shadow-lg dark:border-slate-700 dark:bg-[#0D1526]"
        >
          <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            Verified Build Artifacts
          </p>
          {downloadableBuild.artifacts.map((artifact) => (
            <button
              key={artifact.fileName}
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                void downloadArtifact(downloadableBuild, artifact.fileName);
              }}
              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <FileCode2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span className="truncate font-mono text-[11px]">{artifact.fileName}</span>
              </span>
              <span className="shrink-0 font-mono text-[10px] text-slate-400 tabular-nums">
                {formatBytes(artifact.sizeBytes)}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
