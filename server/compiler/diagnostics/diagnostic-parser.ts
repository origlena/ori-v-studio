import type {
  CompilerDiagnostic,
  DiagnosticSeverity,
  MemoryUsageReport,
} from '@/features/compiler/types/compiler.types';

/**
 * Strips temporary sandbox directory prefixes and host toolchain paths so
 * internal filesystem paths are never leaked to clients.
 */
export function sanitizeCompilerPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim();

  const sketchMatch = normalized.match(/\/oriv-build-[^/]+\/sketch\/(.+)$/);
  if (sketchMatch?.[1]) {
    const rel = sketchMatch[1];
    if (rel === 'sketch.ino') return 'sketch.ino';
    return rel;
  }

  const tmpMatch = normalized.match(/\/tmp\/oriv-build-[^/]+\/(.+)$/);
  if (tmpMatch?.[1]) {
    return tmpMatch[1];
  }

  const workOutMatch = normalized.match(/\/work-out\/(.+)$/);
  if (workOutMatch?.[1]) {
    return workOutMatch[1];
  }

  const pkgMatch = normalized.match(/\/packages\/(.+)$/);
  if (pkgMatch?.[1]) {
    return `<toolchain>/${pkgMatch[1]}`;
  }

  const libMatch = normalized.match(/\/libraries\/(.+)$/);
  if (libMatch?.[1]) {
    return `<library>/${libMatch[1]}`;
  }

  if (normalized.startsWith('/')) {
    return normalized.split('/').pop() || 'sketch.ino';
  }
  return normalized;
}

export function sanitizeCompilerLogLine(line: string): string {
  return line
    .replace(/\/tmp\/oriv-build-[a-zA-Z0-9_-]+\/sketch\//g, '')
    .replace(/\/tmp\/oriv-build-[a-zA-Z0-9_-]+\//g, '<workspace>/')
    .replace(/\/tmp\/oriv-container-out-[a-zA-Z0-9_-]+\//g, '<artifacts>/')
    .replace(/\/work-out\//g, '<artifacts>/')
    .replace(/\/opt\/oriv-toolchain\/data\/packages\//g, '<toolchain>/')
    .replace(/\/opt\/oriv-toolchain\/user\/libraries\//g, '<libraries>/')
    .replace(/\/opt\/oriv-toolchain\//g, '<toolchain>/');
}

function mapSeverity(raw: string): DiagnosticSeverity {
  const lower = raw.toLowerCase();
  if (lower.includes('error')) return 'error';
  if (lower.includes('warning')) return 'warning';
  return 'info';
}

/**
 * Parses real GCC / AVR-GCC / Xtensa-GCC / Arduino CLI stderr & stdout lines into
 * structured diagnostics with accurate file, line, column, severity, and message.
 */
export function parseCompilerDiagnostics(
  rawOutput: string,
  primaryFileName = 'sketch.ino'
): CompilerDiagnostic[] {
  const diagnostics: CompilerDiagnostic[] = [];
  const seen = new Set<string>();
  const lines = rawOutput.split(/\r?\n/);

  const gccRegex =
    /^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note):\s*(.+?)(?:\s+\[(-W[^\]]+)\])?$/i;

  const linkerUndefinedRegex =
    /^(.+?):(\d+):\s*undefined reference to\s+(.+)$/i;

  const ldErrorRegex = /^.+?ld(?:\.exe)?:\s*(.+)$/i;

  const cliErrorRegex = /^Error during build:\s*(.+)$/i;

  let index = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const gccMatch = trimmed.match(gccRegex);
    if (gccMatch) {
      const [, rawFile, lineStr, colStr, rawSev, message, warningCode] = gccMatch;
      const severity = mapSeverity(rawSev);
      let cleanFile = sanitizeCompilerPath(rawFile);
      if (cleanFile === 'sketch.ino' && primaryFileName && primaryFileName !== 'sketch.ino') {
        cleanFile = primaryFileName;
      }
      const line = Math.max(1, Number.parseInt(lineStr, 10) || 1);
      const column = Math.max(1, Number.parseInt(colStr || '1', 10) || 1);
      const cleanMessage = sanitizeCompilerLogLine(message.trim());
      const dedupeKey = `${severity}:${cleanFile}:${line}:${column}:${cleanMessage}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        diagnostics.push({
          id: `diag-${++index}`,
          severity,
          file: cleanFile,
          line,
          column,
          message: cleanMessage,
          code: warningCode,
          rawLine: sanitizeCompilerLogLine(trimmed),
        });
      }
      continue;
    }

    const linkerMatch = trimmed.match(linkerUndefinedRegex);
    if (linkerMatch) {
      const [, rawFile, lineStr, symbol] = linkerMatch;
      const cleanFile = sanitizeCompilerPath(rawFile);
      const line = Math.max(1, Number.parseInt(lineStr, 10) || 1);
      const message = `Undefined reference to ${symbol.trim()}`;
      const dedupeKey = `error:${cleanFile}:${line}:1:${message}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        diagnostics.push({
          id: `diag-${++index}`,
          severity: 'error',
          file: cleanFile,
          line,
          column: 1,
          message,
          code: 'LINKER_UNDEFINED_REF',
          rawLine: sanitizeCompilerLogLine(trimmed),
        });
      }
      continue;
    }

    const ldMatch = trimmed.match(ldErrorRegex);
    if (ldMatch && /region|overflowed|cannot find|multiple definition/i.test(ldMatch[1])) {
      const message = sanitizeCompilerLogLine(ldMatch[1].trim());
      const dedupeKey = `error:${primaryFileName}:1:1:${message}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        diagnostics.push({
          id: `diag-${++index}`,
          severity: 'error',
          file: primaryFileName,
          line: 1,
          column: 1,
          message,
          code: 'LINKER_ERROR',
          rawLine: sanitizeCompilerLogLine(trimmed),
        });
      }
      continue;
    }

    const cliMatch = trimmed.match(cliErrorRegex);
    if (cliMatch && diagnostics.every((d) => d.severity !== 'error')) {
      const message = sanitizeCompilerLogLine(cliMatch[1].trim());
      const dedupeKey = `error:${primaryFileName}:1:1:${message}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        diagnostics.push({
          id: `diag-${++index}`,
          severity: 'error',
          file: primaryFileName,
          line: 1,
          column: 1,
          message,
          code: 'ARDUINO_CLI_ERROR',
          rawLine: sanitizeCompilerLogLine(trimmed),
        });
      }
    }
  }

  return diagnostics.slice(0, 100);
}

/**
 * Extracts genuine Flash & RAM usage emitted by Arduino CLI after linking.
 */
export function parseMemoryUsageReport(
  rawOutput: string,
  fallbackFlashMax = 32256,
  fallbackRamMax = 2048
): MemoryUsageReport | undefined {
  const flashMatch = rawOutput.match(
    /Sketch uses\s+([\d,]+)\s+bytes\s+\((\d+)%\)\s+of program storage space\.\s+Maximum is\s+([\d,]+)\s+bytes/i
  );
  const ramMatch = rawOutput.match(
    /Global variables use\s+([\d,]+)\s+bytes\s+\((\d+)%\)\s+of dynamic memory.*?Maximum is\s+([\d,]+)\s+bytes/i
  );

  if (!flashMatch && !ramMatch) {
    return undefined;
  }

  const parseIntClean = (val?: string) =>
    val ? Number.parseInt(val.replace(/,/g, ''), 10) || 0 : 0;

  const flashBytes = parseIntClean(flashMatch?.[1]);
  const flashMaxBytes = parseIntClean(flashMatch?.[3]) || fallbackFlashMax;
  const flashPercent =
    flashMatch?.[2] !== undefined
      ? Number.parseInt(flashMatch[2], 10)
      : flashMaxBytes > 0
      ? Math.round((flashBytes / flashMaxBytes) * 100)
      : 0;

  const ramBytes = parseIntClean(ramMatch?.[1]);
  const ramMaxBytes = parseIntClean(ramMatch?.[3]) || fallbackRamMax;
  const ramPercent =
    ramMatch?.[2] !== undefined
      ? Number.parseInt(ramMatch[2], 10)
      : ramMaxBytes > 0
      ? Math.round((ramBytes / ramMaxBytes) * 100)
      : 0;

  return {
    flashBytes,
    flashMaxBytes,
    flashPercent,
    ramBytes,
    ramMaxBytes,
    ramPercent,
  };
}
