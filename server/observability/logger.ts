import crypto from 'node:crypto';
import os from 'node:os';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface StructuredLogContext {
  service?: string;
  correlationId?: string;
  buildId?: string;
  workerId?: string;
  userId?: string;
  instanceId?: string;
  [key: string]: unknown;
}

export interface StructuredLogEntry {
  timestamp: string;
  level: LogLevel;
  service: string;
  instanceId: string;
  event: string;
  message: string;
  correlationId?: string;
  buildId?: string;
  workerId?: string;
  metadata?: Record<string, unknown>;
}

const SENSITIVE_KEY_RE =
  /^(?:.*(?:token|secret|password|passwd|private_?key|authorization|cookie|credential|api_?key|signature|signed_?url|source_?code|firmware_?bytes|file_?content|files).*)$/i;

const PROCESS_INSTANCE_ID =
  process.env.HOSTNAME?.trim() ||
  process.env.K_REVISION?.trim() ||
  `oriv-${os.hostname()}-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;

export function getProcessInstanceId(): string {
  return PROCESS_INSTANCE_ID;
}

export function sanitizeUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : '';
      parsed.password = parsed.password ? '***' : '';
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/([a-zA-Z0-9+.-]+:\/\/)([^@/\s]+)@/g, '$1***@');
  }
}

export function redactSensitiveString(input: string): string {
  let out = input;
  // Redact PEM private keys
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]'
  );
  // Redact Bearer tokens
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  // Redact URL userinfo credentials
  out = out.replace(/([a-zA-Z0-9+.-]+:\/\/)([^@/\s]+)@/g, '$1***@');
  // Redact AWS SigV4 query signatures
  out = out.replace(/(X-Amz-Signature=)[^&\s]+/gi, '$1[REDACTED]');
  out = out.replace(/(X-Goog-Signature=)[^&\s]+/gi, '$1[REDACTED]');
  return out;
}

export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const redacted = redactSensitiveString(value);
    return redacted.length > 512 ? `${redacted.slice(0, 512)}…` : redacted;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveString(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeLogValue(val, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function getConfiguredMinLevel(): LogLevel {
  const raw = process.env.ORIV_LOG_LEVEL?.trim().toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw;
  }
  if (process.env.NODE_ENV === 'test') {
    return 'error';
  }
  return 'info';
}

type LogSink = (entry: StructuredLogEntry) => void;
let testLogSink: LogSink | null = null;

export function setLogSinkForTesting(sink: LogSink | null): void {
  if (
    sink !== null &&
    process.env.NODE_ENV !== 'test' &&
    process.env.ORIV_ALLOW_TEST_PROVIDERS !== '1'
  ) {
    throw new Error('Test log sink overrides are restricted to test environments.');
  }
  testLogSink = sink;
}

export function createCorrelationId(prefix = 'cor'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function logStructured(
  level: LogLevel,
  event: string,
  message: string,
  context: StructuredLogContext = {}
): StructuredLogEntry {
  const {
    service = 'oriv-studio-app',
    correlationId,
    buildId,
    workerId,
    instanceId = PROCESS_INSTANCE_ID,
    userId,
    ...rest
  } = context;

  const metadataRaw: Record<string, unknown> = { ...rest };
  if (typeof userId === 'string' && userId.length > 0) {
    metadataRaw.userHash = crypto.createHash('sha256').update(userId).digest('hex').slice(0, 12);
  }

  const sanitizedMeta =
    Object.keys(metadataRaw).length > 0
      ? (sanitizeLogValue(metadataRaw) as Record<string, unknown>)
      : undefined;

  const entry: StructuredLogEntry = {
    timestamp: new Date().toISOString(),
    level,
    service,
    instanceId,
    event,
    message: redactSensitiveString(message),
    ...(correlationId ? { correlationId } : {}),
    ...(buildId ? { buildId } : {}),
    ...(workerId ? { workerId } : {}),
    ...(sanitizedMeta ? { metadata: sanitizedMeta } : {}),
  };

  if (testLogSink) {
    testLogSink(entry);
    return entry;
  }

  if (LEVEL_RANK[level] >= LEVEL_RANK[getConfiguredMinLevel()]) {
    const line = JSON.stringify(entry);
    if (level === 'error' || level === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }

  return entry;
}
