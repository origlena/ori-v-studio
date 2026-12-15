import { z } from 'zod';
import type { AccountStatus, SystemRole, UserActivityEventType, UserPreferences } from './types';

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

export function normalizePlainText(raw: string, maxLength: number): string {
  return raw
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function normalizeMultilineText(raw: string, maxLength: number): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLength);
}

const httpsUrlSchema = z
  .string()
  .trim()
  .max(512, 'Photo URL cannot exceed 512 characters.')
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Photo URL must be a valid HTTPS URL.');

export const userPreferencesPatchSchema = z
  .object({
    theme: z.enum(['dark', 'light', 'system']).optional(),
    locale: z
      .string()
      .trim()
      .regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/, 'Locale must be a valid BCP-47 tag (e.g. en-US).')
      .max(20)
      .optional(),
    editorFontSize: z.number().int().min(10).max(28).optional(),
    compactConsole: z.boolean().optional(),
    emailDigest: z.boolean().optional(),
  })
  .strict();

/**
 * Strict profile update schema.
 * Uses `.strict()` so any attempt to send `uid`, `email`, `systemRole`, `accountRole`,
 * `accountStatus`, `plan`, `emailVerified`, `createdAt`, or `updatedAt` is rejected with 400.
 */
export const userProfilePatchSchema = z
  .object({
    displayName: z
      .string()
      .transform((v) => normalizePlainText(v, 80))
      .pipe(z.string().min(2, 'Display name must be at least 2 characters.').max(80))
      .optional(),
    // Backward-compatible alias for existing clients sending `name`
    name: z
      .string()
      .transform((v) => normalizePlainText(v, 80))
      .pipe(z.string().min(2, 'Name must be at least 2 characters.').max(80))
      .optional(),
    photoURL: z.union([httpsUrlSchema, z.null()]).optional(),
    // Backward-compatible alias for existing clients sending `avatarUrl`
    avatarUrl: z.union([httpsUrlSchema, z.null()]).optional(),
    bio: z
      .string()
      .transform((v) => normalizeMultilineText(v, 240))
      .pipe(z.string().max(240, 'Bio cannot exceed 240 characters.'))
      .optional(),
    role: z
      .string()
      .transform((v) => normalizePlainText(v, 80))
      .pipe(z.string().min(2, 'Title/role must be at least 2 characters.').max(80))
      .optional(),
    organization: z
      .string()
      .transform((v) => normalizePlainText(v, 100))
      .pipe(z.string().max(100, 'Organization cannot exceed 100 characters.'))
      .optional(),
    preferences: userPreferencesPatchSchema.optional(),
    expectedProfileVersion: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.displayName !== undefined ||
      data.name !== undefined ||
      data.photoURL !== undefined ||
      data.avatarUrl !== undefined ||
      data.bio !== undefined ||
      data.role !== undefined ||
      data.organization !== undefined ||
      data.preferences !== undefined,
    { message: 'Provide at least one updatable profile field.' }
  );

export const SYSTEM_ROLE_VALUES: readonly SystemRole[] = ['SUPER_ADMIN', 'ADMIN', 'USER'] as const;
export const ACCOUNT_STATUS_VALUES: readonly AccountStatus[] = [
  'ACTIVE',
  'SUSPENDED',
  'PENDING_DELETION',
  'DELETED',
] as const;

export const USER_ACTIVITY_EVENT_VALUES: readonly UserActivityEventType[] = [
  'PROFILE_CREATED',
  'PROFILE_UPDATED',
  'ROLE_CHANGED',
  'SUPER_ADMIN_BOOTSTRAPPED',
  'ACCOUNT_SUSPENDED',
  'ACCOUNT_REACTIVATED',
  'ACCOUNT_DELETION_REQUESTED',
  'ACCOUNT_DELETION_BLOCKED',
  'ACCOUNT_DELETION_FAILED',
  'ACCOUNT_DELETION_COMPLETED',
  'SECURITY_SETTING_CHANGED',
] as const;

export const uidParamSchema = z
  .string()
  .trim()
  .min(3, 'Invalid user UID.')
  .max(128, 'Invalid user UID.')
  .regex(/^[a-zA-Z0-9_:@.-]+$/, 'User UID contains invalid characters.');

export const adminUsersListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(128).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'PENDING_DELETION', 'DELETED']).optional(),
  role: z.enum(['SUPER_ADMIN', 'ADMIN', 'USER']).optional(),
  search: z
    .string()
    .transform((v) => normalizePlainText(v, 80))
    .optional(),
});

export const adminUserMutationSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('ASSIGN_ROLE'),
      role: z.enum(['SUPER_ADMIN', 'ADMIN', 'USER']),
      reason: z
        .string()
        .transform((v) => normalizePlainText(v, 240))
        .pipe(z.string().min(4, 'Provide a brief audit reason (min 4 characters).').max(240)),
    })
    .strict(),
  z
    .object({
      action: z.literal('SUSPEND'),
      reason: z
        .string()
        .transform((v) => normalizePlainText(v, 240))
        .pipe(z.string().min(4, 'Suspension reason is required (min 4 characters).').max(240)),
    })
    .strict(),
  z
    .object({
      action: z.literal('REACTIVATE'),
      reason: z
        .string()
        .transform((v) => normalizePlainText(v, 240))
        .pipe(z.string().min(4, 'Reactivation reason is required (min 4 characters).').max(240)),
    })
    .strict(),
]);

export const accountDeletionRequestSchema = z
  .object({
    confirmation: z
      .string()
      .trim()
      .min(6, 'Explicit deletion confirmation string is required.')
      .max(128),
    reason: z
      .string()
      .transform((v) => normalizePlainText(v, 240))
      .pipe(z.string().max(240))
      .optional()
      .default('User-requested account deletion'),
    targetUid: uidParamSchema.optional(),
    retryJobId: z
      .string()
      .trim()
      .regex(/^del_[a-zA-Z0-9_-]{8,64}$/, 'Invalid deletion job ID format.')
      .optional(),
  })
  .strict();

export const userActivityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().trim().min(1).max(128).optional(),
  eventType: z
    .enum([
      'PROFILE_CREATED',
      'PROFILE_UPDATED',
      'ROLE_CHANGED',
      'SUPER_ADMIN_BOOTSTRAPPED',
      'ACCOUNT_SUSPENDED',
      'ACCOUNT_REACTIVATED',
      'ACCOUNT_DELETION_REQUESTED',
      'ACCOUNT_DELETION_BLOCKED',
      'ACCOUNT_DELETION_FAILED',
      'ACCOUNT_DELETION_COMPLETED',
      'SECURITY_SETTING_CHANGED',
    ])
    .optional(),
  targetUid: uidParamSchema.optional(),
});

const SENSITIVE_KEY_PATTERN =
  /password|passwd|pwd|token|cookie|secret|private[_-]?key|authorization|api[_-]?key|credential|session/i;
const SENSITIVE_VALUE_PATTERN =
  /BEGIN [A-Z ]*PRIVATE KEY|Bearer\s+[A-Za-z0-9._-]{10,}|ori_v_session=/i;

export function sanitizeActivityMetadata(
  raw: Record<string, unknown> | undefined
): Record<string, string | number | boolean | null> {
  const safe: Record<string, string | number | boolean | null> = {};
  if (!raw || typeof raw !== 'object') {
    return safe;
  }

  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= 16) break;
    const normalizedKey = key.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 48);
    if (!normalizedKey || SENSITIVE_KEY_PATTERN.test(normalizedKey)) {
      continue;
    }

    if (value === null || value === undefined) {
      safe[normalizedKey] = null;
      count += 1;
    } else if (typeof value === 'boolean') {
      safe[normalizedKey] = value;
      count += 1;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      safe[normalizedKey] = value;
      count += 1;
    } else if (typeof value === 'string') {
      if (SENSITIVE_VALUE_PATTERN.test(value)) {
        continue;
      }
      safe[normalizedKey] = normalizePlainText(value, 160);
      count += 1;
    }
  }

  return safe;
}

export function mergeUserPreferences(
  base: Partial<UserPreferences> | undefined,
  patch: Partial<UserPreferences> | undefined
): UserPreferences {
  return {
    theme: patch?.theme ?? base?.theme ?? 'dark',
    locale: patch?.locale ?? base?.locale ?? 'en-US',
    editorFontSize: patch?.editorFontSize ?? base?.editorFontSize ?? 14,
    compactConsole: patch?.compactConsole ?? base?.compactConsole ?? false,
    emailDigest: patch?.emailDigest ?? base?.emailDigest ?? false,
  };
}
