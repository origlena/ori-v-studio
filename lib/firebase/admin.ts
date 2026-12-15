import { App, cert, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { Auth, DecodedIdToken, getAuth } from 'firebase-admin/auth';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { getFirebaseConfig } from './config';

export interface FirebaseAdminStatus {
  canVerifyIdTokens: boolean;
  hasServiceAccount: boolean;
  projectId: string | null;
  databaseId: string | null;
  storageBucket?: string | null;
}

let cachedAdminApp: App | null = null;

function readAdminEnv() {
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID?.trim() ?? '';
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL?.trim() ?? '';
  const privateKeyRaw = process.env.FIREBASE_ADMIN_PRIVATE_KEY?.trim() ?? '';
  const privateKey = privateKeyRaw ? privateKeyRaw.replace(/\\n/g, '\n') : '';
  const publicConfig = getFirebaseConfig();

  const resolvedProjectId = projectId || publicConfig.projectId || '';
  const resolvedBucket =
    process.env.FIREBASE_ADMIN_STORAGE_BUCKET?.trim() ||
    publicConfig.storageBucket ||
    '';
  const hasServiceAccount = Boolean(projectId && clientEmail && privateKey);

  return {
    projectId: resolvedProjectId,
    clientEmail,
    privateKey,
    hasServiceAccount,
    databaseId: publicConfig.firestoreDatabaseId ?? null,
    storageBucket: resolvedBucket || null,
  };
}

export function getFirebaseAdminStatus(): FirebaseAdminStatus {
  const env = readAdminEnv();
  return {
    canVerifyIdTokens: Boolean(env.projectId),
    hasServiceAccount: env.hasServiceAccount,
    projectId: env.projectId || null,
    databaseId: env.databaseId,
    storageBucket: env.storageBucket,
  };
}

export interface FirebaseAdminReadinessReport {
  productionReady: boolean;
  canVerifyIdTokens: boolean;
  hasServiceAccount: boolean;
  projectId: string | null;
  expectedPublicProjectId: string | null;
  databaseId: string | null;
  storageBucket: string | null;
  privateKeyFormatValid: boolean;
  clientEmailFormatValid: boolean;
  issues: string[];
  warnings: string[];
}

/**
 * Server-only, non-secret configuration readiness validator for Firebase Admin SDK.
 * Never returns or logs raw private keys or credentials.
 */
export function validateFirebaseAdminReadiness(
  env: NodeJS.ProcessEnv = process.env
): FirebaseAdminReadinessReport {
  if (typeof window !== 'undefined') {
    throw new Error('Firebase Admin readiness validation must never run in browser code.');
  }

  const publicConfig = getFirebaseConfig();
  const adminProjectId = env.FIREBASE_ADMIN_PROJECT_ID?.trim() ?? '';
  const clientEmail = env.FIREBASE_ADMIN_CLIENT_EMAIL?.trim() ?? '';
  const privateKeyRaw = env.FIREBASE_ADMIN_PRIVATE_KEY?.trim() ?? '';
  const normalizedKey = privateKeyRaw ? privateKeyRaw.replace(/\\n/g, '\n') : '';
  const resolvedProjectId = adminProjectId || publicConfig.projectId || null;
  const databaseId =
    env.NEXT_PUBLIC_FIREBASE_FIRESTORE_DATABASE_ID?.trim() ||
    publicConfig.firestoreDatabaseId ||
    null;
  const storageBucket =
    env.FIREBASE_ADMIN_STORAGE_BUCKET?.trim() ||
    publicConfig.storageBucket ||
    null;

  const issues: string[] = [];
  const warnings: string[] = [];

  if (!adminProjectId) {
    issues.push('FIREBASE_ADMIN_PROJECT_ID is missing.');
  }
  if (!clientEmail) {
    issues.push('FIREBASE_ADMIN_CLIENT_EMAIL is missing.');
  }
  if (!privateKeyRaw) {
    issues.push('FIREBASE_ADMIN_PRIVATE_KEY is missing.');
  }

  const clientEmailFormatValid = Boolean(
    clientEmail &&
      /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(clientEmail)
  );
  if (clientEmail && !clientEmailFormatValid) {
    issues.push('FIREBASE_ADMIN_CLIENT_EMAIL is not a valid email address.');
  } else if (clientEmail && !clientEmail.endsWith('.gserviceaccount.com')) {
    warnings.push(
      'FIREBASE_ADMIN_CLIENT_EMAIL does not end with .gserviceaccount.com; verify IAM service account identity.'
    );
  }

  const privateKeyFormatValid = Boolean(
    normalizedKey &&
      normalizedKey.includes('-----BEGIN PRIVATE KEY-----') &&
      normalizedKey.includes('-----END PRIVATE KEY-----') &&
      !normalizedKey.includes('\\n')
  );
  if (privateKeyRaw && !privateKeyFormatValid) {
    issues.push(
      'FIREBASE_ADMIN_PRIVATE_KEY is malformed (must be a PEM PRIVATE KEY with properly escaped \\n newlines).'
    );
  }

  if (
    adminProjectId &&
    publicConfig.projectId &&
    adminProjectId !== publicConfig.projectId
  ) {
    issues.push(
      `FIREBASE_ADMIN_PROJECT_ID (${adminProjectId}) does not match configured public Firebase project (${publicConfig.projectId}).`
    );
  }

  if (!databaseId) {
    warnings.push(
      'Named Firestore database ID is not configured; Admin SDK will fall back to (default).'
    );
  }

  if (!storageBucket) {
    issues.push(
      'FIREBASE_ADMIN_STORAGE_BUCKET (or public storageBucket) is missing; VFS Storage operations will fail closed.'
    );
  }

  const hasServiceAccount = Boolean(
    adminProjectId && clientEmailFormatValid && privateKeyFormatValid
  );

  return {
    productionReady: hasServiceAccount && issues.length === 0,
    canVerifyIdTokens: Boolean(resolvedProjectId),
    hasServiceAccount,
    projectId: resolvedProjectId,
    expectedPublicProjectId: publicConfig.projectId || null,
    databaseId,
    storageBucket,
    privateKeyFormatValid,
    clientEmailFormatValid,
    issues,
    warnings,
  };
}

export function getFirebaseAdminApp(): App | null {
  if (typeof window !== 'undefined') {
    throw new Error('Firebase Admin SDK must never be imported or executed in client code.');
  }

  const env = readAdminEnv();
  if (!env.projectId) {
    return null;
  }

  if (cachedAdminApp) {
    return cachedAdminApp;
  }

  if (getApps().length > 0) {
    cachedAdminApp = getApp();
    return cachedAdminApp;
  }

  if (env.hasServiceAccount) {
    cachedAdminApp = initializeApp({
      credential: cert({
        projectId: env.projectId,
        clientEmail: env.clientEmail,
        privateKey: env.privateKey,
      }),
      projectId: env.projectId,
      ...(env.storageBucket ? { storageBucket: env.storageBucket } : {}),
    });
  } else {
    // Project-ID-only initialization allows verifyIdToken() with zero IAM requirements
    cachedAdminApp = initializeApp({
      projectId: env.projectId,
      ...(env.storageBucket ? { storageBucket: env.storageBucket } : {}),
    });
  }

  return cachedAdminApp;
}

export function getFirebaseAdminAuth(): Auth | null {
  const app = getFirebaseAdminApp();
  if (!app) return null;
  return getAuth(app);
}

export function getFirebaseAdminDb(): Firestore | null {
  const status = getFirebaseAdminStatus();
  if (!status.hasServiceAccount) {
    return null;
  }
  const app = getFirebaseAdminApp();
  if (!app) return null;
  return status.databaseId ? getFirestore(app, status.databaseId) : getFirestore(app);
}

export type FirebaseAdminBucket = ReturnType<ReturnType<typeof getStorage>['bucket']>;

export function getFirebaseAdminStorage(): FirebaseAdminBucket | null {
  const status = getFirebaseAdminStatus();
  if (!status.hasServiceAccount || !status.storageBucket) {
    return null;
  }
  const app = getFirebaseAdminApp();
  if (!app) return null;
  return getStorage(app).bucket(status.storageBucket);
}

export type TokenVerificationErrorCode =
  | 'MISSING_TOKEN'
  | 'INVALID_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'SESSION_REVOKED'
  | 'SERVICE_UNAVAILABLE';

export type TokenVerificationResult =
  | {
      ok: true;
      decoded: DecodedIdToken;
      revocationChecked: boolean;
    }
  | {
      ok: false;
      code: TokenVerificationErrorCode;
      message: string;
    };

export function classifyFirebaseAuthError(
  err: unknown,
  tokenKind: 'id-token' | 'session-cookie'
): { code: Exclude<TokenVerificationErrorCode, 'MISSING_TOKEN'>; message: string } {
  const firebaseCode =
    typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const rawMessage = err instanceof Error ? err.message.toLowerCase() : '';

  if (
    firebaseCode === 'auth/id-token-expired' ||
    firebaseCode === 'auth/session-cookie-expired' ||
    rawMessage.includes('expired')
  ) {
    return {
      code: 'TOKEN_EXPIRED',
      message:
        tokenKind === 'session-cookie'
          ? 'Session cookie has expired. Re-authenticate to continue.'
          : 'Firebase ID token has expired. Refresh your token and retry.',
    };
  }

  if (
    firebaseCode === 'auth/id-token-revoked' ||
    firebaseCode === 'auth/session-cookie-revoked' ||
    firebaseCode === 'auth/user-disabled' ||
    rawMessage.includes('revoked') ||
    rawMessage.includes('user-disabled')
  ) {
    return {
      code: 'SESSION_REVOKED',
      message: 'Authentication session has been revoked or user account is disabled.',
    };
  }

  if (
    firebaseCode === 'auth/internal-error' ||
    firebaseCode === 'app/network-error' ||
    firebaseCode === 'app/invalid-credential' ||
    rawMessage.includes('network') ||
    rawMessage.includes('econnrefused') ||
    rawMessage.includes('etimedout') ||
    rawMessage.includes('enotfound') ||
    rawMessage.includes('fetch failed') ||
    rawMessage.includes('unavailable')
  ) {
    return {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Authentication verification service is temporarily unavailable.',
    };
  }

  return {
    code: 'INVALID_TOKEN',
    message:
      tokenKind === 'session-cookie'
        ? 'Invalid session cookie.'
        : 'Invalid Firebase ID token.',
  };
}

export async function verifyIdTokenDetailed(
  token: string,
  options?: { checkRevoked?: boolean }
): Promise<TokenVerificationResult> {
  const trimmed = token?.trim() ?? '';
  if (!trimmed) {
    return {
      ok: false,
      code: 'MISSING_TOKEN',
      message: 'Missing Firebase ID token.',
    };
  }

  const auth = getFirebaseAdminAuth();
  if (!auth) {
    return {
      ok: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Firebase Admin authentication is not configured on this server.',
    };
  }

  const status = getFirebaseAdminStatus();
  // Calling verifyIdToken(..., true) requires Admin IAM permissions (service account).
  // Without a service account (Starter Tier), verifyIdToken(token, false) performs public JWKS signature verification.
  const canCheckRevoked = Boolean(options?.checkRevoked && status.hasServiceAccount);

  try {
    const decoded = canCheckRevoked
      ? await auth.verifyIdToken(trimmed, true)
      : await auth.verifyIdToken(trimmed);
    return { ok: true, decoded, revocationChecked: canCheckRevoked };
  } catch (err) {
    const classified = classifyFirebaseAuthError(err, 'id-token');
    return { ok: false, ...classified };
  }
}

export async function verifySessionCookieDetailed(
  cookieValue: string,
  options?: { checkRevoked?: boolean }
): Promise<TokenVerificationResult> {
  const trimmed = cookieValue?.trim() ?? '';
  if (!trimmed) {
    return {
      ok: false,
      code: 'MISSING_TOKEN',
      message: 'Missing session cookie.',
    };
  }

  const auth = getFirebaseAdminAuth();
  if (!auth) {
    return {
      ok: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Firebase Admin authentication is not configured on this server.',
    };
  }

  const status = getFirebaseAdminStatus();
  if (!status.hasServiceAccount) {
    return {
      ok: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Firebase Admin service account credentials are required to verify session cookies.',
    };
  }

  const checkRevoked = options?.checkRevoked !== false;
  try {
    const decoded = await auth.verifySessionCookie(trimmed, checkRevoked);
    return { ok: true, decoded, revocationChecked: checkRevoked };
  } catch (err) {
    const classified = classifyFirebaseAuthError(err, 'session-cookie');
    return { ok: false, ...classified };
  }
}

export async function verifyFirebaseRequestToken(
  token: string
): Promise<DecodedIdToken | null> {
  const result = await verifyIdTokenDetailed(token);
  return result.ok ? result.decoded : null;
}

export const SESSION_COOKIE_NAME = 'ori_v_session';

export function extractBearerTokenFromRequest(request: Request): string | null {
  const authHeader = request.headers.get('authorization');
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1]?.trim();
  return token || null;
}

export function extractSessionCookieFromRequest(request: Request): string | null {
  const cookieHeader = request.headers.get('cookie') ?? '';
  if (!cookieHeader) return null;

  const match = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE_NAME}=`));

  if (!match) return null;
  const raw = match.slice(SESSION_COOKIE_NAME.length + 1);
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function verifySessionFromRequest(
  request: Request
): Promise<DecodedIdToken | null> {
  const bearerToken = extractBearerTokenFromRequest(request);
  if (bearerToken) {
    const decoded = await verifyFirebaseRequestToken(bearerToken);
    if (decoded) return decoded;
  }

  const cookieValue = extractSessionCookieFromRequest(request);
  if (!cookieValue) return null;

  const status = getFirebaseAdminStatus();
  if (status.hasServiceAccount) {
    const sessionResult = await verifySessionCookieDetailed(cookieValue, { checkRevoked: true });
    if (sessionResult.ok) return sessionResult.decoded;
  }
  return verifyFirebaseRequestToken(cookieValue);
}

export function isSameOriginMutation(request: Request): boolean {
  const rawHost = request.headers.get('x-forwarded-host') || request.headers.get('host');
  const host = rawHost?.split(',')[0]?.trim().toLowerCase() ?? '';
  const origin = request.headers.get('origin');

  if (origin) {
    if (!host) return false;
    try {
      const parsedOrigin = new URL(origin);
      return parsedOrigin.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  const requestedWith = request.headers.get('x-requested-with');
  if (requestedWith === 'XMLHttpRequest' || requestedWith === 'ori-v-studio') {
    return true;
  }

  const referer = request.headers.get('referer');
  if (referer && host) {
    try {
      return new URL(referer).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  return false;
}
