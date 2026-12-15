import fs from 'node:fs/promises';
import path from 'node:path';

export type WorkspacePathErrorCode =
  | 'INVALID_WORKSPACE_PATH'
  | 'PATH_TRAVERSAL_BLOCKED'
  | 'ABSOLUTE_PATH_BLOCKED'
  | 'SYMLINK_ESCAPE_BLOCKED';

export class WorkspacePathSecurityError extends Error {
  readonly code: WorkspacePathErrorCode;
  readonly status = 400 as const;

  constructor(code: WorkspacePathErrorCode, message: string) {
    super(message);
    this.name = 'WorkspacePathSecurityError';
    this.code = code;
  }
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Lexically validates a relative workspace path or working directory.
 * Rejects traversal (`..`), encoded traversal (`%2e`), absolute paths,
 * home prefixes (`~`), Windows drives, backslashes, and control characters.
 */
export function validateRelativeWorkspacePath(
  rawPath: string,
  options?: { allowDot?: boolean }
): string {
  const allowDot = options?.allowDot ?? false;
  const trimmed = rawPath.trim();

  if (trimmed === '') {
    if (allowDot) return '.';
    throw new WorkspacePathSecurityError('INVALID_WORKSPACE_PATH', 'Path must not be empty.');
  }

  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new WorkspacePathSecurityError(
      'INVALID_WORKSPACE_PATH',
      'Control characters or null bytes are forbidden in paths.'
    );
  }

  if (ENCODED_TRAVERSAL_RE.test(trimmed)) {
    throw new WorkspacePathSecurityError(
      'PATH_TRAVERSAL_BLOCKED',
      'Encoded path traversal or separator sequences are forbidden.'
    );
  }

  if (trimmed.includes('\\')) {
    throw new WorkspacePathSecurityError(
      'INVALID_WORKSPACE_PATH',
      'Backslashes are not permitted in workspace paths.'
    );
  }

  if (URI_SCHEME_RE.test(trimmed)) {
    throw new WorkspacePathSecurityError(
      'INVALID_WORKSPACE_PATH',
      'URI schemes are not allowed in workspace paths.'
    );
  }

  if (trimmed.startsWith('/') || trimmed.startsWith('~') || WINDOWS_DRIVE_RE.test(trimmed)) {
    throw new WorkspacePathSecurityError(
      'ABSOLUTE_PATH_BLOCKED',
      'Absolute or home-relative host paths are blocked.'
    );
  }

  if (trimmed === '.') {
    if (allowDot) return '.';
    throw new WorkspacePathSecurityError(
      'INVALID_WORKSPACE_PATH',
      'A concrete workspace file or directory path is required.'
    );
  }

  const normalized = trimmed.replace(/\/+$/, '');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.') {
      throw new WorkspacePathSecurityError(
        'INVALID_WORKSPACE_PATH',
        `Invalid empty or "." segment in workspace path "${rawPath}".`
      );
    }
    if (seg === '..') {
      throw new WorkspacePathSecurityError(
        'PATH_TRAVERSAL_BLOCKED',
        `Parent directory traversal ("..") is blocked in "${rawPath}".`
      );
    }
    if (!SAFE_SEGMENT_RE.test(seg)) {
      throw new WorkspacePathSecurityError(
        'INVALID_WORKSPACE_PATH',
        `Unsupported character in workspace path segment "${seg}".`
      );
    }
  }

  return segments.join('/');
}

/**
 * Resolves a validated relative workspace path against `workspaceRoot` on disk,
 * rejecting any symbolic link along the path or symlink escape outside `workspaceRoot`.
 */
export async function resolveConfinedWorkspacePath(
  workspaceRoot: string,
  rawRelativePath: string,
  options?: { allowDot?: boolean }
): Promise<{ relativePath: string; hostPath: string }> {
  const relativePath = validateRelativeWorkspacePath(rawRelativePath, options);

  const rootStat = await fs.lstat(workspaceRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkspacePathSecurityError(
      'SYMLINK_ESCAPE_BLOCKED',
      'Workspace root must be a real non-symlink directory.'
    );
  }

  const rootReal = await fs.realpath(workspaceRoot);
  if (relativePath === '.') {
    return { relativePath: '.', hostPath: rootReal };
  }

  const segments = relativePath.split('/');
  let cursor = rootReal;

  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const stat = await fs.lstat(cursor).catch(() => null);
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new WorkspacePathSecurityError(
          'SYMLINK_ESCAPE_BLOCKED',
          `Symbolic link detected at "${segment}"; symlink escapes are strictly blocked.`
        );
      }
      const realCursor = await fs.realpath(cursor);
      if (realCursor !== rootReal && !realCursor.startsWith(rootReal + path.sep)) {
        throw new WorkspacePathSecurityError(
          'SYMLINK_ESCAPE_BLOCKED',
          'Resolved path escaped confined workspace boundary.'
        );
      }
    }
  }

  const finalHostPath = path.resolve(rootReal, relativePath);
  if (finalHostPath !== rootReal && !finalHostPath.startsWith(rootReal + path.sep)) {
    throw new WorkspacePathSecurityError(
      'PATH_TRAVERSAL_BLOCKED',
      'Resolved path falls outside confined workspace root.'
    );
  }

  return {
    relativePath,
    hostPath: finalHostPath,
  };
}

/**
 * Recursively scans a materialized workspace directory and fails closed if any
 * symbolic link exists anywhere inside it.
 */
export async function assertNoSymlinksInDirectory(workspaceRoot: string): Promise<void> {
  const rootStat = await fs.lstat(workspaceRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkspacePathSecurityError(
      'SYMLINK_ESCAPE_BLOCKED',
      'Workspace root directory cannot be a symbolic link.'
    );
  }

  const stack: string[] = [workspaceRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new WorkspacePathSecurityError(
          'SYMLINK_ESCAPE_BLOCKED',
          `Symbolic link forbidden in workspace tree: ${entry.name}`
        );
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}
