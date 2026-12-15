import { createHash, randomBytes } from 'node:crypto';
import { STORAGE_PATHS } from '@/lib/firebase/collections';
import { DEFAULT_VFS_CONFIG, type VfsDirectoryDocument } from './types';

const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

const PROJECT_ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;
const DIRECTORY_ID_PATTERN = /^dir_[a-f0-9]{16}$/;
const FILE_ID_PATTERN = /^file_[a-f0-9]{16}$/;
const CONTENT_REV_ID_PATTERN = /^crev_[a-f0-9]{16}$/;
const VFS_STORAGE_KEY_PATTERN =
  /^projects\/([a-zA-Z0-9_-]{4,64})\/vfs\/(file_[a-f0-9]{16})\/(crev_[a-f0-9]{16})$/;

// Invisible / bidi / format control characters that can spoof filenames or hide traversal
const DISALLOWED_CONTROL_OR_BIDI_REGEX =
  /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

const ENCODED_TRAVERSAL_REGEX =
  /%(?:00|2e|2f|5c|25(?:00|2e|2f|5c))/i;

const DRIVE_OR_UNC_PREFIX_REGEX = /^(?:[a-zA-Z]:|\\\\|\/\/)/;

export interface PathValidationResult {
  ok: true;
  name: string;
  normalizedName: string;
}

export interface PathValidationFailure {
  ok: false;
  code:
    | 'INVALID_PATH'
    | 'PATH_TRAVERSAL_DETECTED'
    | 'NULL_BYTE_DETECTED'
    | 'ABSOLUTE_PATH_FORBIDDEN'
    | 'RESERVED_NAME_FORBIDDEN'
    | 'SEGMENT_TOO_LONG'
    | 'PATH_DEPTH_EXCEEDED';
  error: string;
}

export function generateDirectoryId(): string {
  return `dir_${randomBytes(8).toString('hex')}`;
}

export function generateFileId(): string {
  return `file_${randomBytes(8).toString('hex')}`;
}

export function generateContentRevisionId(): string {
  return `crev_${randomBytes(8).toString('hex')}`;
}

export function generateVfsOperationId(): string {
  return `vfsop_${randomBytes(8).toString('hex')}`;
}

export function generateVfsDeletionJobId(): string {
  return `vfsdel_${randomBytes(8).toString('hex')}`;
}

export function computeSha256Hex(buffer: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Normalizes a directory or file entry name using Unicode NFC + case folding
 * for deterministic duplicate-sibling detection across platforms and encodings.
 */
export function normalizeEntryName(rawName: string): string {
  return rawName.normalize('NFC').trim().toLowerCase();
}

/**
 * Validates a single directory or file name (NOT a multi-segment path).
 * Rejects path separators, traversal sequences, encoded/double-encoded traversal,
 * null bytes, control/bidi characters, Windows reserved names, and excessive length.
 */
export function validateEntryName(
  rawName: unknown,
  options?: { maxLength?: number }
): PathValidationResult | PathValidationFailure {
  if (typeof rawName !== 'string') {
    return {
      ok: false,
      code: 'INVALID_PATH',
      error: 'Entry name must be a non-empty string.',
    };
  }

  if (rawName.includes('\0') || /%00/i.test(rawName)) {
    return {
      ok: false,
      code: 'NULL_BYTE_DETECTED',
      error: 'Null bytes are forbidden in file and directory names.',
    };
  }

  const nfc = rawName.normalize('NFC');
  if (DISALLOWED_CONTROL_OR_BIDI_REGEX.test(nfc)) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      error: 'Entry name contains disallowed control or invisible Unicode characters.',
    };
  }

  if (ENCODED_TRAVERSAL_REGEX.test(nfc)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_DETECTED',
      error: 'Encoded path traversal sequences are forbidden.',
    };
  }

  // Also test iterative URL decoding up to 2 passes to catch double-encoded attacks
  let decodedProbe = nfc;
  for (let pass = 0; pass < 2; pass++) {
    try {
      const next = decodeURIComponent(decodedProbe);
      if (next === decodedProbe) break;
      decodedProbe = next;
    } catch {
      break;
    }
    if (
      decodedProbe.includes('\0') ||
      decodedProbe.includes('/') ||
      decodedProbe.includes('\\') ||
      decodedProbe === '.' ||
      decodedProbe === '..' ||
      decodedProbe.includes('..')
    ) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_DETECTED',
        error: 'Encoded path traversal or separator sequences are forbidden.',
      };
    }
  }

  if (nfc.startsWith('/') || nfc.startsWith('\\') || DRIVE_OR_UNC_PREFIX_REGEX.test(nfc)) {
    return {
      ok: false,
      code: 'ABSOLUTE_PATH_FORBIDDEN',
      error: 'Absolute host or drive paths are forbidden.',
    };
  }

  const trimmed = nfc.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      error: 'Entry name cannot be empty or whitespace-only.',
    };
  }

  const maxLength = options?.maxLength ?? DEFAULT_VFS_CONFIG.maxSegmentLength;
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      code: 'SEGMENT_TOO_LONG',
      error: `Entry name must not exceed ${maxLength} characters.`,
    };
  }

  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_DETECTED',
      error: 'Entry name must not contain slash or backslash path separators.',
    };
  }

  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_DETECTED',
      error: 'Relative traversal segments (".", "..") are forbidden.',
    };
  }

  if (/[<>:"|?*]/.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      error: 'Entry name contains invalid filesystem characters (< > : " | ? *).',
    };
  }

  if (trimmed.endsWith('.') || trimmed.endsWith(' ')) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      error: 'Entry name cannot end with a dot or trailing space.',
    };
  }

  const baseNameLower = trimmed.split('.')[0]?.toLowerCase() ?? '';
  if (WINDOWS_RESERVED_NAMES.has(baseNameLower)) {
    return {
      ok: false,
      code: 'RESERVED_NAME_FORBIDDEN',
      error: `Reserved device name "${trimmed}" is not permitted.`,
    };
  }

  return {
    ok: true,
    name: trimmed,
    normalizedName: normalizeEntryName(trimmed),
  };
}

/**
 * Validates and normalizes a virtual path string (e.g., "src/drivers/sensor.cpp").
 * Virtual paths are ALWAYS relative to the project root, never host paths.
 */
export function validateVirtualPath(
  rawPath: unknown,
  options?: { maxDepth?: number; maxSegmentLength?: number }
):
  | { ok: true; segments: string[]; normalizedPath: string }
  | PathValidationFailure {
  if (typeof rawPath !== 'string') {
    return {
      ok: false,
      code: 'INVALID_PATH',
      error: 'Virtual path must be a string.',
    };
  }

  if (rawPath.includes('\0') || /%00/i.test(rawPath)) {
    return {
      ok: false,
      code: 'NULL_BYTE_DETECTED',
      error: 'Null bytes are forbidden in virtual paths.',
    };
  }

  if (ENCODED_TRAVERSAL_REGEX.test(rawPath)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_DETECTED',
      error: 'Encoded path traversal sequences are forbidden.',
    };
  }

  if (
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\') ||
    DRIVE_OR_UNC_PREFIX_REGEX.test(rawPath)
  ) {
    return {
      ok: false,
      code: 'ABSOLUTE_PATH_FORBIDDEN',
      error: 'Absolute paths are forbidden in the Virtual File System.',
    };
  }

  if (rawPath.includes('\\')) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_DETECTED',
      error: 'Backslash separators are forbidden; use forward slashes ("/") only.',
    };
  }

  const trimmed = rawPath.normalize('NFC').trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      error: 'Virtual path cannot be empty.',
    };
  }

  const rawSegments = trimmed.split('/');
  if (rawSegments.some((seg) => seg.length === 0)) {
    return {
      ok: false,
      code: 'INVALID_PATH',
      error: 'Virtual path cannot contain empty segments or leading/trailing slashes.',
    };
  }

  const maxDepth = options?.maxDepth ?? DEFAULT_VFS_CONFIG.maxPathDepth;
  if (rawSegments.length > maxDepth) {
    return {
      ok: false,
      code: 'PATH_DEPTH_EXCEEDED',
      error: `Virtual path exceeds maximum depth of ${maxDepth} levels.`,
    };
  }

  const validatedSegments: string[] = [];
  for (const segment of rawSegments) {
    const res = validateEntryName(segment, {
      maxLength: options?.maxSegmentLength,
    });
    if (!res.ok) return res;
    validatedSegments.push(res.name);
  }

  return {
    ok: true,
    segments: validatedSegments,
    normalizedPath: validatedSegments.join('/'),
  };
}

/**
 * Constructs a canonical, server-controlled Firebase Storage object key strictly
 * isolated to `projects/{projectId}/vfs/{fileId}/{contentRevisionId}`.
 * NEVER incorporates user-supplied filenames or virtual paths.
 */
export function buildVfsStorageKey(
  projectId: string,
  fileId: string,
  contentRevisionId: string
): string {
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(`Invalid projectId for VFS storage key: "${projectId}"`);
  }
  if (!FILE_ID_PATTERN.test(fileId)) {
    throw new Error(`Invalid fileId for VFS storage key: "${fileId}"`);
  }
  if (!CONTENT_REV_ID_PATTERN.test(contentRevisionId)) {
    throw new Error(
      `Invalid contentRevisionId for VFS storage key: "${contentRevisionId}"`
    );
  }
  return STORAGE_PATHS.projectVfsObject(projectId, fileId, contentRevisionId);
}

/**
 * Verifies that a storage key matches the strict VFS storage confinement pattern
 * and belongs exclusively to `expectedProjectId`.
 */
export function assertSafeVfsStorageKey(
  storageKey: string,
  expectedProjectId: string
): { projectId: string; fileId: string; contentRevisionId: string } {
  if (!storageKey || storageKey.includes('..') || storageKey.includes('\\') || storageKey.includes('\0')) {
    throw new Error('Unsafe VFS storage key detected.');
  }

  const match = VFS_STORAGE_KEY_PATTERN.exec(storageKey);
  if (!match) {
    throw new Error(`Storage key does not conform to canonical VFS storage path policy: "${storageKey}"`);
  }

  const [, keyProjectId, fileId, contentRevisionId] = match;
  if (keyProjectId !== expectedProjectId) {
    throw new Error(
      `Cross-project storage key access denied: key belongs to "${keyProjectId}", expected "${expectedProjectId}".`
    );
  }

  return {
    projectId: keyProjectId,
    fileId,
    contentRevisionId,
  };
}

export function isValidDirectoryId(id: string): boolean {
  return DIRECTORY_ID_PATTERN.test(id);
}

export function isValidFileId(id: string): boolean {
  return FILE_ID_PATTERN.test(id);
}

/**
 * Resolves a virtual display path (e.g. "src/drivers/imu.cpp") for a directory
 * or file by walking parent directory IDs with strict cycle protection.
 */
export function buildVirtualPathForDirectory(
  directoryId: string | null,
  directoriesById: ReadonlyMap<string, VfsDirectoryDocument>,
  maxDepth = DEFAULT_VFS_CONFIG.maxPathDepth
): string {
  if (!directoryId) return '';

  const segments: string[] = [];
  const visited = new Set<string>();
  let currentId: string | null = directoryId;

  while (currentId) {
    if (visited.has(currentId) || segments.length > maxDepth + 4) {
      break;
    }
    visited.add(currentId);
    const dir = directoriesById.get(currentId);
    if (!dir) break;
    segments.push(dir.name);
    currentId = dir.parentDirectoryId;
  }

  return segments.reverse().join('/');
}

export function buildVirtualPathForFile(
  fileName: string,
  directoryId: string | null,
  directoriesById: ReadonlyMap<string, VfsDirectoryDocument>,
  maxDepth = DEFAULT_VFS_CONFIG.maxPathDepth
): string {
  const dirPath = buildVirtualPathForDirectory(directoryId, directoriesById, maxDepth);
  return dirPath ? `${dirPath}/${fileName}` : fileName;
}

export function extractFileExtension(fileName: string): string {
  const trimmed = fileName.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) {
    return '';
  }
  return trimmed.slice(lastDot + 1).toLowerCase();
}
