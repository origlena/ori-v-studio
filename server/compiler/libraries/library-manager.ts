import {
  CURATED_ARDUINO_LIBRARIES,
  detectMissingLibraries,
  type CompilerArchitecture,
  type CuratedArduinoLibrary,
  type ProjectLibraryDependency,
  type ResolvedLibraryRecord,
} from '@/features/compiler/types/compiler.types';
import type { CompileSourceFile } from '@/server/compiler/core/compiler.interface';

export interface LibraryResolutionResult {
  ok: boolean;
  resolved: ResolvedLibraryRecord[];
  missingDeclaredInSource: CuratedArduinoLibrary[];
  errors: string[];
  warnings: string[];
}

const CURATED_BY_LOWER = new Map<string, CuratedArduinoLibrary>(
  CURATED_ARDUINO_LIBRARIES.map((lib) => [lib.name.toLowerCase(), lib])
);

const ARBITRARY_URL_RE = /(?:https?:\/\/|git\+|ssh:\/\/|\.git\b|\.\.)/i;

/**
 * Validates and resolves project library dependencies strictly against the curated,
 * version-pinned allowlist and the libraries genuinely installed in the compiler worker.
 * Never downloads arbitrary packages or URLs at compile time.
 */
export function resolveProjectLibraries(input: {
  architecture: CompilerArchitecture;
  requestedLibraries: ProjectLibraryDependency[];
  installedLibraries: ProjectLibraryDependency[];
  files: CompileSourceFile[];
}): LibraryResolutionResult {
  const installedMap = new Map<string, string>();
  for (const lib of input.installedLibraries) {
    installedMap.set(lib.name.toLowerCase(), lib.version);
  }

  const resolved: ResolvedLibraryRecord[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  for (const req of input.requestedLibraries) {
    const normalized = req.name.trim().toLowerCase();
    if (ARBITRARY_URL_RE.test(req.name) || ARBITRARY_URL_RE.test(req.version)) {
      errors.push(`Blocked unverified library specification "${req.name}". Arbitrary URLs and remote repositories are forbidden.`);
      resolved.push({
        name: req.name,
        version: req.version,
        resolvedVersion: req.version,
        builtIn: false,
        installed: false,
        compatible: false,
        provenance: 'blocked-unverified-source',
        status: 'unlisted',
      });
      continue;
    }

    if (seen.has(normalized)) {
      errors.push(`Duplicate library entry detected: "${req.name}".`);
      continue;
    }
    seen.add(normalized);

    const curated = CURATED_BY_LOWER.get(normalized);
    if (!curated) {
      errors.push(`Library "${req.name}" is not in the curated ORI V STUDIO allowlist.`);
      resolved.push({
        name: req.name,
        version: req.version,
        resolvedVersion: req.version,
        builtIn: false,
        installed: false,
        compatible: false,
        provenance: 'unlisted',
        status: 'unlisted',
      });
      continue;
    }

    const compatible =
      input.architecture === 'unsupported'
        ? false
        : curated.architectures.includes(input.architecture);

    if (!compatible) {
      errors.push(
        `Library "${curated.name}" does not support target architecture "${input.architecture}".`
      );
      resolved.push({
        name: curated.name,
        version: req.version,
        resolvedVersion: curated.version,
        builtIn: Boolean(curated.builtIn),
        installed: Boolean(curated.builtIn || installedMap.has(normalized)),
        compatible: false,
        provenance: curated.provenance,
        status: 'incompatible_architecture',
      });
      continue;
    }

    if (curated.builtIn) {
      resolved.push({
        name: curated.name,
        version: req.version,
        resolvedVersion: curated.version,
        builtIn: true,
        installed: true,
        compatible: true,
        provenance: curated.provenance,
        status: 'resolved',
      });
      continue;
    }

    const installedVersion = installedMap.get(normalized);
    if (!installedVersion) {
      errors.push(
        `Library "${curated.name}@${req.version}" is not pre-installed in the isolated compiler worker environment.`
      );
      resolved.push({
        name: curated.name,
        version: req.version,
        resolvedVersion: curated.version,
        builtIn: false,
        installed: false,
        compatible: true,
        provenance: curated.provenance,
        status: 'missing_in_worker',
      });
      continue;
    }

    if (installedVersion !== req.version) {
      warnings.push(
        `Library "${curated.name}" requested v${req.version}; using worker-pinned v${installedVersion} (${curated.provenance}).`
      );
    }

    resolved.push({
      name: curated.name,
      version: req.version,
      resolvedVersion: installedVersion,
      builtIn: false,
      installed: true,
      compatible: true,
      provenance: curated.provenance,
      status: 'resolved',
    });
  }

  const missingDeclaredInSource = detectMissingLibraries(
    input.files.map((f) => ({ name: f.path, content: f.content })),
    input.requestedLibraries
  );

  for (const missing of missingDeclaredInSource) {
    warnings.push(
      `Source includes <${missing.header}> (${missing.name}@${missing.version}) without declaring it in project dependencies.`
    );
  }

  return {
    ok: errors.length === 0,
    resolved,
    missingDeclaredInSource,
    errors,
    warnings,
  };
}
