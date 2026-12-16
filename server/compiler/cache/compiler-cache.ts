import crypto from 'node:crypto';
import type {
  AllowedBuildFlag,
  OptimizationLevel,
  ProjectLibraryDependency,
} from '@/features/compiler/types/compiler.types';
import type { CompileSourceFile } from '@/server/compiler/core/compiler.interface';

export const COMPILER_CACHE_SCHEMA_VERSION = 'v1';

export interface CompilerCacheKeyInput {
  fqbn: string;
  platformId: string;
  coreVersion: string;
  arduinoCliVersion: string;
  optimization: OptimizationLevel;
  buildFlags: AllowedBuildFlag[];
  libraries: ProjectLibraryDependency[];
  files: CompileSourceFile[];
}

export interface CompilerCacheKeys {
  /** Key identifying the precompiled board core archive (fqbn + core + opt + flags) */
  coreArchiveKey: string;
  /** Full reproducible build key including normalized source & pinned library versions */
  buildCacheKey: string;
  sourceDigest: string;
}

/**
 * Produces deterministic, versioned, immutable compiler cache keys.
 * Any change to FQBN, core version, Arduino CLI version, optimization, build flags,
 * pinned library versions, or source contents invalidates the build key cleanly.
 */
export function computeCompilerCacheKeys(input: CompilerCacheKeyInput): CompilerCacheKeys {
  const sortedFlags = [...input.buildFlags].sort().join(',');
  const coreRaw = [
    COMPILER_CACHE_SCHEMA_VERSION,
    input.platformId,
    input.coreVersion,
    input.arduinoCliVersion,
    input.fqbn,
    input.optimization,
    sortedFlags,
  ].join('|');

  const coreArchiveKey = crypto.createHash('sha256').update(coreRaw).digest('hex').slice(0, 24);

  const srcHash = crypto.createHash('sha256');
  const sortedFiles = [...input.files].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of sortedFiles) {
    srcHash.update(`${f.path}\0${f.content}\0`);
  }
  const sourceDigest = srcHash.digest('hex').slice(0, 24);

  const sortedLibs = [...input.libraries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((l) => `${l.name}@${l.version}`)
    .join(',');

  const fullRaw = `${coreArchiveKey}|libs:${sortedLibs}|src:${sourceDigest}`;
  const buildCacheKey = crypto.createHash('sha256').update(fullRaw).digest('hex').slice(0, 32);

  return {
    coreArchiveKey,
    buildCacheKey,
    sourceDigest,
  };
}
