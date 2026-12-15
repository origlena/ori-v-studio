import { NextRequest, NextResponse } from 'next/server';
import type { Auth } from 'firebase-admin/auth';
import { z } from 'zod';
import {
  type FirebaseAdminStatus,
  SESSION_COOKIE_NAME,
  type TokenVerificationResult,
  extractBearerTokenFromRequest,
  extractSessionCookieFromRequest,
  getFirebaseAdminAuth,
  getFirebaseAdminStatus,
  isSameOriginMutation,
  verifyIdTokenDetailed,
} from '@/lib/firebase/admin';
import {
  type AuthGuardDependencies,
  authErrorResponse,
  authenticateRequest,
  buildNoStoreSecurityHeaders,
  requireAuth,
} from '@/server/auth/auth-guard';
import {
  AuthRateLimiter,
  buildRateLimitHeaders,
  defaultAuthRateLimiter,
} from '@/server/auth/rate-limiter';

const DEFAULT_SESSION_MAX_AGE_SEC = 5 * 24 * 60 * 60; // 5 days
const ID_TOKEN_COOKIE_MAX_AGE_SEC = 60 * 60; // 1 hour

const sessionPostBodySchema = z
  .object({
    idToken: z.string().trim().min(10, 'Firebase ID token is malformed.').max(8192).optional(),
    expiresInSeconds: z.number().int().min(300).max(14 * 24 * 60 * 60).optional(),
  })
  .strict();

const sessionDeleteBodySchema = z
  .object({
    revokeTokens: z.boolean().optional(),
  })
  .strict();

export interface SessionRouteDependencies {
  getAdminAuth?: () => Auth | null;
  getAdminStatus?: () => FirebaseAdminStatus;
  verifyIdToken?: (
    token: string,
    options?: { checkRevoked?: boolean }
  ) => Promise<TokenVerificationResult>;
  rateLimiter?: AuthRateLimiter;
  checkSameOrigin?: (request: Request) => boolean;
  guardDeps?: AuthGuardDependencies;
  isProduction?: boolean;
}

function resolveSessionMaxAgeSeconds(requestedSeconds?: number): number {
  const envMax = Number.parseInt(process.env.AUTH_SESSION_MAX_AGE_SEC ?? '', 10);
  const configured =
    Number.isFinite(envMax) && envMax >= 300 && envMax <= 14 * 24 * 60 * 60
      ? envMax
      : DEFAULT_SESSION_MAX_AGE_SEC;

  if (typeof requestedSeconds === 'number') {
    return Math.min(requestedSeconds, configured);
  }
  return configured;
}

function isHttpsRequest(request: Request): boolean {
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (forwardedProto === 'https') return true;
  if (forwardedProto === 'http') return false;
  return request.url.toLowerCase().startsWith('https://');
}

export function buildSessionCookieHeader(
  value: string,
  maxAgeSeconds: number,
  options?: { isProduction?: boolean; isHttps?: boolean }
): string {
  const encoded = encodeURIComponent(value);
  const isProd = options?.isProduction ?? process.env.NODE_ENV === 'production';
  const useSecureContext = isProd || Boolean(options?.isHttps);

  const parts = [
    `${SESSION_COOKIE_NAME}=${encoded}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
  ];

  if (maxAgeSeconds <= 0) {
    parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  }

  if (useSecureContext) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }

  return parts.join('; ');
}

export function createSessionRouteHandlers(deps: SessionRouteDependencies = {}) {
  const getAdminAuth = deps.getAdminAuth ?? getFirebaseAdminAuth;
  const getAdminStatus = deps.getAdminStatus ?? getFirebaseAdminStatus;
  const verifyIdToken = deps.verifyIdToken ?? verifyIdTokenDetailed;
  const rateLimiter = deps.rateLimiter ?? defaultAuthRateLimiter;
  const checkSameOrigin = deps.checkSameOrigin ?? isSameOriginMutation;
  const guardDeps: AuthGuardDependencies = {
    getAdminStatus,
    verifyIdToken,
    rateLimiter,
    checkSameOrigin,
    ...deps.guardDeps,
  };

  async function GET(req: NextRequest) {
    const authResult = await requireAuth(req, {
      checkRevoked: true,
      rateLimit: { enabled: true, scope: 'session' },
      deps: guardDeps,
    });

    if (!authResult.ok) {
      return authResult.response;
    }

    const { user, headers } = authResult;
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAtSec = user.expiresAt ?? null;
    const remainingSec = expiresAtSec !== null ? Math.max(0, expiresAtSec - nowSec) : null;

    return NextResponse.json(
      {
        authenticated: true,
        user: {
          uid: user.uid,
          email: user.email,
          emailVerified: user.emailVerified,
          name: user.name,
        },
        session: {
          authSource: user.authSource,
          revocationChecked: user.revocationChecked,
          expiresAt: expiresAtSec ? new Date(expiresAtSec * 1000).toISOString() : null,
          remainingSeconds: remainingSec,
          refreshRecommended: remainingSec !== null && remainingSec < 15 * 60,
        },
        adminStatus: getAdminStatus(),
      },
      { headers }
    );
  }

  async function POST(req: NextRequest) {
    const baseHeaders = buildNoStoreSecurityHeaders();
    if (!checkSameOrigin(req)) {
      return NextResponse.json(
        { authenticated: false, error: 'Forbidden: cross-origin session mutation rejected.', code: 'CSRF_FORBIDDEN' },
        { status: 403, headers: baseHeaders }
      );
    }

    const ipRateLimit = await rateLimiter.consumeIp(req, 'session');
    const ipHeaders = buildNoStoreSecurityHeaders(buildRateLimitHeaders(ipRateLimit));
    if (!ipRateLimit.allowed) {
      return NextResponse.json(
        {
          authenticated: false,
          error: ipRateLimit.unavailable
            ? 'Authentication rate-limit store is temporarily unavailable.'
            : 'Too many session creation requests from this IP. Retry after backoff.',
          code: ipRateLimit.unavailable ? 'AUTH_RATE_LIMITER_UNAVAILABLE' : 'RATE_LIMITED',
        },
        { status: ipRateLimit.unavailable ? 503 : 429, headers: ipHeaders }
      );
    }

    const adminAuth = getAdminAuth();
    const adminStatus = getAdminStatus();
    if (!adminAuth || !adminStatus.canVerifyIdTokens) {
      return NextResponse.json(
        {
          authenticated: false,
          error: 'Firebase Admin SDK is not configured on this server.',
          code: 'AUTH_SERVICE_UNAVAILABLE',
        },
        { status: 503, headers: ipHeaders }
      );
    }

    let idToken = extractBearerTokenFromRequest(req) ?? '';
    let requestedMaxAgeSec: number | undefined;

    const rawBodyText = await req.text().catch(() => '');
    if (rawBodyText.trim().length > 0) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBodyText);
      } catch {
        return NextResponse.json(
          { authenticated: false, error: 'Invalid JSON request body.', code: 'INVALID_REQUEST' },
          { status: 400, headers: ipHeaders }
        );
      }

      const parsed = sessionPostBodySchema.safeParse(parsedJson);
      if (!parsed.success) {
        return NextResponse.json(
          {
            authenticated: false,
            error: parsed.error.issues[0]?.message ?? 'Invalid session request payload.',
            code: 'INVALID_REQUEST',
          },
          { status: 400, headers: ipHeaders }
        );
      }

      if (!idToken && parsed.data.idToken) {
        idToken = parsed.data.idToken;
      }
      requestedMaxAgeSec = parsed.data.expiresInSeconds;
    }

    if (!idToken) {
      return NextResponse.json(
        { authenticated: false, error: 'Missing Firebase ID token.', code: 'MISSING_CREDENTIALS' },
        { status: 400, headers: ipHeaders }
      );
    }

    const verification = await verifyIdToken(idToken, {
      checkRevoked: adminStatus.hasServiceAccount,
    });
    if (!verification.ok) {
      const isUnavailable = verification.code === 'SERVICE_UNAVAILABLE';
      const status = isUnavailable ? 503 : 401;
      return NextResponse.json(
        {
          authenticated: false,
          error: verification.message,
          code: isUnavailable ? 'AUTH_SERVICE_UNAVAILABLE' : verification.code,
        },
        { status, headers: ipHeaders }
      );
    }

    const decoded = verification.decoded;
    const uid = typeof decoded.uid === 'string' ? decoded.uid.trim() : '';
    if (!uid) {
      return NextResponse.json(
        { authenticated: false, error: 'Verified token is missing UID.', code: 'INVALID_TOKEN' },
        { status: 401, headers: ipHeaders }
      );
    }

    const uidRateLimit = await rateLimiter.consumeUid(uid, 'session');
    const combinedHeaders = buildNoStoreSecurityHeaders(buildRateLimitHeaders(uidRateLimit));
    if (!uidRateLimit.allowed) {
      return NextResponse.json(
        {
          authenticated: false,
          error: uidRateLimit.unavailable
            ? 'Authentication rate-limit store is temporarily unavailable.'
            : 'Too many session updates for this user. Retry after backoff.',
          code: uidRateLimit.unavailable ? 'AUTH_RATE_LIMITER_UNAVAILABLE' : 'RATE_LIMITED',
        },
        { status: uidRateLimit.unavailable ? 503 : 429, headers: combinedHeaders }
      );
    }

    let cookieValue = idToken;
    let maxAgeSeconds = ID_TOKEN_COOKIE_MAX_AGE_SEC;
    let sessionMode: 'session-cookie' | 'id-token-fallback' = 'id-token-fallback';

    if (typeof decoded.exp === 'number') {
      const remainingTokenTtl = Math.max(60, decoded.exp - Math.floor(Date.now() / 1000));
      maxAgeSeconds = Math.min(ID_TOKEN_COOKIE_MAX_AGE_SEC, remainingTokenTtl);
    }

    if (adminStatus.hasServiceAccount) {
      const targetMaxAge = resolveSessionMaxAgeSeconds(requestedMaxAgeSec);
      try {
        cookieValue = await adminAuth.createSessionCookie(idToken, {
          expiresIn: targetMaxAge * 1000,
        });
        maxAgeSeconds = targetMaxAge;
        sessionMode = 'session-cookie';
      } catch {
        cookieValue = idToken;
        sessionMode = 'id-token-fallback';
      }
    }

    const expiresAt = new Date(Date.now() + maxAgeSeconds * 1000).toISOString();
    const response = NextResponse.json(
      {
        authenticated: true,
        uid,
        emailVerified: Boolean(decoded.email_verified),
        session: {
          mode: sessionMode,
          revocationSupported: adminStatus.hasServiceAccount,
          expiresAt,
          maxAgeSeconds,
        },
      },
      { headers: combinedHeaders }
    );

    response.headers.set(
      'Set-Cookie',
      buildSessionCookieHeader(cookieValue, maxAgeSeconds, {
        isProduction: deps.isProduction,
        isHttps: isHttpsRequest(req),
      })
    );
    return response;
  }

  async function DELETE(req: NextRequest) {
    const baseHeaders = buildNoStoreSecurityHeaders();
    if (!checkSameOrigin(req)) {
      return NextResponse.json(
        { authenticated: false, error: 'Forbidden: cross-origin logout rejected.', code: 'CSRF_FORBIDDEN' },
        { status: 403, headers: baseHeaders }
      );
    }

    const ipRateLimit = await rateLimiter.consumeIp(req, 'session');
    const ipHeaders = buildNoStoreSecurityHeaders(buildRateLimitHeaders(ipRateLimit));
    if (!ipRateLimit.allowed) {
      return NextResponse.json(
        {
          authenticated: false,
          error: ipRateLimit.unavailable
            ? 'Authentication rate-limit store is temporarily unavailable.'
            : 'Too many logout requests from this IP. Retry after backoff.',
          code: ipRateLimit.unavailable ? 'AUTH_RATE_LIMITER_UNAVAILABLE' : 'RATE_LIMITED',
        },
        { status: ipRateLimit.unavailable ? 503 : 429, headers: ipHeaders }
      );
    }

    let revokeRequested = req.nextUrl.searchParams.get('revoke') !== 'false';
    const rawBodyText = await req.text().catch(() => '');
    if (rawBodyText.trim().length > 0) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBodyText);
      } catch {
        return NextResponse.json(
          { authenticated: false, error: 'Invalid JSON request body.', code: 'INVALID_REQUEST' },
          { status: 400, headers: ipHeaders }
        );
      }

      const parsed = sessionDeleteBodySchema.safeParse(parsedJson);
      if (!parsed.success) {
        return NextResponse.json(
          {
            authenticated: false,
            error: parsed.error.issues[0]?.message ?? 'Invalid logout payload.',
            code: 'INVALID_REQUEST',
          },
          { status: 400, headers: ipHeaders }
        );
      }

      if (typeof parsed.data.revokeTokens === 'boolean') {
        revokeRequested = parsed.data.revokeTokens;
      }
    }

    let revoked = false;
    let revocationReason: 'revoked' | 'not-requested' | 'no-active-session' | 'service-account-required' | 'revocation-failed' =
      revokeRequested ? 'no-active-session' : 'not-requested';

    const hasCredentials =
      Boolean(extractBearerTokenFromRequest(req)) || Boolean(extractSessionCookieFromRequest(req));

    if (revokeRequested && hasCredentials) {
      const authResult = await authenticateRequest(req, {
        checkRevoked: false,
        rateLimit: { enabled: true, scope: 'session', skipIp: true },
        deps: guardDeps,
      });

      if (authResult.ok) {
        const adminStatus = getAdminStatus();
        const adminAuth = getAdminAuth();
        if (!adminStatus.hasServiceAccount || !adminAuth) {
          revocationReason = 'service-account-required';
        } else {
          try {
            await adminAuth.revokeRefreshTokens(authResult.user.uid);
            revoked = true;
            revocationReason = 'revoked';
          } catch {
            revocationReason = 'revocation-failed';
          }
        }
      } else if (authResult.status === 429 || authResult.status === 503) {
        return authErrorResponse(authResult);
      }
    }

    const response = NextResponse.json(
      {
        authenticated: false,
        cleared: true,
        revoked,
        revocationStatus: revocationReason,
      },
      { headers: ipHeaders }
    );

    response.headers.set(
      'Set-Cookie',
      buildSessionCookieHeader('', 0, {
        isProduction: deps.isProduction,
        isHttps: isHttpsRequest(req),
      })
    );
    return response;
  }

  return { GET, POST, DELETE };
}
