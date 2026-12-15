import {
  type CreateTerminalExecutionRequest,
  type TerminalCommandId,
  type TerminalCommandMetadata,
  TERMINAL_LIMITS,
} from '../types';
import {
  createTerminalExecutionSchema,
  terminalWorkdirSchema,
} from '../validation';
import {
  validateRelativeWorkspacePath,
  WorkspacePathSecurityError,
} from './workspace-path-validator';

export type CommandValidationErrorCode =
  | 'INVALID_TERMINAL_REQUEST'
  | 'DISALLOWED_COMMAND'
  | 'DISALLOWED_FLAG'
  | 'SHELL_INJECTION_BLOCKED'
  | 'INVALID_COMMAND_ARGUMENTS';

export class TerminalCommandValidationError extends Error {
  readonly code: CommandValidationErrorCode | WorkspacePathSecurityError['code'];
  readonly status = 400 as const;

  constructor(
    code: CommandValidationErrorCode | WorkspacePathSecurityError['code'],
    message: string
  ) {
    super(message);
    this.name = 'TerminalCommandValidationError';
    this.code = code;
  }
}

interface AllowedCommandPolicy {
  commandId: TerminalCommandId;
  executable: string;
  baseArgs: readonly string[];
  allowedFlags: readonly string[];
  minPositionalArgs: number;
  maxPositionalArgs: number;
  positionalKind: 'none' | 'path-optional' | 'path-required' | 'grep-pattern-then-paths';
  requiredExtensions?: readonly string[];
  allowsFqbnFlag?: boolean;
  requiresWriteProjectPermission: boolean;
}

const ALLOWED_FQBN_VALUES = new Set([
  'arduino:avr:uno',
  'arduino:avr:nano',
  'arduino:avr:nano:cpu=atmega328old',
  'esp32:esp32:esp32',
  'esp32:esp32:esp32doit-devkit-v1',
]);

export const ALLOWED_TERMINAL_COMMANDS: Readonly<Record<TerminalCommandId, AllowedCommandPolicy>> = {
  'workspace.ls': {
    commandId: 'workspace.ls',
    executable: 'ls',
    baseArgs: [],
    allowedFlags: ['-l', '-a', '-la', '-al', '-1', '-h'],
    minPositionalArgs: 0,
    maxPositionalArgs: 2,
    positionalKind: 'path-optional',
    requiresWriteProjectPermission: false,
  },
  'workspace.cat': {
    commandId: 'workspace.cat',
    executable: 'cat',
    baseArgs: [],
    allowedFlags: ['-n'],
    minPositionalArgs: 1,
    maxPositionalArgs: 4,
    positionalKind: 'path-required',
    requiresWriteProjectPermission: false,
  },
  'workspace.tree': {
    commandId: 'workspace.tree',
    executable: 'find',
    baseArgs: ['-maxdepth', '4'],
    allowedFlags: [],
    minPositionalArgs: 0,
    maxPositionalArgs: 1,
    positionalKind: 'path-optional',
    requiresWriteProjectPermission: false,
  },
  'workspace.pwd': {
    commandId: 'workspace.pwd',
    executable: 'pwd',
    baseArgs: [],
    allowedFlags: [],
    minPositionalArgs: 0,
    maxPositionalArgs: 0,
    positionalKind: 'none',
    requiresWriteProjectPermission: false,
  },
  'workspace.grep': {
    commandId: 'workspace.grep',
    executable: 'grep',
    baseArgs: ['-F'],
    allowedFlags: ['-n', '-i', '-r'],
    minPositionalArgs: 2,
    maxPositionalArgs: 4,
    positionalKind: 'grep-pattern-then-paths',
    requiresWriteProjectPermission: false,
  },
  'workspace.stat': {
    commandId: 'workspace.stat',
    executable: 'stat',
    baseArgs: [],
    allowedFlags: [],
    minPositionalArgs: 1,
    maxPositionalArgs: 4,
    positionalKind: 'path-required',
    requiresWriteProjectPermission: false,
  },
  'node.version': {
    commandId: 'node.version',
    executable: 'node',
    baseArgs: ['--version'],
    allowedFlags: [],
    minPositionalArgs: 0,
    maxPositionalArgs: 0,
    positionalKind: 'none',
    requiresWriteProjectPermission: false,
  },
  'node.check': {
    commandId: 'node.check',
    executable: 'node',
    baseArgs: ['--check'],
    allowedFlags: [],
    minPositionalArgs: 1,
    maxPositionalArgs: 1,
    positionalKind: 'path-required',
    requiredExtensions: ['.js', '.mjs', '.cjs'],
    requiresWriteProjectPermission: true,
  },
  'typescript.typecheck': {
    commandId: 'typescript.typecheck',
    executable: 'tsc',
    baseArgs: ['--noEmit', '--pretty', 'false'],
    allowedFlags: ['--strict'],
    minPositionalArgs: 0,
    maxPositionalArgs: 0,
    positionalKind: 'none',
    requiresWriteProjectPermission: true,
  },
  'python.syntax': {
    commandId: 'python.syntax',
    executable: 'python3',
    baseArgs: ['-m', 'py_compile'],
    allowedFlags: [],
    minPositionalArgs: 1,
    maxPositionalArgs: 3,
    positionalKind: 'path-required',
    requiredExtensions: ['.py'],
    requiresWriteProjectPermission: true,
  },
  'arduino.verify': {
    commandId: 'arduino.verify',
    executable: 'arduino-cli',
    baseArgs: ['compile', '--no-color', '--warnings', 'all'],
    allowedFlags: [],
    minPositionalArgs: 1,
    maxPositionalArgs: 1,
    positionalKind: 'path-required',
    allowsFqbnFlag: true,
    requiresWriteProjectPermission: true,
  },
};

const SHELL_METACHARACTERS_RE = /[;|&$`><(){}*?!\\'"\r\n\u0000]/;
const ENV_ASSIGNMENT_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_GREP_PATTERN_RE = /^[a-zA-Z0-9_.:/@\-\s]{1,80}$/;

function assertNoShellMetachars(token: string): void {
  if (
    SHELL_METACHARACTERS_RE.test(token) ||
    token.includes('$(') ||
    token.includes('${')
  ) {
    throw new TerminalCommandValidationError(
      'SHELL_INJECTION_BLOCKED',
      'Shell operators, quotes, variable expansion, or command substitution are forbidden.'
    );
  }
}

/**
 * Maps a raw user commandLine (without invoking a shell) strictly onto one
 * allowlisted `commandId` and argument array.
 */
export function parseCommandLineToAllowlisted(rawLine: string): {
  commandId: TerminalCommandId;
  args: string[];
} {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.length > TERMINAL_LIMITS.MAX_COMMAND_LINE_LENGTH) {
    throw new TerminalCommandValidationError(
      'INVALID_TERMINAL_REQUEST',
      'Command input is empty or exceeds maximum length.'
    );
  }

  assertNoShellMetachars(trimmed);

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new TerminalCommandValidationError(
      'INVALID_TERMINAL_REQUEST',
      'Command input cannot be empty.'
    );
  }

  const head = tokens[0];
  if (ENV_ASSIGNMENT_PREFIX_RE.test(head)) {
    throw new TerminalCommandValidationError(
      'SHELL_INJECTION_BLOCKED',
      'Inline environment variable prefixes are blocked.'
    );
  }

  switch (head) {
    case 'ls':
      return { commandId: 'workspace.ls', args: tokens.slice(1) };
    case 'cat':
      return { commandId: 'workspace.cat', args: tokens.slice(1) };
    case 'tree':
    case 'find':
      return { commandId: 'workspace.tree', args: tokens.slice(1) };
    case 'pwd':
      return { commandId: 'workspace.pwd', args: tokens.slice(1) };
    case 'grep':
      return { commandId: 'workspace.grep', args: tokens.slice(1) };
    case 'stat':
      return { commandId: 'workspace.stat', args: tokens.slice(1) };
    case 'node': {
      const sub = tokens[1];
      if (sub === '--version' || sub === '-v') {
        if (tokens.length > 2) {
          throw new TerminalCommandValidationError(
            'INVALID_COMMAND_ARGUMENTS',
            'node --version does not accept extra arguments.'
          );
        }
        return { commandId: 'node.version', args: [] };
      }
      if (sub === '--check') {
        return { commandId: 'node.check', args: tokens.slice(2) };
      }
      throw new TerminalCommandValidationError(
        'DISALLOWED_FLAG',
        'Only "node --version" and "node --check <file>" are permitted.'
      );
    }
    case 'tsc': {
      if (tokens[1] !== '--noEmit') {
        throw new TerminalCommandValidationError(
          'DISALLOWED_FLAG',
          'Only "tsc --noEmit [--strict]" is permitted.'
        );
      }
      return { commandId: 'typescript.typecheck', args: tokens.slice(2) };
    }
    case 'python3': {
      if (tokens[1] !== '-m' || tokens[2] !== 'py_compile') {
        throw new TerminalCommandValidationError(
          'DISALLOWED_FLAG',
          'Only "python3 -m py_compile <file.py>" is permitted.'
        );
      }
      return { commandId: 'python.syntax', args: tokens.slice(3) };
    }
    case 'arduino-cli': {
      if (tokens[1] !== 'compile') {
        throw new TerminalCommandValidationError(
          'DISALLOWED_COMMAND',
          'Only "arduino-cli compile --fqbn <board> <path>" is permitted.'
        );
      }
      return { commandId: 'arduino.verify', args: tokens.slice(2) };
    }
    default:
      throw new TerminalCommandValidationError(
        'DISALLOWED_COMMAND',
        `Command "${head}" is not in the ORI V STUDIO allowlisted command registry.`
      );
  }
}

export function validateAndResolveCommand(input: CreateTerminalExecutionRequest): {
  command: TerminalCommandMetadata;
  cwd: string;
  timeoutMs: number;
} {
  const parsed = createTerminalExecutionSchema.safeParse(input);
  if (!parsed.success) {
    throw new TerminalCommandValidationError(
      'INVALID_TERMINAL_REQUEST',
      parsed.error.issues[0]?.message ?? 'Invalid terminal execution payload.'
    );
  }

  const resolvedPair =
    parsed.data.commandLine !== undefined
      ? parseCommandLineToAllowlisted(parsed.data.commandLine)
      : {
          commandId: parsed.data.commandId!,
          args: parsed.data.args ?? [],
        };

  const policy = ALLOWED_TERMINAL_COMMANDS[resolvedPair.commandId];
  if (!policy) {
    throw new TerminalCommandValidationError(
      'DISALLOWED_COMMAND',
      `Command "${String(resolvedPair.commandId)}" is not allowed.`
    );
  }

  if (resolvedPair.args.length > TERMINAL_LIMITS.MAX_COMMAND_ARGS) {
    throw new TerminalCommandValidationError(
      'INVALID_COMMAND_ARGUMENTS',
      `At most ${TERMINAL_LIMITS.MAX_COMMAND_ARGS} arguments are allowed.`
    );
  }

  const normalizedArgs: string[] = [];
  const positionalArgs: string[] = [];

  for (let i = 0; i < resolvedPair.args.length; i += 1) {
    const arg = resolvedPair.args[i];
    assertNoShellMetachars(arg);
    if (ENV_ASSIGNMENT_PREFIX_RE.test(arg)) {
      throw new TerminalCommandValidationError(
        'SHELL_INJECTION_BLOCKED',
        'Environment assignment arguments are blocked.'
      );
    }

    if (policy.allowsFqbnFlag && arg === '--fqbn') {
      const fqbnValue = resolvedPair.args[i + 1];
      if (!fqbnValue || !ALLOWED_FQBN_VALUES.has(fqbnValue)) {
        throw new TerminalCommandValidationError(
          'INVALID_COMMAND_ARGUMENTS',
          'Disallowed or missing --fqbn value for arduino.verify.'
        );
      }
      normalizedArgs.push('--fqbn', fqbnValue);
      i += 1;
      continue;
    }

    if (arg.startsWith('-')) {
      if (positionalArgs.length > 0) {
        throw new TerminalCommandValidationError(
          'DISALLOWED_FLAG',
          `Flags must precede positional arguments ("${arg}").`
        );
      }
      if (!policy.allowedFlags.includes(arg)) {
        throw new TerminalCommandValidationError(
          'DISALLOWED_FLAG',
          `Flag "${arg}" is not allowed for command ${policy.commandId}.`
        );
      }
      normalizedArgs.push(arg);
      continue;
    }

    positionalArgs.push(arg);
  }

  if (
    positionalArgs.length < policy.minPositionalArgs ||
    positionalArgs.length > policy.maxPositionalArgs
  ) {
    throw new TerminalCommandValidationError(
      'INVALID_COMMAND_ARGUMENTS',
      `Command ${policy.commandId} requires between ${policy.minPositionalArgs} and ${policy.maxPositionalArgs} positional argument(s).`
    );
  }

  const finalPositional: string[] = [];
  if (policy.positionalKind === 'grep-pattern-then-paths') {
    const [pattern, ...paths] = positionalArgs;
    if (!pattern || !SAFE_GREP_PATTERN_RE.test(pattern)) {
      throw new TerminalCommandValidationError(
        'INVALID_COMMAND_ARGUMENTS',
        'Grep search pattern contains unsupported characters or exceeds 80 characters.'
      );
    }
    finalPositional.push(pattern);
    for (const p of paths) {
      finalPositional.push(validateRelativeWorkspacePath(p, { allowDot: true }));
    }
  } else if (policy.positionalKind === 'path-optional' || policy.positionalKind === 'path-required') {
    for (const p of positionalArgs) {
      const cleanPath = validateRelativeWorkspacePath(p, {
        allowDot: policy.positionalKind === 'path-optional' || policy.commandId === 'arduino.verify',
      });
      if (policy.requiredExtensions && policy.requiredExtensions.length > 0) {
        const matchesExt = policy.requiredExtensions.some((ext) =>
          cleanPath.toLowerCase().endsWith(ext)
        );
        if (!matchesExt) {
          throw new TerminalCommandValidationError(
            'INVALID_COMMAND_ARGUMENTS',
            `File "${cleanPath}" must end with one of: ${policy.requiredExtensions.join(', ')}.`
          );
        }
      }
      finalPositional.push(cleanPath);
    }
  }

  const finalArgs = [...normalizedArgs, ...finalPositional];
  const cwdRaw = parsed.data.cwd ?? '.';
  const cwdParsed = terminalWorkdirSchema.safeParse(cwdRaw);
  if (!cwdParsed.success) {
    throw new TerminalCommandValidationError(
      'INVALID_TERMINAL_REQUEST',
      cwdParsed.error.issues[0]?.message ?? 'Invalid working directory.'
    );
  }
  const cwd = validateRelativeWorkspacePath(cwdParsed.data, { allowDot: true });
  const timeoutMs = parsed.data.timeoutMs ?? TERMINAL_LIMITS.DEFAULT_EXECUTION_DURATION_MS;

  const fullInvocation = [policy.executable, ...policy.baseArgs, ...finalArgs];
  const displayCommand = fullInvocation.join(' ');

  return {
    command: {
      commandId: policy.commandId,
      executable: policy.executable,
      baseArgs: policy.baseArgs,
      args: finalArgs,
      displayCommand,
      requiresWriteProjectPermission: policy.requiresWriteProjectPermission,
    },
    cwd,
    timeoutMs,
  };
}
