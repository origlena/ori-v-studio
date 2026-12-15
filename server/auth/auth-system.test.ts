import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Auth, DecodedIdToken } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';
import { NextRequest } from 'next/server';
import {
  type FirebaseAdminStatus,
  SESSION_COOKIE_NAME,
  classifyFirebaseAuthError,
  isSameOriginMutation,
} from '@/lib/firebase/admin';
import { authenticateRequest } from '@/server/auth/auth-guard';
import {
  AuthRateLimiter,
  FirestoreTokenBucketStore,
  hashRateLimitKey,
  resolveClientIp,
} from '@/server/auth/rate-limiter';
import {
  DELETE as realSessionDelete,
  GET as realSessionGet,
  POST as realSessionPost,
} from '@/app/api/auth/session/route';
import {
  buildSessionCookieHeader,
  createSessionRouteHandlers,
} from '@/server/auth/session-handler';

function makeDecodedToken(overrides: Partial<DecodedIdToken> = {}): DecodedIdToken {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    aud: 'analytical-portfolio-xqmt3',
    auth_time: nowSec - 30,
    exp: nowSec + 3600,
    firebase: {
      identities: { email: ['engineer@oriv.studio'] },
      sign_in_provider: 'password',
    },
    iat: nowSec - 30,
    iss: 'https://securetoken.google.com/analytical-portfolio-xqmt3',
    sub: 'uid_test_engineer_1',
    uid: 'uid_test_engineer_1',
    email: 'engineer@oriv.studio',
    email_verified: true,
    name: 'Ori Engineer',
    ...overrides,
  } as DecodedIdToken;
}

/**
 * Deterministic transactional Firestore double used strictly in unit tests to simulate
 * serialized optimistic concurrency inside `db.runTransaction(...)`.
 */
class TransactionalFirestoreDouble {
  readonly docs = new Map<string, Record<string, unknown>>();
  private txChain: Promise<unknown> = Promise.resolve();

  collection(name: string) {
    return {
      doc: (id: string) => {
        const key = `${name}/${id}`;
        return { key };
      },
    };
  }

  runTransaction<T>(fn: (tx: {
    get: (ref: { key: string }) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>;
    set: (ref: { key: string }, value: Record<string, unknown>) => void;
  }) => Promise<T>): Promise<T> {
    const run = this.txChain.then(async () => {
      const pendingWrites = new Map<string, Record<string, unknown>>();
      const tx = {
        get: async (ref: { key: string }) => {
          await Promise.resolve();
          const stored = this.docs.get(ref.key);
          return {
            exists: stored !== undefined,
            data: () => (stored ? { ...stored } : undefined),
          };
        },
        set: (ref: { key: string }, value: Record<string, unknown>) => {
          pendingWrites.set(ref.key, { ...value });
        },
      };
      const result = await fn(tx);
      for (const [key, val] of pendingWrites.entries()) {
        this.docs.set(key, val);
      }
      return result;
    });

    this.txChain = run.catch(() => undefined);
    return run;
  }
}

const SERVICE_ACCOUNT_STATUS: FirebaseAdminStatus = {
  canVerifyIdTokens: true,
  hasServiceAccount: true,
  projectId: 'analytical-portfolio-xqmt3',
  databaseId: 'ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf',
};

const STARTER_TIER_STATUS: FirebaseAdminStatus = {
  canVerifyIdTokens: true,
  hasServiceAccount: false,
  projectId: 'analytical-portfolio-xqmt3',
  databaseId: 'ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf',
};

test('Auth Classifier [Real]: distinguishes expired, revoked, network, and invalid tokens accurately', () => {
  assert.equal(
    classifyFirebaseAuthError({ code: 'auth/id-token-expired' }, 'id-token').code,
    'TOKEN_EXPIRED'
  );
  assert.equal(
    classifyFirebaseAuthError({ code: 'auth/session-cookie-expired' }, 'session-cookie').code,
    'TOKEN_EXPIRED'
  );
  assert.equal(
    classifyFirebaseAuthError({ code: 'auth/id-token-revoked' }, 'id-token').code,
    'SESSION_REVOKED'
  );
  assert.equal(
    classifyFirebaseAuthError({ code: 'auth/session-cookie-revoked' }, 'session-cookie').code,
    'SESSION_REVOKED'
  );
  assert.equal(
    classifyFirebaseAuthError({ code: 'auth/user-disabled' }, 'id-token').code,
    'SESSION_REVOKED'
  );
  assert.equal(
    classifyFirebaseAuthError({ code: 'app/network-error' }, 'id-token').code,
    'SERVICE_UNAVAILABLE'
  );
  assert.equal(
    classifyFirebaseAuthError({ code: 'auth/argument-error' }, 'id-token').code,
    'INVALID_TOKEN'
  );
});

test('Auth Guard [Test Double]: authenticates Bearer ID token & session cookie and enforces strict Bearer precedence', async () => {
  const firestoreDouble = new TransactionalFirestoreDouble();
  const limiter = new AuthRateLimiter({
    store: new FirestoreTokenBucketStore(firestoreDouble as unknown as Firestore),
  });
  const decoded = makeDecodedToken({ uid: 'uid_valid_42' });

  const bearerReq = new NextRequest('https://studio.oriv.app/api/projects', {
    method: 'GET',
    headers: {
      host: 'studio.oriv.app',
      authorization: 'Bearer valid.id.token',
    },
  });

  const bearerAuth = await authenticateRequest(bearerReq, {
    deps: {
      rateLimiter: limiter,
      getAdminStatus: () => SERVICE_ACCOUNT_STATUS,
      verifyIdToken: async (token) =>
        token === 'valid.id.token'
          ? { ok: true, decoded, revocationChecked: true }
          : { ok: false, code: 'INVALID_TOKEN', message: 'Invalid Firebase ID token.' },
    },
  });

  assert.equal(bearerAuth.ok, true);
  if (bearerAuth.ok) {
    assert.equal(bearerAuth.user.uid, 'uid_valid_42');
    assert.equal(bearerAuth.user.authSource, 'bearer');
    assert.equal(bearerAuth.user.revocationChecked, true);
    assert.match(bearerAuth.headers['Cache-Control'], /no-store/);
  }

  // Malformed Bearer header must fail 401 instead of falling back to cookie
  const malformedAndCookieReq = new NextRequest('https://studio.oriv.app/api/projects', {
    method: 'GET',
    headers: {
      host: 'studio.oriv.app',
      authorization: 'Bearer bogus.invalid.token',
      cookie: `${SESSION_COOKIE_NAME}=valid.session.cookie`,
    },
  });

  const maskedFailure = await authenticateRequest(malformedAndCookieReq, {
    deps: {
      rateLimiter: limiter,
      getAdminStatus: () => SERVICE_ACCOUNT_STATUS,
      verifyIdToken: async () => ({
        ok: false,
        code: 'INVALID_TOKEN',
        message: 'Invalid Firebase ID token.',
      }),
      verifySessionCookie: async () => ({ ok: true, decoded, revocationChecked: true }),
    },
  });

  assert.equal(maskedFailure.ok, false);
  if (!maskedFailure.ok) {
    assert.equal(maskedFailure.status, 401);
    assert.equal(maskedFailure.code, 'INVALID_TOKEN');
  }
});

test('Auth Guard [Test Double]: rejects expired tokens, revoked sessions, and unauthorized roles with consistent codes', async () => {
  const firestoreDouble = new TransactionalFirestoreDouble();
  const limiter = new AuthRateLimiter({
    store: new FirestoreTokenBucketStore(firestoreDouble as unknown as Firestore),
  });

  const expiredRes = await authenticateRequest(
    new NextRequest('https://studio.oriv.app/api/profile', {
      headers: { host: 'studio.oriv.app', authorization: 'Bearer expired.jwt.token' },
    }),
    {
      deps: {
        rateLimiter: limiter,
        getAdminStatus: () => SERVICE_ACCOUNT_STATUS,
        verifyIdToken: async () => ({
          ok: false,
          code: 'TOKEN_EXPIRED',
          message: 'Firebase ID token has expired.',
        }),
      },
    }
  );
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) {
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.code, 'TOKEN_EXPIRED');
  }

  const revokedCookieRes = await authenticateRequest(
    new NextRequest('https://studio.oriv.app/api/profile', {
      headers: {
        host: 'studio.oriv.app',
        cookie: `${SESSION_COOKIE_NAME}=revoked_cookie_value`,
      },
    }),
    {
      deps: {
        rateLimiter: limiter,
        getAdminStatus: () => SERVICE_ACCOUNT_STATUS,
        verifySessionCookie: async () => ({
          ok: false,
          code: 'SESSION_REVOKED',
          message: 'Authentication session has been revoked.',
        }),
      },
    }
  );
  assert.equal(revokedCookieRes.ok, false);
  if (!revokedCookieRes.ok) {
    assert.equal(revokedCookieRes.status, 401);
    assert.equal(revokedCookieRes.code, 'SESSION_REVOKED');
  }

  // Optional role/permission hook rejects student for teacher-only action
  const roleDeniedRes = await authenticateRequest(
    new NextRequest('https://studio.oriv.app/api/classroom', {
      method: 'POST',
      headers: {
        host: 'studio.oriv.app',
        origin: 'https://studio.oriv.app',
        authorization: 'Bearer student.jwt.token',
      },
    }),
    {
      requireCsrf: true,
      requiredRoles: ['teacher', 'admin'],
      deps: {
        rateLimiter: limiter,
        getAdminStatus: () => SERVICE_ACCOUNT_STATUS,
        verifyIdToken: async () => ({
          ok: true,
          decoded: makeDecodedToken({ uid: 'student_uid_9' }),
          revocationChecked: true,
        }),
        resolveAccountRole: async () => 'student',
      },
    }
  );
  assert.equal(roleDeniedRes.ok, false);
  if (!roleDeniedRes.ok) {
    assert.equal(roleDeniedRes.status, 403);
    assert.equal(roleDeniedRes.code, 'INSUFFICIENT_ROLE');
  }
});

test('Session Lifecycle [Test Double]: POST creates 5-day HttpOnly Secure cookie, GET verifies session, DELETE revokes & clears', async () => {
  const firestoreDouble = new TransactionalFirestoreDouble();
  const limiter = new AuthRateLimiter({
    store: new FirestoreTokenBucketStore(firestoreDouble as unknown as Firestore),
  });
  const decoded = makeDecodedToken({ uid: 'uid_session_lifecycle' });

  let createdCookieForToken = '';
  let revokedUid = '';
  let sessionRevokedFlag = false;

  const mockAdminAuth = {
    createSessionCookie: async (idToken: string) => {
      createdCookieForToken = idToken;
      return 'minted_firebase_session_cookie_jwt';
    },
    revokeRefreshTokens: async (uid: string) => {
      revokedUid = uid;
      sessionRevokedFlag = true;
    },
  } as unknown as Auth;

  const handlers = createSessionRouteHandlers({
    isProduction: true,
    rateLimiter: limiter,
    getAdminStatus: () => SERVICE_ACCOUNT_STATUS,
    getAdminAuth: () => mockAdminAuth,
    verifyIdToken: async (token) =>
      token === 'fresh_client_id_token_123456'
        ? { ok: true, decoded, revocationChecked: true }
        : { ok: false, code: 'INVALID_TOKEN', message: 'Invalid Firebase ID token.' },
    guardDeps: {
      verifySessionCookie: async (cookie) => {
        if (sessionRevokedFlag) {
          return { ok: false, code: 'SESSION_REVOKED', message: 'Session has been revoked.' };
        }
        return cookie === 'minted_firebase_session_cookie_jwt'
          ? { ok: true, decoded, revocationChecked: true }
          : { ok: false, code: 'INVALID_TOKEN', message: 'Invalid session cookie.' };
      },
    },
  });

  // 1. POST /api/auth/session
  const postRes = await handlers.POST(
    new NextRequest('https://studio.oriv.app/api/auth/session', {
      method: 'POST',
      headers: {
        host: 'studio.oriv.app',
        origin: 'https://studio.oriv.app',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ idToken: 'fresh_client_id_token_123456' }),
    })
  );
  assert.equal(postRes.status, 200);
  assert.equal(createdCookieForToken, 'fresh_client_id_token_123456');
  const setCookie = postRes.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /^ori_v_session=minted_firebase_session_cookie_jwt;/);
  assert.match(setCookie, /Max-Age=432000/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=None/);
  assert.match(setCookie, /Partitioned/);
  assert.match(postRes.headers.get('cache-control') ?? '', /no-store/);

  const postJson = (await postRes.json()) as {
    authenticated: boolean;
    uid: string;
    session: { mode: string; revocationSupported: boolean };
  };
  assert.equal(postJson.authenticated, true);
  assert.equal(postJson.uid, 'uid_session_lifecycle');
  assert.equal(postJson.session.mode, 'session-cookie');
  assert.equal(postJson.session.revocationSupported, true);

  // 2. GET /api/auth/session with cookie
  const getRes = await handlers.GET(
    new NextRequest('https://studio.oriv.app/api/auth/session', {
      method: 'GET',
      headers: {
        host: 'studio.oriv.app',
        cookie: `${SESSION_COOKIE_NAME}=minted_firebase_session_cookie_jwt`,
      },
    })
  );
  assert.equal(getRes.status, 200);
  const getJson = (await getRes.json()) as {
    authenticated: boolean;
    user: { uid: string };
    session: { authSource: string; revocationChecked: boolean };
  };
  assert.equal(getJson.authenticated, true);
  assert.equal(getJson.user.uid, 'uid_session_lifecycle');
  assert.equal(getJson.session.authSource, 'session-cookie');
  assert.equal(getJson.session.revocationChecked, true);

  // 3. DELETE /api/auth/session revokes refresh tokens & expires cookie
  const deleteRes = await handlers.DELETE(
    new NextRequest('https://studio.oriv.app/api/auth/session', {
      method: 'DELETE',
      headers: {
        host: 'studio.oriv.app',
        origin: 'https://studio.oriv.app',
        cookie: `${SESSION_COOKIE_NAME}=minted_firebase_session_cookie_jwt`,
      },
    })
  );
  assert.equal(deleteRes.status, 200);
  assert.equal(revokedUid, 'uid_session_lifecycle');
  const clearedCookie = deleteRes.headers.get('set-cookie') ?? '';
  assert.match(clearedCookie, /Max-Age=0/);
  assert.match(clearedCookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
  const delJson = (await deleteRes.json()) as { cleared: boolean; revoked: boolean };
  assert.equal(delJson.cleared, true);
  assert.equal(delJson.revoked, true);

  // 4. GET after revocation fails with 401 SESSION_REVOKED
  const postRevokeGet = await handlers.GET(
    new NextRequest('https://studio.oriv.app/api/auth/session', {
      method: 'GET',
      headers: {
        host: 'studio.oriv.app',
        cookie: `${SESSION_COOKIE_NAME}=minted_firebase_session_cookie_jwt`,
      },
    })
  );
  assert.equal(postRevokeGet.status, 401);
  const postRevokeJson = (await postRevokeGet.json()) as { code: string };
  assert.equal(postRevokeJson.code, 'SESSION_REVOKED');
});

test('Cookie Security Attributes [Real]: enforces Secure+SameSite=None in HTTPS/prod and SameSite=Lax on plain HTTP dev', () => {
  const prodCookie = buildSessionCookieHeader('tok', 3600, { isProduction: true, isHttps: false });
  assert.match(prodCookie, /HttpOnly/);
  assert.match(prodCookie, /Secure/);
  assert.match(prodCookie, /SameSite=None/);
  assert.match(prodCookie, /Partitioned/);

  const devHttpCookie = buildSessionCookieHeader('tok', 3600, { isProduction: false, isHttps: false });
  assert.match(devHttpCookie, /HttpOnly/);
  assert.match(devHttpCookie, /SameSite=Lax/);
  assert.doesNotMatch(devHttpCookie, /; Secure/);
});

test('CSRF Protection [Real]: rejects mismatched Origin even if X-Requested-With is forged', async () => {
  const spoofedReq = new NextRequest('https://studio.oriv.app/api/auth/session', {
    method: 'POST',
    headers: {
      host: 'studio.oriv.app',
      origin: 'https://attacker.example',
      'x-requested-with': 'ori-v-studio',
    },
    body: JSON.stringify({ idToken: 'token_1234567890' }),
  });

  assert.equal(isSameOriginMutation(spoofedReq), false);
  const postRes = await realSessionPost(spoofedReq);
  assert.equal(postRes.status, 403);

  const deleteCrossOriginReq = new NextRequest('https://studio.oriv.app/api/auth/session', {
    method: 'DELETE',
    headers: {
      host: 'studio.oriv.app',
      origin: 'https://attacker.example',
    },
  });
  const delRes = await realSessionDelete(deleteCrossOriginReq);
  assert.equal(delRes.status, 403);
});

test('Rate Limiter IP & UID Enforcement + Concurrency [Test Double]: atomic token bucket enforces limits, Retry-After, and hashed keys', async () => {
  const firestoreDouble = new TransactionalFirestoreDouble();
  let currentNow = 1_700_000_000_000;

  const limiter = new AuthRateLimiter({
    store: new FirestoreTokenBucketStore(firestoreDouble as unknown as Firestore),
    now: () => currentNow,
    config: {
      trustProxy: true,
      trustedProxyHops: 1,
      sessionIpMax: 5,
      sessionIpWindowMs: 60_000,
      sessionUidMax: 3,
      sessionUidWindowMs: 60_000,
    },
  });

  const decoded = makeDecodedToken({ uid: 'uid_rate_victim' });
  const handlers = createSessionRouteHandlers({
    rateLimiter: limiter,
    getAdminStatus: () => STARTER_TIER_STATUS,
    getAdminAuth: () => ({}) as unknown as Auth,
    verifyIdToken: async () => ({ ok: true, decoded, revocationChecked: false }),
  });

  // Burst 10 concurrent GETs from the same IP; IP capacity is 5, UID capacity is 3 -> exact 3 allowed, 7 rejected with 429
  const concurrentReqs = Array.from({ length: 10 }, () =>
    handlers.GET(
      new NextRequest('https://studio.oriv.app/api/auth/session', {
        method: 'GET',
        headers: {
          host: 'studio.oriv.app',
          authorization: 'Bearer valid_token_concurrent',
          'x-forwarded-for': '198.51.100.77',
        },
      })
    )
  );

  const concurrentResults = await Promise.all(concurrentReqs);
  const status200 = concurrentResults.filter((r) => r.status === 200);
  const status429 = concurrentResults.filter((r) => r.status === 429);

  assert.equal(status200.length, 3, 'Atomic transaction must admit exact UID bucket capacity (3)');
  assert.equal(status429.length, 7, 'Remaining concurrent burst must fail with HTTP 429');

  const sample429 = status429[0];
  assert.ok(Number(sample429.headers.get('retry-after')) >= 1);
  assert.equal(sample429.headers.get('x-ratelimit-remaining'), '0');
  assert.equal(sample429.headers.get('x-ratelimit-backend'), 'firestore-distributed');

  // Verify raw IP and UID are never stored in plaintext inside Firestore keys
  const storedDocKeys = Array.from(firestoreDouble.docs.keys());
  for (const docKey of storedDocKeys) {
    assert.equal(docKey.includes('198.51.100.77'), false, 'Raw IP must be SHA-256 hashed');
    assert.equal(docKey.includes('uid_rate_victim'), false, 'Raw UID must be SHA-256 hashed');
  }
  assert.ok(
    storedDocKeys.some((k) => k.includes(hashRateLimitKey('auth_session_ip', '198.51.100.77'))),
    'Expected hashed IP rate-limit bucket key'
  );

  // Advance time by full window and confirm token bucket refills cleanly
  currentNow += 60_001;
  const afterRefill = await handlers.GET(
    new NextRequest('https://studio.oriv.app/api/auth/session', {
      method: 'GET',
      headers: {
        host: 'studio.oriv.app',
        authorization: 'Bearer valid_token_concurrent',
        'x-forwarded-for': '198.51.100.77',
      },
    })
  );
  assert.equal(afterRefill.status, 200);
});

test('Trusted Proxy IP Resolution [Real]: prevents X-Forwarded-For spoofing across proxy boundaries', () => {
  const reqWithSpoofedHeader = new NextRequest('https://studio.oriv.app/api/auth/session', {
    headers: {
      'x-forwarded-for': '1.2.3.4, 203.0.113.9',
      'x-real-ip': '1.2.3.4',
    },
  });

  // Untrusted proxy mode ignores forwarding headers completely
  assert.equal(
    resolveClientIp(reqWithSpoofedHeader, { trustProxy: false }),
    'untrusted-proxy-unknown'
  );

  // 1 trusted reverse proxy hop extracts proxy-appended rightmost IP (203.0.113.9), ignoring spoofed prefix 1.2.3.4
  assert.equal(
    resolveClientIp(reqWithSpoofedHeader, { trustProxy: true, trustedProxyHops: 1 }),
    '203.0.113.9'
  );

  // IPv6-mapped IPv4 normalization
  const mappedReq = new NextRequest('https://studio.oriv.app/api/auth/session', {
    headers: {
      'x-forwarded-for': '::ffff:198.51.100.42',
    },
  });
  assert.equal(
    resolveClientIp(mappedReq, { trustProxy: true, trustedProxyHops: 1 }),
    '198.51.100.42'
  );
});

test('Service Failure & Missing Admin Persistence [Real + Test Double]: returns honest degraded/503 status without secret leakage', async () => {
  // Missing Admin DB with failClosed=false reports degraded unavailable backend (no fake distributed claim)
  const degradedLimiter = new AuthRateLimiter({
    store: null,
    getDb: () => null,
    config: { failClosed: false },
  });
  const degradedResult = await degradedLimiter.consumeIp(
    new NextRequest('http://localhost:3000/api/auth/session')
  );
  assert.equal(degradedResult.allowed, true);
  assert.equal(degradedResult.degraded, true);
  assert.equal(degradedResult.backendMode, 'unavailable');

  // Missing Admin DB with failClosed=true fails closed with 503
  const failClosedLimiter = new AuthRateLimiter({
    store: null,
    getDb: () => null,
    config: { failClosed: true },
  });
  const strictHandlers = createSessionRouteHandlers({
    rateLimiter: failClosedLimiter,
    getAdminStatus: () => STARTER_TIER_STATUS,
    getAdminAuth: () => ({}) as unknown as Auth,
  });
  const failClosedRes = await strictHandlers.GET(
    new NextRequest('https://studio.oriv.app/api/auth/session', {
      headers: { host: 'studio.oriv.app', authorization: 'Bearer some.jwt.token' },
    })
  );
  assert.equal(failClosedRes.status, 503);
  assert.equal(failClosedRes.headers.get('retry-after'), '60');

  // Firebase auth verification outage returns 503 AUTH_SERVICE_UNAVAILABLE without leaking internal details
  const outageHandlers = createSessionRouteHandlers({
    rateLimiter: degradedLimiter,
    getAdminStatus: () => SERVICE_ACCOUNT_STATUS,
    getAdminAuth: () => ({}) as unknown as Auth,
    verifyIdToken: async () => ({
      ok: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Authentication verification service is temporarily unavailable.',
    }),
  });
  const outageRes = await outageHandlers.POST(
    new NextRequest('https://studio.oriv.app/api/auth/session', {
      method: 'POST',
      headers: {
        host: 'studio.oriv.app',
        origin: 'https://studio.oriv.app',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ idToken: 'valid_looking_id_token_payload' }),
    })
  );
  assert.equal(outageRes.status, 503);
  const outageBody = (await outageRes.json()) as { code: string; error: string };
  assert.equal(outageBody.code, 'AUTH_SERVICE_UNAVAILABLE');
  assert.doesNotMatch(outageBody.error, /private_key|BEGIN PRIVATE KEY|stack/i);
});

test('Real Production Session Route & Credential Isolation [Real]: rejects missing/invalid credentials cleanly', async () => {
  const missingCredsRes = await realSessionGet(
    new NextRequest('http://localhost:3000/api/auth/session', {
      headers: { host: 'localhost:3000' },
    })
  );
  assert.equal(missingCredsRes.status, 401);
  assert.match(missingCredsRes.headers.get('cache-control') ?? '', /no-store/);

  const invalidPostRes = await realSessionPost(
    new NextRequest('http://localhost:3000/api/auth/session', {
      method: 'POST',
      headers: {
        host: 'localhost:3000',
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ idToken: 'bad.jwt.token' }),
    })
  );
  assert.equal(invalidPostRes.status, 401);

  // Client auth files must never import server auth guard or admin utilities
  const clientFiles = ['lib/firebase/auth.ts', 'services/auth.service.ts', 'stores/useAuthStore.ts'];
  for (const relPath of clientFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert.equal(content.includes('@/server/auth'), false, `${relPath} must not import server auth`);
    assert.equal(content.includes('@/lib/firebase/admin'), false, `${relPath} must not import admin SDK wrapper`);
  }
});
