# ORI V STUDIO — Phase 01: Authentication System

**Module Status:** COMPLETE (Phase 01)  
**Primary Strategy:** `ONE PHASE = ONE COMPLETE MODULE`  
**Core Runtime:** Next.js 15 App Router + Firebase Authentication + Firebase Admin SDK

---

## 1. Architecture Overview

Phase 01 establishes a unified, server-authoritative authentication boundary across all protected API routes while preserving existing client-side Firebase Authentication flows (Email/Password, Google OAuth popup, password reset, email verification, and Demo Mode sandbox confinement).

### Key Files

| File | Responsibility |
| --- | --- |
| `lib/firebase/admin.ts` | Server-only Firebase Admin initialization (`cert` when service account exists, or `projectId`-only for zero-IAM JWKS ID token verification), detailed token/session classification (`verifyIdTokenDetailed`, `verifySessionCookieDetailed`), and Origin-first CSRF checks (`isSameOriginMutation`). |
| `server/auth/auth-guard.ts` | Unified server guard (`authenticateRequest`, `requireAuth`, `authErrorResponse`) handling CSRF validation, IP rate limiting, Bearer/Cookie credential verification, UID extraction, UID rate limiting, optional email verification, and optional read-only `accountRole` checks. |
| `server/auth/rate-limiter.ts` | Distributed Firestore transaction token-bucket rate limiter (`FirestoreTokenBucketStore`, `AuthRateLimiter`), SHA-256 bucket key hashing, `Retry-After` / `X-RateLimit-*` headers, and trusted proxy IP resolution (`resolveClientIp`). |
| `app/api/auth/session/route.ts` | Next.js App Router HTTP route entry (`GET`, `POST`, `DELETE`) delegating to `server/auth/session-handler.ts`. |
| `server/auth/session-handler.ts` | Hardened session handler factory supporting 5-day Firebase Session Cookies, 1-hour ID-token fallback cookies (Starter Tier), refresh metadata, logout cookie clearing, and `revokeRefreshTokens` session revocation. |
| `app/api/profile/route.ts` | Migrated to `requireAuth`. |
| `app/api/projects/route.ts` | Migrated to `requireAuth`. |
| `app/api/projects/[id]/route.ts` | Migrated to `requireAuth`. |
| `app/api/classroom/route.ts` | Migrated to `requireAuth` with `requiredRoles: ['teacher', 'admin']` on `POST`. |
| `server/compiler/build-auth.ts` | Delegates Firebase caller verification to `authenticateRequest` while preserving Demo Mode isolation (`demo-user` / `demo-*`). |

---

## 2. Authentication & Session Lifecycle

```text
Client (Firebase Auth SDK)
  ├─ Sign in / Sign up / Google OAuth popup ──► obtains Firebase ID Token
  ├─ POST /api/auth/session (CSRF + IP limit + UID limit)
  │    ├─ Verifies ID Token (checkRevoked when service account present)
  │    ├─ With Service Account: mints 5-day Firebase Session Cookie
  │    └─ Starter Tier (no Service Account): stores verified short-lived ID Token (<= 1h)
  │    └─ Sets HttpOnly cookie `ori_v_session`
  │
  ├─ API Requests (/api/projects, /api/profile, /api/classroom, /api/builds)
  │    └─ requireAuth(req)
  │         ├─ 1. Optional CSRF Origin check (on mutations)
  │         ├─ 2. IP Token Bucket check
  │         ├─ 3. Strict Bearer ID Token OR `ori_v_session` Cookie verification
  │         │     (invalid/expired Bearer does NOT silently fall back to cookie)
  │         ├─ 4. Verified UID extraction
  │         ├─ 5. UID Token Bucket check
  │         └─ 6. Optional read-only `accountRole` authorization hook
  │
  └─ DELETE /api/auth/session (CSRF + IP/UID limit)
       ├─ With Service Account & active credentials: calls adminAuth.revokeRefreshTokens(uid)
       └─ Clears `ori_v_session` cookie (Max-Age=0, Expires=Thu, 01 Jan 1970 00:00:00 GMT)
```

---

## 3. API Contract: `/api/auth/session`

All responses include `Cache-Control: no-store, no-cache, must-revalidate, private`, `Pragma: no-cache`, `X-Content-Type-Options: nosniff`, and `X-RateLimit-*` headers.

### `GET /api/auth/session`
Verifies active Bearer token or `ori_v_session` cookie (`checkRevoked: true` when service account is configured).
- **200 OK**:
  ```json
  {
    "authenticated": true,
    "user": { "uid": "...", "email": "...", "emailVerified": true, "name": "..." },
    "session": {
      "authSource": "session-cookie",
      "revocationChecked": true,
      "expiresAt": "2026-12-19T00:00:00.000Z",
      "remainingSeconds": 431990,
      "refreshRecommended": false
    },
    "adminStatus": { "canVerifyIdTokens": true, "hasServiceAccount": true, "projectId": "...", "databaseId": "..." }
  }
  ```
- **401 Unauthorized**: `MISSING_CREDENTIALS`, `INVALID_TOKEN`, `TOKEN_EXPIRED`, `SESSION_REVOKED`
- **429 Too Many Requests**: `RATE_LIMITED` + `Retry-After`
- **503 Service Unavailable**: `AUTH_SERVICE_UNAVAILABLE` or `AUTH_RATE_LIMITER_UNAVAILABLE`

### `POST /api/auth/session`
Requires same-origin CSRF validation (`Origin` match or custom `X-Requested-With: ori-v-studio` when `Origin` is omitted). Accepts Firebase ID token via `Authorization: Bearer <token>` or JSON body `{ "idToken": "<token>", "expiresInSeconds": 432000 }`.
- **200 OK**: Sets `Set-Cookie: ori_v_session=...` and returns `{ authenticated: true, uid, emailVerified, session: { mode, revocationSupported, expiresAt, maxAgeSeconds } }`.
- **400 Bad Request**: `INVALID_REQUEST` or `MISSING_CREDENTIALS`.
- **401 Unauthorized**: `INVALID_TOKEN`, `TOKEN_EXPIRED`, `SESSION_REVOKED`.
- **403 Forbidden**: `CSRF_FORBIDDEN`.
- **429 / 503**: Rate limit or Admin SDK unavailability.

### `DELETE /api/auth/session`
Requires same-origin CSRF validation. Accepts optional JSON `{ "revokeTokens": true }` (defaults to `true` unless `?revoke=false`).
- **200 OK**: Clears `ori_v_session` cookie (`Max-Age=0`) and returns `{ authenticated: false, cleared: true, revoked, revocationStatus }`.

---

## 4. Cookie Configuration

| Environment | Attributes | Rationale |
| --- | --- | --- |
| Production (`NODE_ENV=production`) or HTTPS (`https://` / `X-Forwarded-Proto: https`) | `Path=/; Max-Age=<sec>; HttpOnly; Secure; SameSite=None; Partitioned` | Required for HTTPS production deployments and embedded cross-site preview iframes (CHIPS). |
| Local plain HTTP development (`NODE_ENV !== production` and non-HTTPS) | `Path=/; Max-Age=<sec>; HttpOnly; SameSite=Lax` | Allows cookie round-tripping on `http://localhost:3000` without disabling `HttpOnly` or `SameSite` CSRF protection. |

---

## 5. Rate-Limiting Strategy & Trusted Proxy Handling

- **Algorithm:** Token bucket with continuous linear refill (`capacity / windowMs`) and automatic bucket TTL expiration (`max(windowMs * 2, 120000)` ms).
- **Distributed Store (`FirestoreTokenBucketStore`):** Uses `getFirebaseAdminDb().runTransaction(...)` against the server-only `authRateLimits` collection (client access is denied by the `firestore.rules` default catch-all rule).
- **Identifier Privacy:** Bucket document IDs are derived via SHA-256 (`scope:identifier`) so raw client IP addresses and UIDs are never stored in plaintext document IDs.
- **Trusted Proxy Boundary (`resolveClientIp`):**
  - When `AUTH_TRUST_PROXY=false` (default), `X-Forwarded-For`, `X-Real-IP`, and `CF-Connecting-IP` are **ignored** to prevent IP spoofing.
  - When `AUTH_TRUST_PROXY=true`, `X-Forwarded-For` is parsed **right-to-left** skipping `AUTH_TRUSTED_PROXY_HOPS` trusted proxy hops, and IPv6-mapped IPv4 addresses (`::ffff:...`) are normalized.

---

## 6. Environment Variables

All Phase 01 authentication variables are strictly server-only (never `NEXT_PUBLIC_`):

- `FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, `FIREBASE_ADMIN_PRIVATE_KEY`
- `AUTH_SESSION_MAX_AGE_SEC` (default `432000` — 5 days)
- `AUTH_RATE_LIMIT_IP_MAX` / `AUTH_RATE_LIMIT_IP_WINDOW_MS` (default `20` / `60000`)
- `AUTH_RATE_LIMIT_UID_MAX` / `AUTH_RATE_LIMIT_UID_WINDOW_MS` (default `40` / `60000`)
- `AUTH_RATE_LIMIT_SESSION_IP_MAX` / `AUTH_RATE_LIMIT_SESSION_IP_WINDOW_MS` (default `15` / `60000`)
- `AUTH_RATE_LIMIT_SESSION_UID_MAX` / `AUTH_RATE_LIMIT_SESSION_UID_WINDOW_MS` (default `30` / `60000`)
- `AUTH_RATE_LIMIT_FAIL_CLOSED` (`true` to return HTTP `503` when Admin Firestore is unconfigured; default `false`)
- `AUTH_TRUST_PROXY` (`true` only behind a trusted reverse proxy; default `false`)
- `AUTH_TRUSTED_PROXY_HOPS` (default `1`)

---

## 7. Security Decisions & Known Limitations

### Security Decisions
1. **No In-Memory `Map` Production Limiter:** An in-memory `Map` does not synchronize across serverless or multi-instance Next.js deployments. Only atomic Firestore transactions (or injected external stores) act as a distributed limiter.
2. **Bearer Precedence Isolation:** When an explicit `Authorization: Bearer` header fails verification, the auth guard fails with `401` immediately rather than falling back to a cookie.
3. **Origin-First CSRF Protection:** Explicit mismatched `Origin` headers are rejected even if custom `X-Requested-With` headers are attached.
4. **Zero Secret Leakage:** Stack traces, raw tokens, and Admin service account keys never appear in API error bodies, response headers, or client bundles.

### Known Limitations (Explicitly Documented)
- **Starter Tier / Missing `FIREBASE_ADMIN_*` Service Account:**
  - When `FIREBASE_ADMIN_CLIENT_EMAIL` and `FIREBASE_ADMIN_PRIVATE_KEY` are not configured on the server, Firebase Admin initializes with `projectId` only:
    1. **Distributed Rate Limiter Unavailable:** `getFirebaseAdminDb()` returns `null`. The rate limiter does **not** fake distributed protection via an in-memory `Map`; instead it marks responses `X-RateLimit-Backend: unavailable` + `X-RateLimit-Degraded: true` when `AUTH_RATE_LIMIT_FAIL_CLOSED=false`, or rejects requests with HTTP `503` when `AUTH_RATE_LIMIT_FAIL_CLOSED=true`.
    2. **Session Cookies & Revocation Limited:** Long-lived 5-day session cookies (`createSessionCookie`), server-side revocation checks (`checkRevoked: true`), and `revokeRefreshTokens(uid)` on logout require Admin IAM credentials. Without them, `POST /api/auth/session` falls back to short-lived verified ID-token cookies (<= 1 hour), and `DELETE /api/auth/session` returns `revocationStatus: "service-account-required"` while still expiring the browser cookie.
    3. **Role Lookup (`requiredRoles`):** Reading `users/{uid}.accountRole` requires Admin Firestore (or an ID token custom claim). When absent, role-gated routes return `503 AUTH_SERVICE_UNAVAILABLE`.

---

## 8. Verification Instructions

```bash
# Run dedicated Phase 01 authentication suite
npx --yes tsx --test server/auth/auth-system.test.ts

# Run full core regression & TypeScript + ESLint checks
npx --yes tsx --test \
  server/auth/auth-system.test.ts \
  lib/stability-audit.test.ts \
  lib/firebase/firebase-architecture.test.ts \
  lib/validation.test.ts \
  lib/workspace-logic.test.ts \
  features/hardware/hardware-engine.test.ts

npx tsc --noEmit
npm run lint
```
