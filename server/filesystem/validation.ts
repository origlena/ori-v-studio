import { z } from 'zod';
import { ALLOWED_MIME_TYPES } from '@/lib/firebase/collections';
import type { VfsContentEncoding, VfsFileCategory } from './types';
import { extractFileExtension } from './path-utils';

export interface FileTypeDefinition {
  extension: string;
  category: VfsFileCategory;
  mimeType: string;
  isBinary: boolean;
}

const INITIAL_FILE_TYPES: readonly FileTypeDefinition[] = [
  // Web
  { extension: 'html', category: 'web', mimeType: 'text/html', isBinary: false },
  { extension: 'htm', category: 'web', mimeType: 'text/html', isBinary: false },
  { extension: 'css', category: 'web', mimeType: 'text/css', isBinary: false },
  // Scripts
  { extension: 'js', category: 'script', mimeType: 'text/javascript', isBinary: false },
  { extension: 'mjs', category: 'script', mimeType: 'text/javascript', isBinary: false },
  { extension: 'cjs', category: 'script', mimeType: 'text/javascript', isBinary: false },
  { extension: 'ts', category: 'script', mimeType: 'text/typescript', isBinary: false },
  { extension: 'tsx', category: 'script', mimeType: 'text/tsx', isBinary: false },
  { extension: 'jsx', category: 'script', mimeType: 'text/jsx', isBinary: false },
  // Data / Config
  { extension: 'json', category: 'data', mimeType: 'application/json', isBinary: false },
  { extension: 'yaml', category: 'config', mimeType: 'application/yaml', isBinary: false },
  { extension: 'yml', category: 'config', mimeType: 'application/yaml', isBinary: false },
  { extension: 'xml', category: 'data', mimeType: 'application/xml', isBinary: false },
  { extension: 'toml', category: 'config', mimeType: 'application/toml', isBinary: false },
  { extension: 'ini', category: 'config', mimeType: 'text/plain', isBinary: false },
  { extension: 'env', category: 'config', mimeType: 'text/plain', isBinary: false },
  // Documentation / Text
  { extension: 'md', category: 'documentation', mimeType: 'text/markdown', isBinary: false },
  { extension: 'txt', category: 'text', mimeType: 'text/plain', isBinary: false },
  // Embedded / Firmware C & C++
  { extension: 'c', category: 'firmware', mimeType: 'text/x-c', isBinary: false },
  { extension: 'cpp', category: 'firmware', mimeType: 'text/x-c++src', isBinary: false },
  { extension: 'cc', category: 'firmware', mimeType: 'text/x-c++src', isBinary: false },
  { extension: 'cxx', category: 'firmware', mimeType: 'text/x-c++src', isBinary: false },
  { extension: 'h', category: 'firmware', mimeType: 'text/x-chdr', isBinary: false },
  { extension: 'hpp', category: 'firmware', mimeType: 'text/x-c++hdr', isBinary: false },
  { extension: 'hh', category: 'firmware', mimeType: 'text/x-c++hdr', isBinary: false },
  { extension: 'ino', category: 'firmware', mimeType: 'text/x-arduino', isBinary: false },
  // Vector
  { extension: 'svg', category: 'vector', mimeType: 'image/svg+xml', isBinary: false },
  // Explicit Binary Assets
  { extension: 'png', category: 'binary', mimeType: 'image/png', isBinary: true },
  { extension: 'jpg', category: 'binary', mimeType: 'image/jpeg', isBinary: true },
  { extension: 'jpeg', category: 'binary', mimeType: 'image/jpeg', isBinary: true },
  { extension: 'webp', category: 'binary', mimeType: 'image/webp', isBinary: true },
  { extension: 'gif', category: 'binary', mimeType: 'image/gif', isBinary: true },
  { extension: 'ico', category: 'binary', mimeType: 'image/x-icon', isBinary: true },
  { extension: 'pdf', category: 'binary', mimeType: 'application/pdf', isBinary: true },
  { extension: 'wasm', category: 'binary', mimeType: 'application/wasm', isBinary: true },
  { extension: 'bin', category: 'binary', mimeType: 'application/octet-stream', isBinary: true },
  { extension: 'hex', category: 'firmware', mimeType: 'text/plain', isBinary: false },
  { extension: 'woff2', category: 'binary', mimeType: 'font/woff2', isBinary: true },
];

const fileTypeRegistry = new Map<string, FileTypeDefinition>(
  INITIAL_FILE_TYPES.map((def) => [def.extension, def])
);

const DISALLOWED_EXECUTABLE_EXTENSIONS = new Set([
  'exe',
  'dll',
  'msi',
  'bat',
  'cmd',
  'com',
  'scr',
  'ps1',
  'vbs',
  'pif',
]);

/**
 * Allows future phases to register additional language/tool file types without
 * rewriting the VFS engine.
 */
export function registerFileType(definition: FileTypeDefinition): void {
  const ext = definition.extension.trim().toLowerCase().replace(/^\./, '');
  if (!ext || DISALLOWED_EXECUTABLE_EXTENSIONS.has(ext)) {
    throw new Error(`Cannot register disallowed or empty extension: "${definition.extension}"`);
  }
  fileTypeRegistry.set(ext, { ...definition, extension: ext });
}

export function listRegisteredFileTypes(): FileTypeDefinition[] {
  return Array.from(fileTypeRegistry.values());
}

export function resolveFileType(
  fileName: string,
  options?: {
    requestedMimeType?: string;
    requestedIsBinary?: boolean;
  }
):
  | {
      ok: true;
      extension: string;
      category: VfsFileCategory;
      mimeType: string;
      isBinary: boolean;
      contentEncoding: VfsContentEncoding;
    }
  | { ok: false; code: string; error: string } {
  const extension = extractFileExtension(fileName);

  if (extension && DISALLOWED_EXECUTABLE_EXTENSIONS.has(extension)) {
    return {
      ok: false,
      code: 'DISALLOWED_FILE_TYPE',
      error: `Executable binary file extension ".${extension}" is not permitted in the Virtual File System.`,
    };
  }

  const registered = extension ? fileTypeRegistry.get(extension) : undefined;
  const requestedBinary = options?.requestedIsBinary;
  const requestedMime = options?.requestedMimeType?.trim().toLowerCase();

  if (registered) {
    if (requestedBinary !== undefined && requestedBinary !== registered.isBinary) {
      return {
        ok: false,
        code: 'BINARY_POLICY_MISMATCH',
        error: registered.isBinary
          ? `Files with extension ".${extension}" must be stored as binary (base64).`
          : `Files with extension ".${extension}" are text files and cannot be uploaded as binary.`,
      };
    }

    if (registered.isBinary && requestedMime && requestedMime !== registered.mimeType) {
      if (!ALLOWED_MIME_TYPES.VFS_BINARY.includes(requestedMime)) {
        return {
          ok: false,
          code: 'UNSUPPORTED_BINARY_MIME',
          error: `Binary MIME type "${requestedMime}" is not permitted.`,
        };
      }
    }

    return {
      ok: true,
      extension,
      category: registered.category,
      mimeType: registered.mimeType,
      isBinary: registered.isBinary,
      contentEncoding: registered.isBinary ? 'base64' : 'utf-8',
    };
  }

  // Unregistered extension: explicit binary uploads require an allowlisted binary MIME type
  if (requestedBinary) {
    const mime = requestedMime || 'application/octet-stream';
    if (!ALLOWED_MIME_TYPES.VFS_BINARY.includes(mime)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_BINARY_MIME',
        error: `Binary MIME type "${mime}" is not permitted.`,
      };
    }
    return {
      ok: true,
      extension,
      category: 'binary',
      mimeType: mime,
      isBinary: true,
      contentEncoding: 'base64',
    };
  }

  // Future-ready extensible UTF-8 text file fallback (e.g., .py, .rs, .go, .glsl, Makefile, .gitignore)
  return {
    ok: true,
    extension,
    category: 'text',
    mimeType:
      requestedMime && requestedMime.startsWith('text/')
        ? requestedMime
        : 'text/plain',
    isBinary: false,
    contentEncoding: 'utf-8',
  };
}

/**
 * Decodes incoming content payload strictly according to text vs binary policy.
 * Rejects NUL bytes inside UTF-8 text files and invalid base64 for binary files.
 */
export function decodeFileContentPayload(input: {
  content: string;
  isBinary: boolean;
  encoding?: VfsContentEncoding;
}): { ok: true; buffer: Buffer; encoding: VfsContentEncoding } | { ok: false; code: string; error: string } {
  const expectedEncoding: VfsContentEncoding = input.isBinary ? 'base64' : 'utf-8';
  if (input.encoding && input.encoding !== expectedEncoding) {
    return {
      ok: false,
      code: 'ENCODING_MISMATCH',
      error: input.isBinary
        ? 'Binary files must use "base64" contentEncoding.'
        : 'Text files must use "utf-8" contentEncoding.',
    };
  }

  if (input.isBinary) {
    const trimmed = input.content.replace(/\s+/g, '');
    if (trimmed.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) {
      return {
        ok: false,
        code: 'INVALID_BASE64_CONTENT',
        error: 'Binary file content must be valid base64.',
      };
    }
    if (trimmed.length % 4 !== 0) {
      return {
        ok: false,
        code: 'INVALID_BASE64_CONTENT',
        error: 'Binary file content has invalid base64 padding.',
      };
    }
    return {
      ok: true,
      buffer: Buffer.from(trimmed, 'base64'),
      encoding: 'base64',
    };
  }

  if (input.content.includes('\0')) {
    return {
      ok: false,
      code: 'BINARY_DATA_IN_TEXT_FILE',
      error: 'Text files cannot contain null bytes (NUL). Upload binary content with a permitted binary extension.',
    };
  }

  return {
    ok: true,
    buffer: Buffer.from(input.content, 'utf8'),
    encoding: 'utf-8',
  };
}

export const directoryIdParamSchema = z
  .string()
  .regex(/^dir_[a-f0-9]{16}$/, 'Invalid directory ID format.');

export const fileIdParamSchema = z
  .string()
  .regex(/^file_[a-f0-9]{16}$/, 'Invalid file ID format.');

export const operationIdParamSchema = z
  .string()
  .regex(/^vfsop_[a-f0-9]{16}$/, 'Invalid filesystem operation ID format.');

export const IMMUTABLE_VFS_FIELDS = new Set([
  'fileId',
  'directoryId',
  'ownerUid',
  'ownerId',
  'projectId',
  'storageKey',
  'contentHash',
  'contentRevisionId',
  'version',
  'createdAt',
  'updatedAt',
  'size',
]);

export function findImmutableVfsFields(
  rawBody: unknown,
  allowedKeys: readonly string[] = []
): string[] {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return [];
  }
  const allowed = new Set(allowedKeys);
  return Object.keys(rawBody as Record<string, unknown>).filter(
    (key) => IMMUTABLE_VFS_FIELDS.has(key) && !allowed.has(key)
  );
}

export const createDirectoryRequestSchema = z
  .object({
    name: z.string().min(1).max(120),
    parentDirectoryId: directoryIdParamSchema.nullable().optional(),
  })
  .strict();

export const updateDirectoryRequestSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    parentDirectoryId: directoryIdParamSchema.nullable().optional(),
    expectedVersion: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (val) => val.name !== undefined || val.parentDirectoryId !== undefined,
    { message: 'Provide at least "name" or "parentDirectoryId" to update a directory.' }
  );

export const createFileRequestSchema = z
  .object({
    name: z.string().min(1).max(120),
    directoryId: directoryIdParamSchema.nullable().optional(),
    content: z.string().optional(),
    contentEncoding: z.enum(['utf-8', 'base64']).optional(),
    mimeType: z.string().min(3).max(120).optional(),
    isBinary: z.boolean().optional(),
  })
  .strict();

export const updateFileMetadataRequestSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    directoryId: directoryIdParamSchema.nullable().optional(),
    expectedVersion: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (val) => val.name !== undefined || val.directoryId !== undefined,
    { message: 'Provide at least "name" or "directoryId" to update a file.' }
  );

export const updateFileContentRequestSchema = z
  .object({
    content: z.string(),
    contentEncoding: z.enum(['utf-8', 'base64']).optional(),
    mimeType: z.string().min(3).max(120).optional(),
    expectedVersion: z.number().int().positive().optional(),
  })
  .strict();

export const vfsCopyRequestSchema = z
  .object({
    kind: z.enum(['file', 'directory']),
    sourceId: z.string().min(4).max(64),
    targetProjectId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{4,64}$/, 'Invalid targetProjectId.')
      .optional(),
    targetDirectoryId: directoryIdParamSchema.nullable().optional(),
    newName: z.string().min(1).max(120).optional(),
    idempotencyKey: z
      .string()
      .min(4)
      .max(120)
      .regex(/^[a-zA-Z0-9._:-]+$/)
      .optional(),
    retryOperationId: operationIdParamSchema.optional(),
  })
  .strict();

export const vfsMoveRequestSchema = z
  .object({
    kind: z.enum(['file', 'directory']),
    sourceId: z.string().min(4).max(64),
    targetDirectoryId: directoryIdParamSchema.nullable(),
    newName: z.string().min(1).max(120).optional(),
    expectedVersion: z.number().int().positive().optional(),
  })
  .strict();

export const vfsDiffRequestSchema = z
  .object({
    sourceFileId: fileIdParamSchema.optional(),
    targetFileId: fileIdParamSchema.optional(),
    sourceText: z.string().optional(),
    targetText: z.string().optional(),
    sourceLabel: z.string().min(1).max(160).optional(),
    targetLabel: z.string().min(1).max(160).optional(),
  })
  .strict()
  .refine(
    (val) =>
      (val.sourceFileId !== undefined && val.targetFileId !== undefined) ||
      (val.sourceFileId !== undefined && val.targetText !== undefined) ||
      (val.sourceText !== undefined && val.targetText !== undefined),
    {
      message:
        'Provide either (sourceFileId + targetFileId), (sourceFileId + targetText), or (sourceText + targetText).',
    }
  );

export const vfsDeleteRequestSchema = z
  .object({
    recursive: z.boolean().optional(),
    retryJobId: z
      .string()
      .regex(/^vfsdel_[a-f0-9]{16}$/, 'Invalid retryJobId format.')
      .optional(),
  })
  .strict();

export const vfsTreeQuerySchema = z.object({
  directoryId: directoryIdParamSchema.optional(),
  maxDepth: z.coerce.number().int().min(1).max(20).optional(),
  includeHidden: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => (typeof v === 'boolean' ? v : v === 'true'))
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).max(200).optional(),
});

export const vfsListQuerySchema = z.object({
  directoryId: z.union([directoryIdParamSchema, z.literal('root')]).optional(),
  search: z.string().max(120).optional(),
  extension: z.string().max(24).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).max(200).optional(),
});
