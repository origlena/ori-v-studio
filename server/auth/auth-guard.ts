import { NextResponse } from 'next/server';
import type { DecodedIdToken } from 'firebase-admin/auth';
import {
  type FirebaseAdminStatus,
  type TokenVerificationResult,
  extractBearerTokenFromRequest,
  extractSessionCookieFromRequest,
  getFirebaseAdminDb,
  getFirebaseAdminStatus,
  isSameOriginMutation,
  verifyIdTokenDetailed,
  verifySessionCookieDetailed,
} from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';
import {
  AuthRateLimiter,
  type RateLimitResult,
  type RateLimitScope,
  buildRateLimitHeaders,
  defaultAuthRateLimiter,
} from '@/server/auth/rate-limiter';
import type { UserProfile } from '@/types';

export type AccountRole = UserProfile['accountRole'];

const VALID_ACCOUNT_ROLES = new Set<AccountRole>(['student', 'engineer', 'teacher', 'admin']);

export type AuthSource = 'bearer' | 'session-cookie' | 'session-fallback-id-token';

export interface AuthenticatedUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  authSource: AuthSource;
  revocationChecked: boolean;
  accountRole?: AccountRole;
  authTime?: number;
  issuedAt?: number;
  expiresAt?: number;
  provider?: string;
  claims: DecodedIdToken;
}

export type AuthErrorCode =
  | 'MISSING_CREDENTIALS'
  | 'INVALID_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'SESSION_REVOKED'
  | 'CSRF_FORBIDDEN'
  | 'INSUFFICIENT_ROLE'
  | 'EMAIL_UNVERIFIED'
  | 'RATE_LIMITED'
  | 'AUTH_RATE_LIMITER_UNAVAILABLE'
  | 'AUTH_SERVICE_UNAVAILABLE';

export interface AuthGuardDependencies {
  getAdminStatus?: () => FirebaseAdminStatus;
  verifyIdToken?: (
    token: string,
    options?: { checkRevoked?: boolean }
  ) => Promise<TokenVerificationResult>;
  verifySessionCookie?: (
    cookieValue: string,
    options?: { checkRevoked?: boolean }
  ) => Promise<TokenVerificationResult>;
  checkSameOrigin?: (request: Request) => boolean;
  resolveAccountRole?: (uid: string, decoded: DecodedIdToken) => Promise<AccountRole | null>;
  rateLimiter?: AuthRateLimiter;
}

export interface AuthGuardOptions {
  requireCsrf?: boolean;
  checkRevoked?: boolean;
  requireEmailVerified?: boolean;
  requiredRoles?: AccountRole[];
  rateLimit?: {
    enabled?: boolean;
    scope?: RateLimitScope;
    skipIp?: boolean;
    skipUid?: boolean;
  };
  deps?: AuthGuardDependencies;
}

export interface AuthSuccessResult {
  ok: true;
  user: AuthenticatedUser;
  headers: Record<string, string>;
  rateLimit: {
    ip?: RateLimitResult;
    uid?: RateLimitResult;
  };
}

export interface AuthFailureResult {
  ok: false;
  status: 401 | 403 | 429 | 503;
  code: AuthErrorCode;
  error: string;
  headers: Record<string, string>;
}

function assertServerRuntime(): void {
  if (typeof window !== 'undefined') {
    throw new Error('server/auth/auth-guard must never execute in browser code.');
  }
}

export function buildNoStoreSecurityHeaders(
  extraHeaders?: Record<string, string>
): Record<string, string> {
  return {
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  };
}

async function defaultResolveAccountRole(
  uid: string,
  decoded: DecodedIdToken
): Promise<AccountRole | null> {
  const db = getFirebaseAdminDb();
  if (db) {
    const snap = await db.collection(FIRESTORE_COLLECTIONS.USERS).doc(uid).get();
    const storedRole = snap.data()?.accountRole;
    if (typeof storedRole === 'string' && VALID_ACCOUNT_ROLES.has(storedRole as AccountRole)) {
      return storedRole as AccountRole;
    }
    return 'student';
  }

  const claimRole = (decoded as Record<string, unknown>).accountRole;
  if (typeof claimRole === 'string' && VALID_ACCOUNT_ROLES.has(claimRole as AccountRole)) {
    return claimRole as AccountRole;
  }

  return null;
}

function mapVerificationFailure(result: Extract<TokenVerificationResult, { ok: false }>): {
  status: 401 | 503;
  code: AuthErrorCode;
  error: string;
} {
  switch (result.code) {
    case 'MISSING_TOKEN':
      return {
        status: 401,
        code: 'MISSING_CREDENTIALS',
        error: 'Unauthorized. Valid Firebase authentication credentials are required.',
      };
    case 'TOKEN_EXPIRED':
      return {
        status: 401,
        code: 'TOKEN_EXPIRED',
        error: result.message,
      };
    case 'SESSION_REVOKED':
      return {
        status: 401,
        code: 'SESSION_REVOKED',
        error: result.message,
      };
    case 'SERVICE_UNAVAILABLE':
      return {
        status: 503,
        code: 'AUTH_SERVICE_UNAVAILABLE',
        error: result.message,
      };
    case 'INVALID_TOKEN':
    default:
      return {
        status: 401,
        code: 'INVALID_TOKEN',
        error: result.message,
      };
  }
}

export async function authenticateRequest(
  request: Request,
  options: AuthGuardOptions = {}
): Promise<AuthSuccessResult | AuthFailureResult> {
  assertServerRuntime();

  const deps = options.deps ?? {};
  const checkSameOrigin = deps.checkSameOrigin ?? isSameOriginMutation;
  const getAdminStatus = deps.getAdminStatus ?? getFirebaseAdminStatus;
  const verifyIdToken = deps.verifyIdToken ?? verifyIdTokenDetailed;
  const verifySessionCookie = deps.verifySessionCookie ?? verifySessionCookieDetailed;
  const resolveRole = deps.resolveAccountRole ?? defaultResolveAccountRole;
  const rateLimiter = deps.rateLimiter ?? defaultAuthRateLimiter;

  const rateLimitEnabled = options.rateLimit?.enabled !== false;
  const rateLimitScope: RateLimitScope = options.rateLimit?.scope ?? 'default';
  let responseHeaders = buildNoStoreSecurityHeaders();
  let ipRateLimit: RateLimitResult | undefined;
  let uidRateLimit: RateLimitResult | undefined;

  if (options.requireCsrf && !checkSameOrigin(request)) {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_FORBIDDEN',
      error: 'Forbidden: cross-origin mutation rejected.',
      headers: responseHeaders,
    };
  }

  if (rateLimitEnabled && !options.rateLimit?.skipIp) {
    ipRateLimit = await rateLimiter.consumeIp(request, rateLimitScope);
    responseHeaders = {
      ...responseHeaders,
      ...buildRateLimitHeaders(ipRateLimit),
    };
    if (!ipRateLimit.allowed) {
      return {
        ok: false,
        status: ipRateLimit.unavailable ? 503 : 429,
        code: ipRateLimit.unavailable ? 'AUTH_RATE_LIMITER_UNAVAILABLE' : 'RATE_LIMITED',
        error: ipRateLimit.unavailable
          ? 'Authentication rate-limit store is temporarily unavailable.'
          : 'Too many authentication requests from this IP. Retry after backoff.',
        headers: responseHeaders,
      };
    }
  }

  const rawAuthHeader = request.headers.get('authorization');
  const bearerToken = extractBearerTokenFromRequest(request);
  const sessionCookie = extractSessionCookieFromRequest(request);
  const checkRevoked = options.checkRevoked !== false;

  let decodedResult: TokenVerificationResult | null = null;
  let authSource: AuthSource = 'bearer';

  if (rawAuthHeader && !bearerToken) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_TOKEN',
      error: 'Malformed Authorization header. Expected Bearer token.',
      headers: responseHeaders,
    };
  }

  if (bearerToken) {
    authSource = 'bearer';
    decodedResult = await verifyIdToken(bearerToken, { checkRevoked });
  } else if (sessionCookie) {
    const adminStatus = getAdminStatus();
    if (adminStatus.hasServiceAccount) {
      authSource = 'session-cookie';
      const cookieResult = await verifySessionCookie(sessionCookie, { checkRevoked });
      if (!cookieResult.ok && cookieResult.code === 'INVALID_TOKEN') {
        // When Admin SDK runs in mixed/fallback environments, verify if cookie holds a short-lived ID token
        const fallbackResult = await verifyIdToken(sessionCookie, { checkRevoked });
        if (fallbackResult.ok) {
          decodedResult = fallbackResult;
          authSource = 'session-fallback-id-token';
        } else {
          decodedResult = cookieResult;
        }
      } else {
        decodedResult = cookieResult;
      }
    } else {
      authSource = 'session-fallback-id-token';
      decodedResult = await verifyIdToken(sessionCookie, { checkRevoked: false });
    }
  } else {
    return {
      ok: false,
      status: 401,
      code: 'MISSING_CREDENTIALS',
      error: 'Unauthorized. Valid Firebase authentication credentials are required.',
      headers: responseHeaders,
    };
  }

  if (!decodedResult.ok) {
    const mapped = mapVerificationFailure(decodedResult);
    return {
      ok: false,
      status: mapped.status,
      code: mapped.code,
      error: mapped.error,
      headers: responseHeaders,
    };
  }

  const decoded = decodedResult.decoded;
  const uid = typeof decoded.uid === 'string' ? decoded.uid.trim() : '';
  if (!uid) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_TOKEN',
      error: 'Verified Firebase token does not contain a valid UID.',
      headers: responseHeaders,
    };
  }

  if (rateLimitEnabled && !options.rateLimit?.skipUid) {
    uidRateLimit = await rateLimiter.consumeUid(uid, rateLimitScope);
    responseHeaders = {
      ...responseHeaders,
      ...buildRateLimitHeaders(uidRateLimit),
    };
    if (!uidRateLimit.allowed) {
      return {
        ok: false,
        status: uidRateLimit.unavailable ? 503 : 429,
        code: uidRateLimit.unavailable ? 'AUTH_RATE_LIMITER_UNAVAILABLE' : 'RATE_LIMITED',
        error: uidRateLimit.unavailable
          ? 'Authentication rate-limit store is temporarily unavailable.'
          : 'Too many requests for this authenticated user. Retry after backoff.',
        headers: responseHeaders,
      };
    }
  }

  if (options.requireEmailVerified && !decoded.email_verified) {
    return {
      ok: false,
      status: 403,
      code: 'EMAIL_UNVERIFIED',
      error: 'Forbidden: verified email address is required.',
      headers: responseHeaders,
    };
  }

  let accountRole: AccountRole | undefined;
  if (options.requiredRoles && options.requiredRoles.length > 0) {
    try {
      const resolved = await resolveRole(uid, decoded);
      if (!resolved) {
        return {
          ok: false,
          status: 503,
          code: 'AUTH_SERVICE_UNAVAILABLE',
          error:
            'Firebase Admin service account credentials are required to verify account roles on the server.',
          headers: responseHeaders,
        };
      }
      accountRole = resolved;
      if (!options.requiredRoles.includes(resolved)) {
        return {
          ok: false,
          status: 403,
          code: 'INSUFFICIENT_ROLE',
          error: 'Forbidden: your account role does not permit this operation.',
          headers: responseHeaders,
        };
      }
    } catch {
      return {
        ok: false,
        status: 503,
        code: 'AUTH_SERVICE_UNAVAILABLE',
        error: 'Unable to resolve user authorization role.',
        headers: responseHeaders,
      };
    }
  }

  const signInProvider =
    decoded.firebase && typeof decoded.firebase.sign_in_provider === 'string'
      ? decoded.firebase.sign_in_provider
      : undefined;

  return {
    ok: true,
    user: {
      uid,
      email: typeof decoded.email === 'string' ? decoded.email : null,
      emailVerified: Boolean(decoded.email_verified),
      name: typeof decoded.name === 'string' ? decoded.name : null,
      authSource,
      revocationChecked: decodedResult.revocationChecked,
      ...(accountRole ? { accountRole } : {}),
      ...(typeof decoded.auth_time === 'number' ? { authTime: decoded.auth_time } : {}),
      ...(typeof decoded.iat === 'number' ? { issuedAt: decoded.iat } : {}),
      ...(typeof decoded.exp === 'number' ? { expiresAt: decoded.exp } : {}),
      ...(signInProvider ? { provider: signInProvider } : {}),
      claims: decoded,
    },
    headers: responseHeaders,
    rateLimit: {
      ip: ipRateLimit,
      uid: uidRateLimit,
    },
  };
}

export function authErrorResponse(failure: AuthFailureResult): NextResponse {
  return NextResponse.json(
    {
      authenticated: false,
      error: failure.error,
      code: failure.code,
    },
    {
      status: failure.status,
      headers: failure.headers,
    }
  );
}

export async function requireAuth(
  request: Request,
  options: AuthGuardOptions = {}
): Promise<
  | { ok: true; user: AuthenticatedUser; headers: Record<string, string>; rateLimit: AuthSuccessResult['rateLimit'] }
  | { ok: false; response: NextResponse }
> {
  const result = await authenticateRequest(request, options);
  if (!result.ok) {
    return {
      ok: false,
      response: authErrorResponse(result),
    };
  }
  return {
    ok: true,
    user: result.user,
    headers: result.headers,
    rateLimit: result.rateLimit,
  };
}
