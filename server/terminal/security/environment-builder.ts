export class EnvironmentSecurityError extends Error {
  readonly code = 'ENVIRONMENT_SECRET_VIOLATION' as const;
  readonly status = 400 as const;

  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentSecurityError';
  }
}

const ALLOWED_SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'NO_COLOR',
  'NODE_ENV',
  'ARDUINO_METRICS_ENABLED',
  'ARDUINO_UPDATER_ENABLE_NOTIFICATION',
]);

const FORBIDDEN_SECRET_PATTERNS: readonly RegExp[] = [
  /FIREBASE/i,
  /GEMINI/i,
  /GOOGLE_/i,
  /API_KEY/i,
  /SECRET/i,
  /TOKEN/i,
  /PRIVATE_KEY/i,
  /CLIENT_EMAIL/i,
  /PASSWORD/i,
  /CREDENTIAL/i,
  /DATABASE_URL/i,
  /NEXT_PUBLIC_/i,
  /AWS_/i,
  /STRIPE/i,
  /OAUTH/i,
  /COOKIE/i,
  /SERVICE_ACCOUNT/i,
];

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function assertEnvironmentSecretFree(env: Readonly<Record<string, string>>): void {
  for (const [key, value] of Object.entries(env)) {
    if (!ALLOWED_SAFE_ENV_KEYS.has(key)) {
      throw new EnvironmentSecurityError(
        `Non-allowlisted environment variable "${key}" is blocked in terminal execution.`
      );
    }
    if (FORBIDDEN_SECRET_PATTERNS.some((pattern) => pattern.test(key))) {
      throw new EnvironmentSecurityError(
        `Potentially sensitive environment key "${key}" is strictly forbidden in sandboxed execution.`
      );
    }
    if (CONTROL_CHAR_RE.test(key) || CONTROL_CHAR_RE.test(value)) {
      throw new EnvironmentSecurityError(
        `Environment variable "${key}" contains forbidden control characters.`
      );
    }
  }
}

/**
 * Constructs a minimal, deterministic, secret-free environment for isolated
 * terminal execution. Never inherits host `process.env` secrets.
 */
export function buildIsolatedExecutionEnv(options?: {
  workspaceContainerPath?: string;
  extraSafeOverrides?: Record<string, string>;
}): Readonly<Record<string, string>> {
  const baseEnv: Record<string, string> = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp',
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TERM: 'xterm-256color',
    NO_COLOR: '1',
    NODE_ENV: 'sandbox',
    ARDUINO_METRICS_ENABLED: 'false',
    ARDUINO_UPDATER_ENABLE_NOTIFICATION: 'false',
  };

  if (options?.extraSafeOverrides) {
    for (const [key, value] of Object.entries(options.extraSafeOverrides)) {
      if (!ALLOWED_SAFE_ENV_KEYS.has(key)) {
        throw new EnvironmentSecurityError(
          `Requested environment override "${key}" is not on the sandbox allowlist.`
        );
      }
      baseEnv[key] = value;
    }
  }

  assertEnvironmentSecretFree(baseEnv);
  return Object.freeze(baseEnv);
}
