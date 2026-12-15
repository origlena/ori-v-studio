import { z } from 'zod';
import { ProjectTemplateId, ProjectVisibility, TargetBoard } from '@/types';

export const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address.'),
  password: z.string().min(8, 'Password must be at least 8 characters.'),
});

export const signupSchema = z
  .object({
    name: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(80),
    email: z.string().trim().email('Enter a valid email address.'),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters.')
      .regex(/[A-Z]/, 'Include at least one uppercase letter.')
      .regex(/[0-9]/, 'Include at least one number.'),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

export const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Enter a valid email address.'),
});

export const createProjectSchema = z.object({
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
  board: z.nativeEnum(TargetBoard),
  templateId: z.nativeEnum(ProjectTemplateId),
  visibility: z.nativeEnum(ProjectVisibility).default(ProjectVisibility.PRIVATE),
});

export const updateProjectSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(300).optional(),
    board: z.nativeEnum(TargetBoard).optional(),
    visibility: z.nativeEnum(ProjectVisibility).optional(),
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
    tags: z.array(z.string().trim().max(32)).max(10).optional(),
  })
  .strict();

export const profileSettingsSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters.').max(80),
  role: z.string().trim().min(2, 'Role must be at least 2 characters.').max(80),
  organization: z.string().trim().max(100).optional().default(''),
  bio: z.string().trim().max(240, 'Bio cannot exceed 240 characters.').optional().default(''),
});

export const importedProjectJsonSchema = z.object({
  name: z.string().trim().min(2, 'Imported project must have a valid name.').max(80),
  description: z.string().trim().max(300).optional().default('Imported project archive'),
  board: z.nativeEnum(TargetBoard).optional().default(TargetBoard.ARDUINO_UNO),
  files: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(64),
        language: z.enum(['cpp', 'python', 'json', 'markdown']).default('cpp'),
        content: z.string().max(100_000),
      })
    )
    .min(1, 'Imported project must contain at least one source file.'),
  tags: z.array(z.string().trim().max(32)).max(8).optional().default(['Imported']),
});

export type LoginInput = z.infer<typeof loginSchema>;
export type SignupInput = z.infer<typeof signupSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;
export type ProfileSettingsInput = z.infer<typeof profileSettingsSchema>;
export type ImportedProjectJson = z.infer<typeof importedProjectJsonSchema>;

const MAX_IMPORT_BYTES = 200_000;

export function parseImportedProjectJson(rawText: string): {
  success: true;
  data: ImportedProjectJson;
} | {
  success: false;
  error: string;
} {
  if (!rawText.trim()) {
    return { success: false, error: 'Paste project JSON or select a .json file to import.' };
  }
  if (rawText.length > MAX_IMPORT_BYTES) {
    return { success: false, error: 'Project JSON exceeds the 200 KB import limit.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { success: false, error: 'Invalid JSON syntax. Verify brackets, quotes, and commas.' };
  }

  const result = importedProjectJsonSchema.safeParse(parsed);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    return {
      success: false,
      error: firstIssue ? `${firstIssue.path.join('.') || 'schema'}: ${firstIssue.message}` : 'Schema validation failed.',
    };
  }

  return { success: true, data: result.data };
}
