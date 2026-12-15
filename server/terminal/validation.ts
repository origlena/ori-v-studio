import { z } from 'zod';
import {
  TERMINAL_COMMAND_IDS,
  TERMINAL_EXECUTION_STATUSES,
  TERMINAL_LIMITS,
} from './types';

export const terminalProjectIdSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_-]{4,64}$/, 'Invalid project ID format.');

export const terminalExecutionIdSchema = z
  .string()
  .trim()
  .regex(/^exec_[a-f0-9]{16,32}$/, 'Invalid executionId format.');

export const terminalCommandIdSchema = z.enum(TERMINAL_COMMAND_IDS);

export const terminalExecutionStatusSchema = z.enum(TERMINAL_EXECUTION_STATUSES);

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SHELL_METACHAR_RE = /[;|&$`><(){}*?!\\'"\r\n]/;

export const terminalWorkdirSchema = z
  .string()
  .trim()
  .max(TERMINAL_LIMITS.MAX_WORKDIR_PATH_LENGTH, 'Working directory path is too long.')
  .refine((val) => !CONTROL_CHARS_RE.test(val), 'Control characters are not allowed in working directory.')
  .refine((val) => !SHELL_METACHAR_RE.test(val), 'Shell metacharacters are not allowed in working directory.')
  .refine((val) => !val.startsWith('/') && !val.startsWith('~') && !/^[a-zA-Z]:/.test(val), {
    message: 'Working directory must be a relative workspace path (e.g. "." or "src").',
  })
  .refine(
    (val) => {
      if (val === '' || val === '.') return true;
      const segments = val.split('/');
      return segments.every(
        (seg) => seg.length > 0 && seg !== '.' && seg !== '..' && /^[a-zA-Z0-9._-]+$/.test(seg)
      );
    },
    {
      message: 'Working directory contains forbidden traversal or unsupported path segments.',
    }
  );

export const terminalArgSchema = z
  .string()
  .min(1, 'Empty command arguments are not allowed.')
  .max(TERMINAL_LIMITS.MAX_COMMAND_ARG_LENGTH, 'Command argument exceeds maximum allowed length.')
  .refine((val) => !CONTROL_CHARS_RE.test(val), 'Control characters are not allowed in arguments.')
  .refine((val) => !SHELL_METACHAR_RE.test(val), 'Shell metacharacters are not allowed in arguments.');

export const createTerminalExecutionSchema = z
  .object({
    projectId: terminalProjectIdSchema,
    commandId: terminalCommandIdSchema.optional(),
    args: z
      .array(terminalArgSchema)
      .max(
        TERMINAL_LIMITS.MAX_COMMAND_ARGS,
        `At most ${TERMINAL_LIMITS.MAX_COMMAND_ARGS} command arguments are permitted.`
      )
      .optional(),
    commandLine: z
      .string()
      .trim()
      .min(1, 'Command input cannot be empty.')
      .max(
        TERMINAL_LIMITS.MAX_COMMAND_LINE_LENGTH,
        `Command line exceeds ${TERMINAL_LIMITS.MAX_COMMAND_LINE_LENGTH} characters.`
      )
      .refine((val) => !CONTROL_CHARS_RE.test(val), 'Control characters are not allowed in command input.')
      .optional(),
    cwd: terminalWorkdirSchema.optional(),
    timeoutMs: z
      .number()
      .int()
      .min(
        TERMINAL_LIMITS.MIN_EXECUTION_DURATION_MS,
        `timeoutMs must be at least ${TERMINAL_LIMITS.MIN_EXECUTION_DURATION_MS}ms.`
      )
      .max(
        TERMINAL_LIMITS.MAX_EXECUTION_DURATION_MS,
        `timeoutMs cannot exceed ${TERMINAL_LIMITS.MAX_EXECUTION_DURATION_MS}ms.`
      )
      .optional(),
    idempotencyKey: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9._:-]{4,80}$/, 'Invalid idempotencyKey format.')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasStructured = data.commandId !== undefined;
    const hasLine = data.commandLine !== undefined;

    if (!hasStructured && !hasLine) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either commandId or commandLine must be provided.',
        path: ['commandId'],
      });
    }
    if (hasStructured && hasLine) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide either structured commandId/args or commandLine, not both.',
        path: ['commandLine'],
      });
    }
    if (data.args !== undefined && !hasStructured) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'args can only be supplied together with commandId.',
        path: ['args'],
      });
    }
  });

export const cancelTerminalExecutionSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((val) => !CONTROL_CHARS_RE.test(val), 'Control characters are not allowed in reason.')
      .optional(),
  })
  .strict();

export const listTerminalHistoryQuerySchema = z
  .object({
    projectId: terminalProjectIdSchema.optional(),
    status: terminalExecutionStatusSchema.optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(TERMINAL_LIMITS.MAX_HISTORY_QUERY_LIMIT)
      .optional(),
  })
  .strict();

export const streamAfterSeqQuerySchema = z
  .object({
    afterSeq: z.coerce.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();
