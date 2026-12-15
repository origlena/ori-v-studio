import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  ProjectVisibility,
  TargetBoard,
} from '@/types';
import {
  containsUnsafeProjectContent,
  OPERATION_KEY_REGEX,
  projectFrameworkSchema,
  projectLanguageSchema,
  projectTypeSchema,
  workspaceRefSchema,
} from '@/server/projects/validation';
import {
  DEFAULT_RETENTION_MAX_SNAPSHOTS,
  DEFAULT_RETENTION_TTL_DAYS,
  type ProjectSnapshotDocument,
  type SnapshotDirectoryManifestEntry,
  type SnapshotFileManifestEntry,
  type SnapshotProjectConfig,
} from './types';
import type { ProjectMetadataSnapshot } from '@/server/projects/types';

export const SNAPSHOT_ID_REGEX = /^snap_[a-f0-9]{16}$/;
export const PERSISTENCE_JOB_ID_REGEX = /^pjob_[a-f0-9]{16}$/;
export const CONFLICT_ID_REGEX = /^conf_[a-f0-9]{16}$/;
export const SCHEDULE_ID_REGEX = /^sched_[a-f0-9]{16}$/;
export const SYNC_OP_ID_REGEX = /^[a-zA-Z0-9_.:-]{4,80}$/;

export function generateSnapshotId(): string {
  return `snap_${randomBytes(8).toString('hex')}`;
}

export function generatePersistenceJobId(): string {
  return `pjob_${randomBytes(8).toString('hex')}`;
}

export function generateConflictId(): string {
  return `conf_${randomBytes(8).toString('hex')}`;
}

export function generateScheduleId(): string {
  return `sched_${randomBytes(8).toString('hex')}`;
}

export function generateLeaseToken(): string {
  return `lease_${randomBytes(12).toString('hex')}`;
}

export function generateSaveOperationId(): string {
  return `sop_${randomBytes(8).toString('hex')}`;
}

export function generateSyncBatchId(): string {
  return `sync_${randomBytes(8).toString('hex')}`;
}

export const snapshotIdSchema = z
  .string()
  .trim()
  .regex(SNAPSHOT_ID_REGEX, 'Invalid snapshot ID format.');

export const persistenceJobIdSchema = z
  .string()
  .trim()
  .regex(PERSISTENCE_JOB_ID_REGEX, 'Invalid persistence job ID format.');

export const conflictIdSchema = z
  .string()
  .trim()
  .regex(CONFLICT_ID_REGEX, 'Invalid conflict ID format.');

export const idempotencyKeySchema = z
  .string()
  .trim()
  .regex(OPERATION_KEY_REGEX, 'Invalid idempotencyKey format.');

const IMMUTABLE_PERSISTENCE_FIELDS = new Set<string>([
  'ownerUid',
  'ownerId',
  'projectId',
  'authorUid',
  'snapshotId',
  'jobId',
  'conflictId',
  'integrityChecksum',
  'leaseToken',
  'leaseOwner',
  'systemRole',
  'role',
]);

export function findImmutablePersistenceFields(
  rawBody: unknown,
  allowFields?: string[]
): string[] {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return [];
  }
  const allowed = allowFields ? new Set(allowFields) : null;
  return Object.keys(rawBody as Record<string, unknown>).filter(
    (key) => IMMUTABLE_PERSISTENCE_FIELDS.has(key) && !(allowed && allowed.has(key))
  );
}

// ============================================================
// Module A — Autosave Validation
// ============================================================

const metadataPatchSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(300).optional(),
    workspaceId: workspaceRefSchema.nullable().optional(),
    projectType: projectTypeSchema.optional(),
    language: projectLanguageSchema.optional(),
    framework: projectFrameworkSchema.optional(),
    board: z.nativeEnum(TargetBoard).optional(),
    visibility: z.nativeEnum(ProjectVisibility).optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
    libraries: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(64),
          version: z.string().trim().min(1).max(24),
        })
      )
      .max(20)
      .optional(),
    mainFile: z.string().trim().min(1).max(96).optional(),
    circuitNodes: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
    wires: z.array(z.record(z.string(), z.unknown())).max(250).optional(),
  })
  .strict();

export const autosavePolicyPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    minIntervalMs: z.number().int().min(500).max(300_000).optional(),
    maxPendingOperations: z.number().int().min(1).max(100).optional(),
    createSnapshotEveryNSaves: z.number().int().min(0).max(500).optional(),
  })
  .strict();

export const autosaveRequestSchema = z
  .object({
    expectedVersion: z
      .number()
      .int()
      .min(1, 'expectedVersion must be a positive integer.'),
    mode: z.enum(['AUTOSAVE', 'MANUAL']).optional().default('AUTOSAVE'),
    idempotencyKey: idempotencyKeySchema.optional(),
    metadataPatch: metadataPatchSchema.optional(),
    fileRevisionRefs: z
      .array(
        z
          .object({
            fileId: z.string().trim().regex(/^file_[a-f0-9]{16}$/),
            contentRevisionId: z.string().trim().regex(/^crev_[a-f0-9]{16}$/),
            storageKey: z.string().trim().min(10).max(200),
            contentHash: z.string().trim().regex(/^[a-f0-9]{64}$/),
            version: z.number().int().min(1),
          })
          .strict()
      )
      .max(200)
      .optional(),
    directoryTreeRefs: z
      .array(
        z
          .object({
            directoryId: z.string().trim().regex(/^dir_[a-f0-9]{16}$/),
            parentDirectoryId: z
              .string()
              .trim()
              .regex(/^dir_[a-f0-9]{16}$/)
              .nullable(),
            name: z.string().trim().min(1).max(120),
            version: z.number().int().min(1),
          })
          .strict()
      )
      .max(200)
      .optional(),
    autosavePolicy: autosavePolicyPatchSchema.optional(),
    retryOperationId: z.string().trim().regex(/^sop_[a-f0-9]{16}$/).optional(),
  })
  .strict()
  .refine((val) => !containsUnsafeProjectContent(val.metadataPatch ?? {}), {
    message: 'Metadata patch contains disallowed executable content.',
  });

// ============================================================
// Module B — Snapshot Validation
// ============================================================

export const createSnapshotRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    notes: z.string().trim().max(300).optional().default(''),
    trigger: z.enum(['MANUAL', 'SCHEDULED', 'AUTOSAVE']).optional().default('MANUAL'),
    protected: z.boolean().optional().default(false),
    retentionTag: z.string().trim().min(1).max(40).nullable().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export const listSnapshotsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(128).optional(),
  status: z.enum(['PENDING', 'CREATING', 'COMPLETE', 'FAILED', 'CORRUPTED']).optional(),
  includeFailed: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export const updateSnapshotProtectionSchema = z
  .object({
    protected: z.boolean(),
    retentionTag: z.string().trim().min(1).max(40).nullable().optional(),
  })
  .strict();

// ============================================================
// Module C — History Validation
// ============================================================

export const listHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(128).optional(),
  includeRevisions: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v !== 'false'),
  includeFailed: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export const compareHistoryQuerySchema = z.object({
  fromSnapshotId: snapshotIdSchema,
  toSnapshotId: z.union([snapshotIdSchema, z.literal('LIVE')]).default('LIVE'),
  includeFileDiffs: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

// ============================================================
// Module D — Restore Validation
// ============================================================

export const restoreSnapshotRequestSchema = z
  .object({
    snapshotId: snapshotIdSchema,
    expectedVersion: z
      .number()
      .int()
      .min(1, 'expectedVersion is required to protect against concurrent updates.'),
    idempotencyKey: idempotencyKeySchema.optional(),
    retryJobId: persistenceJobIdSchema.optional(),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

// ============================================================
// Module E — Sync Validation
// ============================================================

const syncOperationSchema = z
  .object({
    operationId: z
      .string()
      .trim()
      .regex(SYNC_OP_ID_REGEX, 'Invalid sync operationId format.'),
    type: z.enum([
      'UPDATE_METADATA',
      'UPSERT_FILE_CONTENT',
      'CREATE_DIRECTORY',
      'DELETE_FILE',
      'REQUEST_SNAPSHOT',
    ]),
    expectedFileVersion: z.number().int().min(1).optional(),
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

export const syncRequestSchema = z
  .object({
    localVersion: z.number().int().min(0),
    expectedServerVersion: z.number().int().min(1),
    idempotencyKey: idempotencyKeySchema.optional(),
    operations: z.array(syncOperationSchema).max(50).default([]),
  })
  .strict();

// ============================================================
// Module F — Conflict Resolution Validation
// ============================================================

export const listConflictsQuerySchema = z.object({
  status: z.enum(['OPEN', 'RESOLVED', 'DISMISSED']).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(128).optional(),
});

export const resolveConflictRequestSchema = z
  .object({
    strategy: z.enum(['ACCEPT_SERVER', 'ACCEPT_CLIENT', 'MANUAL_MERGE']),
    expectedVersion: z
      .number()
      .int()
      .min(1, 'expectedVersion is required to safely resolve conflicts.'),
    mergedContent: z.string().max(1_048_576).optional(),
    mergedContentEncoding: z.enum(['utf-8', 'base64']).optional(),
    mergedMetadata: metadataPatchSchema.optional(),
    note: z.string().trim().max(240).optional(),
  })
  .strict()
  .refine((val) => !containsUnsafeProjectContent(val.mergedMetadata ?? {}), {
    message: 'Merged metadata contains disallowed executable content.',
  });

// ============================================================
// Module H — Retention & Backup Validation
// ============================================================

export const updateRetentionPolicyRequestSchema = z
  .object({
    maxSnapshots: z.number().int().min(1).max(200).optional(),
    retentionDays: z.number().int().min(1).max(3650).optional(),
    minRetainedSnapshots: z.number().int().min(1).max(50).optional(),
    autoSnapshotEnabled: z.boolean().optional(),
    autoSnapshotIntervalMinutes: z.number().int().min(5).max(10_080).optional(),
    protectPreRestoreSnapshots: z.boolean().optional(),
    runCleanupNow: z.boolean().optional().default(false),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .strict()
  .refine(
    (val) =>
      val.maxSnapshots === undefined ||
      val.minRetainedSnapshots === undefined ||
      val.minRetainedSnapshots <= val.maxSnapshots,
    {
      message: 'minRetainedSnapshots cannot exceed maxSnapshots.',
    }
  );

export function createDefaultRetentionPolicy(
  projectId: string,
  ownerUid: string,
  nowIso: string
) {
  return {
    projectId,
    ownerUid,
    maxSnapshots: DEFAULT_RETENTION_MAX_SNAPSHOTS,
    retentionDays: DEFAULT_RETENTION_TTL_DAYS,
    minRetainedSnapshots: 3,
    autoSnapshotEnabled: false,
    autoSnapshotIntervalMinutes: 60,
    protectPreRestoreSnapshots: true,
    lastCleanupAt: null,
    lastCleanupDeletedCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

// ============================================================
// Canonical Deterministic Snapshot Integrity Hashing
// ============================================================

function canonicalizeMetadata(meta: ProjectMetadataSnapshot) {
  return {
    board: meta.board,
    description: meta.description,
    framework: meta.framework,
    language: meta.language,
    mainFile: meta.mainFile ?? null,
    name: meta.name,
    projectType: meta.projectType,
    tags: [...meta.tags],
    visibility: meta.visibility,
    workspaceId: meta.workspaceId ?? null,
  };
}

function canonicalizeDirectories(dirs: SnapshotDirectoryManifestEntry[]) {
  return [...dirs]
    .sort((a, b) => a.directoryId.localeCompare(b.directoryId))
    .map((d) => ({
      directoryId: d.directoryId,
      name: d.name,
      normalizedName: d.normalizedName,
      parentDirectoryId: d.parentDirectoryId,
      path: d.path,
      version: d.version,
    }));
}

function canonicalizeFiles(files: SnapshotFileManifestEntry[]) {
  return [...files]
    .sort((a, b) => a.fileId.localeCompare(b.fileId))
    .map((f) => ({
      category: f.category,
      contentEncoding: f.contentEncoding,
      contentHash: f.contentHash,
      contentRevisionId: f.contentRevisionId,
      directoryId: f.directoryId,
      extension: f.extension,
      fileId: f.fileId,
      isBinary: f.isBinary,
      mimeType: f.mimeType,
      name: f.name,
      normalizedName: f.normalizedName,
      path: f.path,
      size: f.size,
      storageKey: f.storageKey,
      version: f.version,
    }));
}

export function computeSnapshotIntegrityChecksum(input: {
  snapshotId: string;
  projectId: string;
  ownerUid: string;
  schemaVersion: number;
  projectVersion: number;
  metadata: ProjectMetadataSnapshot;
  projectConfig: SnapshotProjectConfig;
  directories: SnapshotDirectoryManifestEntry[];
  files: SnapshotFileManifestEntry[];
}): string {
  const canonicalPayload = JSON.stringify({
    directories: canonicalizeDirectories(input.directories),
    files: canonicalizeFiles(input.files),
    metadata: canonicalizeMetadata(input.metadata),
    ownerUid: input.ownerUid,
    projectConfig: {
      board: input.projectConfig.board,
      circuitNodesCount: input.projectConfig.circuitNodes.length,
      circuitNodesHash: createHash('sha256')
        .update(JSON.stringify(input.projectConfig.circuitNodes))
        .digest('hex'),
      framework: input.projectConfig.framework,
      language: input.projectConfig.language,
      libraries: input.projectConfig.libraries,
      mainFile: input.projectConfig.mainFile,
      projectType: input.projectConfig.projectType,
      visibility: input.projectConfig.visibility,
      wiresCount: input.projectConfig.wires.length,
      wiresHash: createHash('sha256')
        .update(JSON.stringify(input.projectConfig.wires))
        .digest('hex'),
      workspaceId: input.projectConfig.workspaceId,
    },
    projectId: input.projectId,
    projectVersion: input.projectVersion,
    schemaVersion: input.schemaVersion,
    snapshotId: input.snapshotId,
  });

  return createHash('sha256').update(canonicalPayload).digest('hex');
}

export function verifySnapshotIntegrity(snapshot: ProjectSnapshotDocument): boolean {
  if (
    !snapshot ||
    typeof snapshot.integrityChecksum !== 'string' ||
    !/^[a-f0-9]{64}$/.test(snapshot.integrityChecksum)
  ) {
    return false;
  }

  const expected = computeSnapshotIntegrityChecksum({
    snapshotId: snapshot.snapshotId,
    projectId: snapshot.projectId,
    ownerUid: snapshot.ownerUid,
    schemaVersion: snapshot.schemaVersion,
    projectVersion: snapshot.projectVersion,
    metadata: snapshot.metadata,
    projectConfig: snapshot.projectConfig,
    directories: snapshot.directories,
    files: snapshot.files,
  });

  return expected === snapshot.integrityChecksum;
}
