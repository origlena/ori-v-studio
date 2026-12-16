import path from 'node:path';

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://localhost:3000',
];

export const ALLOWED_SOURCE_EXTENSIONS = new Set([
  '.ino',
  '.cpp',
  '.c',
  '.h',
  '.hpp',
  '.txt',
  '.json',
]);

export const ALLOWED_BUILD_FLAGS = new Set(['-Wall', '-Wextra', '-fno-exceptions']);

export const ALLOWED_FQBN_REGEX =
  /^(arduino:avr:(uno|mega|nano(:cpu=(atmega328|atmega328old))?)|esp32:esp32:[a-zA-Z0-9_-]{2,40}(:[a-zA-Z0-9_=,-]{2,80})?|esp8266:esp8266:[a-zA-Z0-9_-]{2,40}|rp2040:rp2040:[a-zA-Z0-9_-]{2,40})$/;

export function resolveAllowedOrigins(extraOrigins = []) {
  const envRaw = process.env.ORI_V_ALLOWED_ORIGINS || '';
  const fromEnv = envRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const appUrl = process.env.APP_URL ? [process.env.APP_URL.trim()] : [];
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...appUrl, ...fromEnv, ...extraOrigins]);
}

export function isAllowedOrigin(origin, allowlist) {
  if (!origin || typeof origin !== 'string') return false;
  return allowlist.has(origin.trim());
}

export function validateSafeRelativePath(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 96) {
    return false;
  }
  if (filePath.includes('\0') || filePath.includes('\\') || path.isAbsolute(filePath)) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(filePath)) return false;
  const normalized = path.posix.normalize(filePath);
  if (
    normalized === '.' ||
    normalized.startsWith('../') ||
    normalized.includes('/../') ||
    normalized.startsWith('/')
  ) {
    return false;
  }
  const ext = path.posix.extname(normalized).toLowerCase();
  return ALLOWED_SOURCE_EXTENSIONS.has(ext);
}

export function sanitizePathAndSecrets(text) {
  if (!text) return '';
  let clean = String(text);
  clean = clean.replace(/Bearer\s+[a-zA-Z0-9._-]+/gi, 'Bearer <REDACTED>');
  clean = clean.replace(/AIza[0-9A-Za-z_-]{20,}/g, '<REDACTED_API_KEY>');
  clean = clean.replace(/(?:\/Users\/|\/home\/)[^/\s:]+/g, '<HOME>');
  clean = clean.replace(/[A-Za-z]:\\Users\\[^\\\s:]+/g, '<HOME>');
  clean = clean.replace(/\/tmp\/oriv-[a-zA-Z0-9_-]+/g, '<WORKSPACE>');
  clean = clean.replace(/[A-Za-z]:\\[^\s:]*oriv-[a-zA-Z0-9_-]+/g, '<WORKSPACE>');
  return clean;
}
