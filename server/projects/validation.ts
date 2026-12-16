import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ProjectTemplateId,
  ProjectVisibility,
  TargetBoard,
} from '@/types';
import {
  MAX_PROJECT_TAGS,
  type ProjectFramework,
  type ProjectLanguage,
  type ProjectMetadataSnapshot,
  type ProjectRevisionRecord,
  type ProjectType,
} from './types';

export const PROJECT_ID_REGEX = /^[a-zA-Z0-9_-]{4,64}$/;
export const REVISION_ID_REGEX = /^rev_[a-zA-Z0-9_-]{4,60}$/;
export const OPERATION_KEY_REGEX = /^[a-zA-Z0-9_.:-]{4,80}$/;

export const PROJECT_TYPES: readonly ProjectType[] = [
  'embedded-firmware',
  'hardware-circuit',
  'robotics',
  'iot-telemetry',
  'sensor-node',
  'general',
];

export const PROJECT_LANGUAGES: readonly ProjectLanguage[] = [
  'cpp',
  'python',
  'c',
  'ino',
];

export const PROJECT_FRAMEWORKS: readonly ProjectFramework[] = [
  'arduino',
  'esp-idf',
  'micropython',
  'pico-sdk',
  'stm32-hal',
  'custom',
];

export const IMMUTABLE_PROJECT_FIELDS = new Set<string>([
  'id',
  'projectId',
  'ownerUid',
  'ownerId',
  'ownerName',
  'createdAt',
  'updatedAt',
  'version',
  'status',
  'provenance',
  'operationKey',
  'latestRevisionNumber',
  'revisionCount',
  'archivedAt',
  'archivedBy',
  'isDemoData',
  'systemRole',
  'role',
  'permissions',
  'members',
]);

const UNSAFE_CONTENT_PATTERNS: readonly RegExp[] = [
  /<\s*script\b/i,
  /javascript\s*:/i,
  /data\s*:\s*text\/html/i,
  /\bon[a-z]+\s*=/i,
  /\beval\s*\(/i,
  /\bnew\s+Function\s*\(/i,
];

export function containsUnsafeProjectContent(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (typeof value === 'string') {
    return UNSAFE_CONTENT_PATTERNS.some((pattern) => pattern.test(value));
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsUnsafeProjectContent(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return true;
      }
      if (containsUnsafeProjectContent(entry, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

export function findImmutableProjectFields(rawBody: unknown): string[] {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return [];
  }
  return Object.keys(rawBody as Record<string, unknown>).filter((key) =>
    IMMUTABLE_PROJECT_FIELDS.has(key)
  );
}

export const projectIdSchema = z
  .string()
  .trim()
  .regex(PROJECT_ID_REGEX, 'Project ID must be 4-64 alphanumeric, dash, or underscore characters.');

export const revisionIdSchema = z
  .string()
  .trim()
  .regex(REVISION_ID_REGEX, 'Revision ID must start with rev_ and contain only safe characters.');

export const workspaceRefSchema = z
  .string()
  .trim()
  .regex(PROJECT_ID_REGEX, 'Workspace ID must be 4-64 alphanumeric, dash, or underscore characters.');

export const projectTypeSchema = z.enum([
  'embedded-firmware',
  'hardware-circuit',
  'robotics',
  'iot-telemetry',
  'sensor-node',
  'general',
]);

export const projectLanguageSchema = z.enum(['cpp', 'python', 'c', 'ino']);

export const projectFrameworkSchema = z.enum([
  'arduino',
  'esp-idf',
  'micropython',
  'pico-sdk',
  'stm32-hal',
  'custom',
]);

export const projectStatusSchema = z.enum([
  'ACTIVE',
  'ARCHIVED',
  'PENDING_DELETION',
  'DELETED',
]);

const tagsArraySchema = z
  .array(z.string().trim().min(1).max(32))
  .max(MAX_PROJECT_TAGS, `Projects cannot exceed ${MAX_PROJECT_TAGS} tags.`);

export const createProjectRequestSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Project name must be at least 2 characters.')
      .max(80, 'Project name cannot exceed 80 characters.'),
    description: z
      .string()
      .trim()
      .max(300, 'Description cannot exceed 300 characters.')
      .optional()
      .default(''),
    workspaceId: workspaceRefSchema.nullable().optional(),
    projectType: projectTypeSchema.optional(),
    language: projectLanguageSchema.optional(),
    framework: projectFrameworkSchema.optional(),
    board: z.nativeEnum(TargetBoard).optional().default(TargetBoard.ARDUINO_UNO),
    templateId: z
      .nativeEnum(ProjectTemplateId)
      .optional()
      .default(ProjectTemplateId.ARDUINO_STARTER),
    visibility: z.nativeEnum(ProjectVisibility).optional().default(ProjectVisibility.PRIVATE),
    tags: tagsArraySchema.optional(),
  })
  .strict();

export const updateProjectRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(300).optional(),
    workspaceId: workspaceRefSchema.nullable().optional(),
    projectType: projectTypeSchema.optional(),
    language: projectLanguageSchema.optional(),
    framework: projectFrameworkSchema.optional(),
    board: z.nativeEnum(TargetBoard).optional(),
    visibility: z.nativeEnum(ProjectVisibility).optional(),
    tags: tagsArraySchema.optional(),
    files: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          name: z.string().min(1).max(96),
          language: z.enum(['cpp', 'python', 'json', 'markdown']),
          content: z.string().max(100_000),
        })
      )
      .max(25)
      .optional(),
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
    action: z.enum(['archive']).optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export const listProjectsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(128).optional(),
  workspaceId: workspaceRefSchema.optional(),
  status: projectStatusSchema.optional(),
  includeArchived: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  projectType: projectTypeSchema.optional(),
  language: projectLanguageSchema.optional(),
  search: z.string().trim().max(80).optional(),
});

export const duplicateProjectRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(300).optional(),
    targetWorkspaceId: workspaceRefSchema.nullable().optional(),
    visibility: z.nativeEnum(ProjectVisibility).optional(),
    idempotencyKey: z
      .string()
      .trim()
      .regex(OPERATION_KEY_REGEX, 'Invalid idempotencyKey format.')
      .optional(),
  })
  .strict();

export const forkProjectRequestSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(300).optional(),
    targetWorkspaceId: workspaceRefSchema.nullable().optional(),
    forkNote: z.string().trim().max(240).optional(),
    idempotencyKey: z
      .string()
      .trim()
      .regex(OPERATION_KEY_REGEX, 'Invalid idempotencyKey format.')
      .optional(),
  })
  .strict();

export const createRevisionRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    notes: z.string().trim().max(300).optional().default(''),
  })
  .strict();

export const listRevisionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(128).optional(),
});

export const rollbackProjectRequestSchema = z
  .object({
    revisionId: revisionIdSchema,
    expectedVersion: z
      .number()
      .int()
      .min(1, 'expectedVersion is required and must be a positive integer.'),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

export const deleteProjectRequestSchema = z
  .object({
    reason: z.string().trim().max(240).optional(),
    retryJobId: z.string().trim().regex(/^pdel_[a-zA-Z0-9_-]{4,56}$/).optional(),
    revisionPolicy: z
      .enum(['DELETE_REVISIONS', 'RETAIN_AUDIT_SUMMARY'])
      .optional()
      .default('DELETE_REVISIONS'),
  })
  .strict();

export function inferProjectMetadataDefaults(
  board: TargetBoard,
  templateId: ProjectTemplateId,
  templateLanguage: 'cpp' | 'python'
): {
  projectType: ProjectType;
  language: ProjectLanguage;
  framework: ProjectFramework;
} {
  let projectType: ProjectType = 'embedded-firmware';
  if (templateId === ProjectTemplateId.ROBOTICS) {
    projectType = 'robotics';
  } else if (templateId === ProjectTemplateId.SENSOR) {
    projectType = 'sensor-node';
  } else if (templateId === ProjectTemplateId.ESP32_STARTER) {
    projectType = 'iot-telemetry';
  } else if (templateId === ProjectTemplateId.BLANK) {
    projectType = 'hardware-circuit';
  }

  let framework: ProjectFramework = 'arduino';
  if (board === TargetBoard.ESP32_DEVKIT || board === TargetBoard.ESP8266_NODEMCU) {
    framework = templateLanguage === 'python' ? 'micropython' : 'arduino';
  } else if (board === TargetBoard.RASPBERRY_PI_PICO) {
    framework = templateLanguage === 'python' ? 'micropython' : 'pico-sdk';
  } else if (board === TargetBoard.STM32_NUCLEO) {
    framework = 'stm32-hal';
  } else if (board === TargetBoard.CUSTOM_GENERIC) {
    framework = 'custom';
  }

  const language: ProjectLanguage = templateLanguage === 'python' ? 'python' : 'cpp';
  return { projectType, language, framework };
}

export function extractProjectMetadataSnapshot(project: {
  name: string;
  description: string;
  projectType: ProjectType;
  language: ProjectLanguage;
  framework: ProjectFramework;
  board: TargetBoard;
  visibility: ProjectVisibility;
  workspaceId: string | null;
  tags: string[];
  mainFile?: string;
}): ProjectMetadataSnapshot {
  return {
    name: project.name,
    description: project.description,
    projectType: project.projectType,
    language: project.language,
    framework: project.framework,
    board: project.board,
    visibility: project.visibility,
    workspaceId: project.workspaceId ?? null,
    tags: [...project.tags],
    mainFile: project.mainFile ?? null,
  };
}

export function computeRevisionChecksum(snapshot: ProjectMetadataSnapshot): string {
  const canonical = JSON.stringify({
    board: snapshot.board,
    description: snapshot.description,
    framework: snapshot.framework,
    language: snapshot.language,
    mainFile: snapshot.mainFile ?? null,
    name: snapshot.name,
    projectType: snapshot.projectType,
    tags: [...snapshot.tags],
    visibility: snapshot.visibility,
    workspaceId: snapshot.workspaceId ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function verifyRevisionIntegrity(revision: ProjectRevisionRecord): boolean {
  if (!revision || !revision.snapshot || typeof revision.integrityHash !== 'string') {
    return false;
  }
  const expected = computeRevisionChecksum(revision.snapshot);
  return expected === revision.integrityHash;
}
