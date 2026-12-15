import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';

export interface TokenBucketRule {
  scope: string;
  capacity: number;
  windowMs: number;
}

export interface RateLimitStoreOutcome {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

export type RateLimitBackendMode = 'firestore-distributed' | 'custom-store' | 'unavailable';

export interface RateLimitResult extends RateLimitStoreOutcome {
  scope: string;
  limit: number;
  backendMode: RateLimitBackendMode;
  degraded: boolean;
  unavailable?: boolean;
  reason?: string;
}

export interface RateLimitStore {
  readonly mode: 'firestore-distributed' | 'custom-store';
  consume(keyHash: string, rule: TokenBucketRule, nowMs: number): Promise<RateLimitStoreOutcome>;
}

export interface AuthRateLimitConfig {
  ipMax: number;
  ipWindowMs: number;
  uidMax: number;
  uidWindowMs: number;
  sessionIpMax: number;
  sessionIpWindowMs: number;
  sessionUidMax: number;
  sessionUidWindowMs: number;
  failClosed: boolean;
  trustProxy: boolean;
  trustedProxyHops: number;
}

export type RateLimitScope = 'default' | 'session';

const RATE_LIMIT_COLLECTION = 'authRateLimits';

let hasWarnedMissingAdminDb = false;

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

export function readAuthRateLimitConfig(env: NodeJS.ProcessEnv = process.env): AuthRateLimitConfig {
  return {
    ipMax: parseBoundedInt(env.AUTH_RATE_LIMIT_IP_MAX, 20, 1, 10_000),
    ipWindowMs: parseBoundedInt(env.AUTH_RATE_LIMIT_IP_WINDOW_MS, 60_000, 1_000, 86_400_000),
    uidMax: parseBoundedInt(env.AUTH_RATE_LIMIT_UID_MAX, 40, 1, 10_000),
    uidWindowMs: parseBoundedInt(env.AUTH_RATE_LIMIT_UID_WINDOW_MS, 60_000, 1_000, 86_400_000),
    sessionIpMax: parseBoundedInt(env.AUTH_RATE_LIMIT_SESSION_IP_MAX, 15, 1, 10_000),
    sessionIpWindowMs: parseBoundedInt(env.AUTH_RATE_LIMIT_SESSION_IP_WINDOW_MS, 60_000, 1_000, 86_400_000),
    sessionUidMax: parseBoundedInt(env.AUTH_RATE_LIMIT_SESSION_UID_MAX, 30, 1, 10_000),
    sessionUidWindowMs: parseBoundedInt(env.AUTH_RATE_LIMIT_SESSION_UID_WINDOW_MS, 60_000, 1_000, 86_400_000),
    failClosed: env.AUTH_RATE_LIMIT_FAIL_CLOSED === 'true',
    trustProxy: env.AUTH_TRUST_PROXY === 'true',
    trustedProxyHops: parseBoundedInt(env.AUTH_TRUSTED_PROXY_HOPS, 1, 1, 10),
  };
}

export interface AuthProxyConfigValidation {
  valid: boolean;
  environment: string;
  trustProxy: boolean;
  trustedProxyHops: number;
  failClosed: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validates reverse-proxy and distributed rate-limiter posture.
 * Keeps AUTH_TRUST_PROXY=false safe by default in development while warning
 * operators when deploying behind a production reverse proxy without explicit settings.
 */
export function validateAuthProxyConfig(
  env: NodeJS.ProcessEnv = process.env
): AuthProxyConfigValidation {
  const cfg = readAuthRateLimitConfig(env);
  const environment = env.NODE_ENV?.trim() || 'development';
  const errors: string[] = [];
  const warnings: string[] = [];

  const rawTrustProxy = env.AUTH_TRUST_PROXY?.trim();
  if (rawTrustProxy !== undefined && rawTrustProxy !== '' && rawTrustProxy !== 'true' && rawTrustProxy !== 'false') {
    errors.push(`AUTH_TRUST_PROXY must be "true" or "false" (received "${rawTrustProxy}").`);
  }

  const rawHops = env.AUTH_TRUSTED_PROXY_HOPS?.trim();
  if (rawHops !== undefined && rawHops !== '') {
    const parsedHops = Number.parseInt(rawHops, 10);
    if (!Number.isFinite(parsedHops) || String(parsedHops) !== rawHops || parsedHops < 1 || parsedHops > 10) {
      errors.push('AUTH_TRUSTED_PROXY_HOPS must be an integer between 1 and 10.');
    }
  }

  if (environment === 'production') {
    if (!cfg.trustProxy) {
      warnings.push(
        'NODE_ENV=production with AUTH_TRUST_PROXY=false: if running behind a reverse proxy or CDN, all clients without request.ip will collapse into a single "untrusted-proxy-unknown" rate-limit bucket.'
      );
    }
    if (!cfg.failClosed) {
      warnings.push(
        'NODE_ENV=production with AUTH_RATE_LIMIT_FAIL_CLOSED=false: distributed rate limiting will degrade to pass-through if Firestore is unreachable.'
      );
    }
  }

  return {
    valid: errors.length === 0,
    environment,
    trustProxy: cfg.trustProxy,
    trustedProxyHops: cfg.trustedProxyHops,
    failClosed: cfg.failClosed,
    errors,
    warnings,
  };
}

export function normalizeIpCandidate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate) return null;

  if (candidate.startsWith('[')) {
    const closingIdx = candidate.indexOf(']');
    if (closingIdx > 1) {
      candidate = candidate.slice(1, closingIdx);
    }
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(candidate)) {
    candidate = candidate.slice(0, candidate.lastIndexOf(':'));
  }

  if (candidate.toLowerCase().startsWith('::ffff:')) {
    const mappedV4 = candidate.slice(7);
    if (isIP(mappedV4) === 4) {
      return mappedV4;
    }
  }

  return isIP(candidate) !== 0 ? candidate : null;
}

/**
 * Resolves the client IP while enforcing trusted proxy boundaries.
 * Spoofable forwarding headers (X-Forwarded-For, X-Real-IP, CF-Connecting-IP) are
 * ignored unless AUTH_TRUST_PROXY=true, in which case X-Forwarded-For is evaluated
 * right-to-left skipping AUTH_TRUSTED_PROXY_HOPS proxy hops.
 */
export function resolveClientIp(
  request: Request,
  options?: { trustProxy?: boolean; trustedProxyHops?: number }
): string {
  const cfg = readAuthRateLimitConfig();
  const trustProxy = options?.trustProxy ?? cfg.trustProxy;
  const trustedProxyHops = Math.max(1, options?.trustedProxyHops ?? cfg.trustedProxyHops);

  const directIp = normalizeIpCandidate(
    (request as Request & { ip?: string | null }).ip ?? null
  );

  if (!trustProxy) {
    return directIp ?? 'untrusted-proxy-unknown';
  }

  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) {
    const chain = forwardedFor
      .split(',')
      .map((part) => normalizeIpCandidate(part))
      .filter((ip): ip is string => Boolean(ip));

    if (chain.length > 0) {
      const targetIndex = Math.max(0, chain.length - trustedProxyHops);
      return chain[targetIndex];
    }
  }

  const cfConnectingIp = normalizeIpCandidate(request.headers.get('cf-connecting-ip'));
  if (cfConnectingIp) return cfConnectingIp;

  const realIp = normalizeIpCandidate(request.headers.get('x-real-ip'));
  if (realIp) return realIp;

  return directIp ?? 'unknown';
}

export function hashRateLimitKey(scope: string, identifier: string): string {
  return createHash('sha256').update(`${scope}:${identifier}`).digest('hex');
}

/**
 * Atomic Firestore-backed distributed token bucket store.
 * Uses Firestore transactions against server-only `authRateLimits` documents
 * so concurrent instances cannot oversubscribe a bucket.
 */
export class FirestoreTokenBucketStore implements RateLimitStore {
  readonly mode = 'firestore-distributed' as const;

  constructor(
    private readonly db: Firestore,
    private readonly collectionName: string = RATE_LIMIT_COLLECTION
  ) {}

  async consume(
    keyHash: string,
    rule: TokenBucketRule,
    nowMs: number
  ): Promise<RateLimitStoreOutcome> {
    const safeScope = rule.scope.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'auth';
    const docId = `${safeScope}_${keyHash}`.slice(0, 128);
    const docRef = this.db.collection(this.collectionName).doc(docId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const data = snap.exists ? snap.data() : undefined;
      const refillRatePerMs = rule.capacity / rule.windowMs;

      let availableTokens = rule.capacity;
      if (
        data &&
        typeof data.tokens === 'number' &&
        typeof data.lastRefillMs === 'number' &&
        typeof data.expiresAtMs === 'number' &&
        data.expiresAtMs > nowMs
      ) {
        const elapsedMs = Math.max(0, nowMs - data.lastRefillMs);
        availableTokens = Math.min(rule.capacity, data.tokens + elapsedMs * refillRatePerMs);
      }

      if (availableTokens < 1) {
        const msUntilNextToken = Math.ceil((1 - availableTokens) / refillRatePerMs);
        const retryAfterSeconds = Math.max(1, Math.ceil(msUntilNextToken / 1000));
        return {
          allowed: false,
          remaining: 0,
          resetAtMs: nowMs + msUntilNextToken,
          retryAfterSeconds,
        };
      }

      const nextTokens = availableTokens - 1;
      const remaining = Math.max(0, Math.floor(nextTokens));
      const msUntilFull = Math.ceil((rule.capacity - nextTokens) / refillRatePerMs);
      const ttlMs = Math.max(rule.windowMs * 2, 120_000);

      tx.set(docRef, {
        scope: safeScope,
        keyHash,
        tokens: nextTokens,
        lastRefillMs: nowMs,
        expiresAtMs: nowMs + ttlMs,
        updatedAtMs: nowMs,
      });

      return {
        allowed: true,
        remaining,
        resetAtMs: nowMs + msUntilFull,
        retryAfterSeconds: 0,
      };
    });
  }
}

export interface AuthRateLimiterOptions {
  store?: RateLimitStore | null;
  getDb?: () => Firestore | null;
  now?: () => number;
  config?: Partial<AuthRateLimitConfig>;
}

export class AuthRateLimiter {
  private readonly storeOverride?: RateLimitStore | null;
  private readonly getDb: () => Firestore | null;
  private readonly now: () => number;
  private readonly configOverride?: Partial<AuthRateLimitConfig>;

  constructor(options?: AuthRateLimiterOptions) {
    this.storeOverride = options?.store;
    this.getDb = options?.getDb ?? getFirebaseAdminDb;
    this.now = options?.now ?? (() => Date.now());
    this.configOverride = options?.config;
  }

  private resolveConfig(): AuthRateLimitConfig {
    return {
      ...readAuthRateLimitConfig(),
      ...this.configOverride,
    };
  }

  private resolveStore(): RateLimitStore | null {
    if (this.storeOverride !== undefined) {
      return this.storeOverride;
    }
    const db = this.getDb();
    if (!db) {
      return null;
    }
    return new FirestoreTokenBucketStore(db);
  }

  async consumeKey(
    scope: string,
    identifier: string,
    rule: TokenBucketRule
  ): Promise<RateLimitResult> {
    const nowMs = this.now();
    const cfg = this.resolveConfig();
    const store = this.resolveStore();

    if (!store) {
      if (!hasWarnedMissingAdminDb) {
        hasWarnedMissingAdminDb = true;
        console.warn(
          '[ORI V AUTH] Distributed Firestore rate-limit backend is unavailable because Firebase Admin service account credentials are not configured. Falling back to ' +
            (cfg.failClosed ? 'fail-closed (503)' : 'degraded pass-through (not distributed)') +
            ' mode.'
        );
      }

      return {
        allowed: !cfg.failClosed,
        scope,
        limit: rule.capacity,
        remaining: cfg.failClosed ? 0 : rule.capacity,
        resetAtMs: nowMs + rule.windowMs,
        retryAfterSeconds: cfg.failClosed ? 60 : 0,
        backendMode: 'unavailable',
        degraded: true,
        unavailable: true,
        reason: 'RATE_LIMIT_PERSISTENCE_UNAVAILABLE',
      };
    }

    const keyHash = hashRateLimitKey(scope, identifier);
    try {
      const outcome = await store.consume(keyHash, rule, nowMs);
      return {
        ...outcome,
        scope,
        limit: rule.capacity,
        backendMode: store.mode,
        degraded: false,
      };
    } catch {
      return {
        allowed: !cfg.failClosed,
        scope,
        limit: rule.capacity,
        remaining: cfg.failClosed ? 0 : rule.capacity,
        resetAtMs: nowMs + rule.windowMs,
        retryAfterSeconds: cfg.failClosed ? 30 : 0,
        backendMode: 'unavailable',
        degraded: true,
        unavailable: true,
        reason: 'RATE_LIMIT_STORE_ERROR',
      };
    }
  }

  async consumeIp(request: Request, scope: RateLimitScope = 'default'): Promise<RateLimitResult> {
    const cfg = this.resolveConfig();
    const clientIp = resolveClientIp(request, {
      trustProxy: cfg.trustProxy,
      trustedProxyHops: cfg.trustedProxyHops,
    });

    const rule: TokenBucketRule =
      scope === 'session'
        ? {
            scope: 'auth_session_ip',
            capacity: cfg.sessionIpMax,
            windowMs: cfg.sessionIpWindowMs,
          }
        : {
            scope: 'auth_ip',
            capacity: cfg.ipMax,
            windowMs: cfg.ipWindowMs,
          };

    return this.consumeKey(rule.scope, clientIp, rule);
  }

  async consumeUid(uid: string, scope: RateLimitScope = 'default'): Promise<RateLimitResult> {
    const cfg = this.resolveConfig();
    const rule: TokenBucketRule =
      scope === 'session'
        ? {
            scope: 'auth_session_uid',
            capacity: cfg.sessionUidMax,
            windowMs: cfg.sessionUidWindowMs,
          }
        : {
            scope: 'auth_uid',
            capacity: cfg.uidMax,
            windowMs: cfg.uidWindowMs,
          };

    return this.consumeKey(rule.scope, uid, rule);
  }
}

export function buildRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(result.limit),
    'X-RateLimit-Remaining': String(Math.max(0, result.remaining)),
    'X-RateLimit-Reset': String(Math.ceil(result.resetAtMs / 1000)),
    'X-RateLimit-Backend': result.backendMode,
  };

  if (result.degraded) {
    headers['X-RateLimit-Degraded'] = 'true';
  }

  if (!result.allowed && result.retryAfterSeconds > 0) {
    headers['Retry-After'] = String(result.retryAfterSeconds);
  }

  return headers;
}

export const defaultAuthRateLimiter = new AuthRateLimiter();
