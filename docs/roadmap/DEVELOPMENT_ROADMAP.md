# ORI V STUDIO — Official Development Roadmap

**Document Version:** 1.0.0  
**Audit Date:** December 14, 2026  
**Strategy:** ONE PHASE = ONE COMPLETE MODULE  
**Author:** Senior Software Architect & Backend Engineering Lead

---

## 1. Development Philosophy & Execution Principles

ORI V STUDIO follows a strict modular execution philosophy:

> **ONE PHASE = ONE COMPLETE MODULE.**  
> We complete one module entirely before beginning another. No parallel feature development, no incomplete implementations, no placeholder stubs, and no unnecessary UI rewrites.

### Core Principles
1. **Zero Mock Policy:** Features must integrate with real production backends, real toolchains, and real database entities. Simulated success or fake statuses are unacceptable.
2. **Deterministic Verification:** Every module must pass comprehensive unit tests, integration tests, regression tests, and ESLint before the phase is certified complete.
3. **Sequential Dependency Progression:** Upstream infrastructure must be rock-solid before downstream engines are constructed upon it.

```
┌────────────────────────────────────────────────────────────────────────┐
│                        SEQUENTIAL STAGE ROADMAP                        │
├────────────────────────────────────────────────────────────────────────┤
│ STAGE 1: CORE INFRASTRUCTURE                                           │
│ Phase 01: Authentication ➔ Phase 02: User Mgmt ➔ Phase 03: Workspace   │
├────────────────────────────────────────────────────────────────────────┤
│ STAGE 2: PROJECT INFRASTRUCTURE                                        │
│ Phase 04: Project Mgmt ➔ Phase 05: File System ➔ Phase 06: Persistence │
├────────────────────────────────────────────────────────────────────────┤
│ STAGE 3: DEVELOPMENT ENGINE                                            │
│ Phase 07: Code Editor ➔ Phase 08: Terminal/Sim ➔ Phase 09: Compilation│
├────────────────────────────────────────────────────────────────────────┤
│ STAGE 4: AI & HARDWARE                                                 │
│ Phase 10: AI Engine ➔ Phase 11: Hardware Mgmt ➔ Phase 12: Device Comms │
├────────────────────────────────────────────────────────────────────────┤
│ STAGE 5: PLATFORM SERVICES                                             │
│ Phase 13: Library Mgmt ➔ Phase 14: Storage ➔ Phase 15: Activity/Logs   │
│ ➔ Phase 16: Security Engine                                            │
├────────────────────────────────────────────────────────────────────────┤
│ STAGE 6: INTEGRATION & PRODUCTION VERIFICATION                         │
│ Phase 17: Backend Integration ➔ Phase 18: Studio UI Polish             │
│ ➔ Phase 19: Production Certification                                  │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Recommended Implementation Order

### Stage 1: Core Infrastructure
1. **Phase 01: Authentication System (IMMEDIATE NEXT PHASE)**
   - Hardens email/password and Google OAuth authentication.
   - Enforces secure session cookie verification, rate limiting, and password reset tokens.
   - Adds comprehensive unit and integration test coverage for all auth flows.
2. **Phase 02: User Management**
   - User profile endpoints, role verification (`student`, `educator`, `engineer`, `admin`), preference management.
   - Account deletion cascade and data retention controls.
3. **Phase 03: Workspace Management**
   - User workspace session persistence, dock layout state, and multi-tab state persistence.

### Stage 2: Project Infrastructure
4. **Phase 04: Project Management**
   - Complete project CRUD, fork/duplicate endpoints, visibility control (`public`, `unlisted`, `private`).
5. **Phase 05: File System Engine**
   - Multi-file virtual hierarchy, virtual file system CRUD API, file diffing, and path confinement.
6. **Phase 06: Project Persistence Engine**
   - Firestore cloud sync, portable JSON archive export/import validation, offline reconciliation.

### Stage 3: Development Engine
7. **Phase 07: Code Editor Backend**
   - Monaco Editor backend integration, formatting engine (`clang-format`), C++ syntax validation.
8. **Phase 08: Terminal & Execution Engine**
   - Interactive console logging, virtual AVR CPU runtime simulation (AVR8js).
9. **Phase 09: Firmware Compilation Engine (Finalization)**
   - Distributed queue persistence in Firestore, Docker worker deployment documentation for ESP32.

### Stage 4: AI & Hardware
10. **Phase 10: AI Intelligence Engine**
    - Server-side Gemini 2.5 Flash API routes for circuit troubleshooting, firmware advice, and code optimization.
11. **Phase 11: Hardware Management**
    - Custom user component definition schemas, external sensor breakout libraries.
12. **Phase 12: Device Communication Engine**
    - Web Serial API firmware flasher (`stk500` / `esptool.js`) and bidirectional browser serial monitor.

### Stage 5: Platform Services
13. **Phase 13: Library & Package Management**
    - Arduino library catalog search API, version resolution, and header dependency analyzer.
14. **Phase 14: Storage & Artifact Management**
    - Ephemeral artifact pruning, long-term Cloud Storage archiving, and signed download URLs.
15. **Phase 15: Notification & Activity Engine**
    - Real-time audit log streaming to `/activity_logs`, security event alerting, and toast engine.
16. **Phase 16: Security & Audit Engine**
    - Automated security rule regression testing and penetration test hardening.

### Stage 6: Integration & UI
17. **Phase 17: Backend Integration**
    - Complete migration of all client mutations to server API routes; eliminate direct client Firestore writes.
18. **Phase 18: Studio UI**
    - Final UI polish, responsiveness tuning, and accessibility validation across desktop and mobile.
19. **Phase 19: Final Production Verification**
    - Production build optimization, automated browser smoke tests, and final production certification.

---

## 3. Phase 01 Detailed Execution Blueprint

When Phase 01 is authorized to begin, it will execute against this exact specification:

### Scope & Objectives
1. **Server-Side Session Hardening:**
   - Enhance `app/api/auth/session/route.ts` with strict Bearer token parsing and secure `__session` cookie handling.
   - Enforce server-side user status verification (active vs suspended).
2. **Rate Limiting & Abuse Prevention:**
   - Implement an in-memory token bucket rate limiter on `/api/auth/session` (max 5 failed login attempts per minute per IP).
3. **Authentication Middleware:**
   - Create unified server-side authentication helper `server/auth/auth-guard.ts` providing typed `requireAuthenticatedUser(req)` and `requireAdminUser(req)` utilities for all API routes.
4. **Email Verification & Password Reset Verification:**
   - Implement server verification for password reset tokens and email verification links.
5. **Comprehensive Test Suite:**
   - Create `features/auth/auth-system.test.ts` testing:
     - Valid session cookie creation.
     - Rejection of expired or malformed Firebase ID tokens.
     - Rate limit enforcement upon repeated invalid attempts.
     - Rejection of cross-origin session requests.
     - Demo Mode session boundary enforcement.
6. **Documentation:**
   - Author `docs/modules/PHASE_01_AUTHENTICATION.md` documenting auth architecture, cookie policies, error codes, and API contracts.

### Exit Criteria for Phase 01
- [ ] All auth API routes enforce input validation with Zod.
- [ ] Session cookies are `httpOnly`, `secure`, and `sameSite: 'lax'`.
- [ ] Brute-force rate limiting is verified by automated tests.
- [ ] All new tests pass cleanly alongside existing 43 tests.
- [ ] ESLint passes with 0 errors.
- [ ] Architectural documentation is complete.
