'use client';

import { AlertTriangle, Hammer, Loader2, Square } from 'lucide-react';
import { useCompiler } from '../hooks/useCompiler';

export function BuildButton() {
  const { isBuilding, boardAvailability, localRuntimeConnected, triggerBuild, cancelBuild } =
    useCompiler();

  const unavailable =
    !localRuntimeConnected &&
    boardAvailability !== null &&
    (!boardAvailability.installed || !boardAvailability.isolationReady);

  if (isBuilding) {
    return (
      <div className="inline-flex items-center gap-1">
        <span
          data-testid="build-progress-indicator"
          className="inline-flex h-8 items-center gap-1.5 rounded-l-md bg-blue-600 px-2.5 text-xs font-semibold text-white whitespace-nowrap"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span className="hidden sm:inline">Building...</span>
        </span>
        <button
          type="button"
          data-testid="cancel-build-button"
          onClick={() => void cancelBuild()}
          aria-label="Cancel active firmware build"
          title="Cancel active firmware build"
          className="inline-flex h-8 items-center gap-1 rounded-r-md border border-red-600/40 bg-red-600 px-2 text-xs font-semibold text-white transition-colors hover:bg-red-500 cursor-pointer whitespace-nowrap"
        >
          <Square className="h-3 w-3 fill-current" />
          <span className="hidden md:inline">Cancel</span>
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      data-testid="build-firmware-button"
      onClick={() => void triggerBuild()}
      title={
        localRuntimeConnected
          ? 'Compile firmware locally via paired ORI V Local Runtime'
          : unavailable
          ? !boardAvailability?.isolationReady
            ? 'Server compiler sandbox disabled — click to inspect or pair ORI V Local Runtime in Dependency Center.'
            : `${boardAvailability?.displayName} toolchain is not installed in this environment.`
          : 'Compile firmware'
      }
      className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
        unavailable
          ? 'border border-amber-500/40 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-300'
          : 'bg-emerald-600 text-white hover:bg-emerald-500 dark:bg-emerald-600 dark:hover:bg-emerald-500'
      }`}
    >
      {unavailable ? (
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <Hammer className="h-3.5 w-3.5 shrink-0" />
      )}
      <span>{localRuntimeConnected ? 'Local Build' : 'Build'}</span>
    </button>
  );
}
