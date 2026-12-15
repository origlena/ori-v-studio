import type { CompilerDiagnostic } from '../types/compiler.types';

export interface MonacoMarkerPayload {
  severity: number;
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
  message: string;
  source: string;
  code?: string;
}

/**
 * Matches a compiler diagnostic's file path to a project file name/path
 * (handles both exact relative paths like `src/sensors.cpp` and basenames).
 */
export function doesDiagnosticMatchFile(
  diagnosticFile: string,
  projectFileName: string
): boolean {
  const d = diagnosticFile.replace(/\\/g, '/').toLowerCase();
  const p = projectFileName.replace(/\\/g, '/').toLowerCase();
  if (d === p) return true;
  const dBase = d.split('/').pop() ?? d;
  const pBase = p.split('/').pop() ?? p;
  return dBase === pBase;
}

/**
 * Converts real compiler diagnostics into Monaco IMarkerData payloads for a specific file.
 * Monaco severity constants: Error = 8, Warning = 4, Info = 2.
 */
export function buildMonacoMarkersForFile(
  diagnostics: CompilerDiagnostic[],
  fileName: string
): MonacoMarkerPayload[] {
  return diagnostics
    .filter((diag) => doesDiagnosticMatchFile(diag.file, fileName))
    .map((diag) => {
      const severity =
        diag.severity === 'error' ? 8 : diag.severity === 'warning' ? 4 : 2;
      const startLine = Math.max(1, diag.line);
      const startCol = Math.max(1, diag.column);
      return {
        severity,
        startLineNumber: startLine,
        startColumn: startCol,
        endLineNumber: startLine,
        endColumn: startCol + 4,
        message: diag.code ? `${diag.message} [${diag.code}]` : diag.message,
        source: 'ORI V Compiler',
        ...(diag.code ? { code: diag.code } : {}),
      };
    });
}
