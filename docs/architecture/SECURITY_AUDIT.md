# ORI V STUDIO — Security Architecture & Vulnerability Audit

**Document Version:** 1.0.0  
**Audit Date:** December 14, 2026  
**Status:** Complete Security & Hardening Review  
**Author:** Senior Software Architect & Backend Engineering Lead

---

## 1. Security Architecture Overview & Baseline Compliance

ORI V STUDIO handles user accounts, source code files, binary compilation, file attachments, and cloud database records. The application enforces a **defense-in-depth security model** evaluated against the four baseline rules of modern secure coding:

```
┌────────────────────────────────────────────────────────────────────────┐
│                        DEFENSE-IN-DEPTH TIERS                          │
├────────────────────────────────────────────────────────────────────────┤
│ 1. Network & Origin    │ Same-Origin CSRF Guard (isSameOriginMutation) │
├────────────────────────┼───────────────────────────────────────────────┤
│ 2. Authentication      │ Firebase ID Token / Session Cookie / Demo Lock│
├────────────────────────┼───────────────────────────────────────────────┤
│ 3. Authorization (RBAC)│ Firestore Admin Ownership + Firestore Rules  │
├────────────────────────┼───────────────────────────────────────────────┤
│ 4. Input Validation    │ Strict Zod Schemas + Regex Path Confinement   │
├────────────────────────┼───────────────────────────────────────────────┤
│ 5. Worker Isolation    │ Scrubbed Environment + Shell-Free Subprocess  │
├────────────────────────┼───────────────────────────────────────────────┤
│ 6. Storage Security    │ Binary Signature Validation + Path Confinement│
└────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Audit Against Baseline Security Rules

### Rule 1: Secret Protection & Environment Isolation
- **Client Bundle Scrubbing:**
  - `lib/firebase/config.ts` exposes only public identifiers (`NEXT_PUBLIC_FIREBASE_*`).
  - `lib/firebase/admin.ts` strictly references server-only secrets (`FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, `FIREBASE_ADMIN_PRIVATE_KEY`).
  - Automated test in `lib/firebase/firebase-architecture.test.ts` scans all client directories (`app/`, `components/`, `features/`, `hooks/`, `stores/`) to guarantee `firebase-admin` is never imported in client code.
  - `.env.example` documents all variables without storing any default secrets.
- **Worker Environment Isolation:**
  - `workers/compile-worker/launcher.ts` spawns `worker.mjs` with an explicitly scrubbed `env` object containing only `PATH`, `TMPDIR`, `HOME`, `NODE_ENV`, and `ARDUINO_CLI_*`.
  - Zero database secrets, session cookies, or API keys are passed to the child process.
- **Status:** **PASS**

### Rule 2: Input Validation & Parameterization
- **Strict Zod Schemas:**
  - `createBuildRequestSchema` (`features/compiler/types/compiler.types.ts`):
    - Validates source paths against `SAFE_SOURCE_PATH_REGEX`.
    - Enforces 100 KB max single file size and 512 KB total project source limit.
    - Limits project files to 25 and library dependencies to 20.
    - Blocks unknown or unverified library names (`ALLOWED_LIBRARY_NAMES`).
  - `createProjectSchema` and `updateProjectSchema` (`lib/validation.ts`):
    - Limits project name length (2–80 characters).
    - Rejects owner spoofing (`ownerId` cannot be mutated via update schema).
  - `profileSettingsSchema` (`lib/validation.ts`):
    - Explicitly strips `accountRole` and `subscriptionPlan` from updates.
- **Binary Signature Validation:**
  - `server/compiler/artifact-manager.ts` validates binary payloads before saving:
    - Intel HEX: Verifies byte counts, checksums, and standard `:00000001FF` EOF.
    - ELF: Verifies `0x7F 0x45 0x4C 0x46` magic header.
    - ESP32 BIN: Verifies `0xE9` application image magic byte.
- **Status:** **PASS**

### Rule 3: Safe Framework Bindings & Anti-XSS
- **Monaco Code Editor:**
  - Code is rendered within Monaco's virtualized canvas/DOM model, preventing raw HTML injection.
  - Jump-to-line requests (`requestEditorJump`) use numeric line/column coordinates rather than raw strings.
- **SVG Hardware Canvas:**
  - Hardware components render pure SVG shapes (`<rect>`, `<path>`, `<circle>`) generated from deterministic numeric calculations.
  - Zero `dangerouslySetInnerHTML` is used in user-generated text contexts.
- **Content-Disposition Headers:**
  - Artifact download routes (`app/api/builds/[id]/artifacts/route.ts`) set:
    - `Content-Type: application/octet-stream` (or `application/x-elf`)
    - `Content-Disposition: attachment; filename="..."`
    - `X-Content-Type-Options: nosniff`
  - This prevents uploaded or generated files from executing in the browser context.
- **Status:** **PASS**

### Rule 4: Server-Side Authorization & Access Control
- **CSRF Protection:**
  - `isSameOriginMutation` (`lib/firebase/admin.ts`) enforces matching `Origin` or `Host` headers on all mutating routes (`POST`, `PATCH`, `DELETE`, `PUT`).
- **Caller Identity Resolution:**
  - `resolveBuildCaller` (`server/compiler/build-auth.ts`) supports:
    1. Firebase ID Token via `Authorization: Bearer <token>`
    2. Session Cookie via `__session`
    3. Demo Mode Header via `x-ori-demo-session: 1`
- **Demo Mode Project Confinement:**
  - When a caller authenticates via Demo Mode (`userId: "demo-user"`), `verifyProjectOwnershipForBuild` strictly confines operations to project IDs matching `^demo-[a-zA-Z0-9_-]+$`.
  - Any attempt by a Demo Mode session to access, compile, or overwrite real Firestore project IDs is rejected with HTTP `403 Forbidden`.
- **Status:** **PASS**

---

## 3. Database & Storage Security Rules Audit

### Firestore Security Rules (`firestore.rules`)
```javascript
// Verification Highlights from firestore.rules
match /users/{userId} {
  allow read: if isAuth();
  allow create: if isAuth() && request.auth.uid == userId;
  allow update: if isAuth() && request.auth.uid == userId
                && (!request.resource.data.diff(resource.data).affectedKeys().hasAny(['accountRole', 'subscriptionPlan']));
  allow delete: if isAdmin();
}

match /projects/{projectId} {
  allow read: if isOwner(resource.data.ownerId)
              || resource.data.visibility in ['public', 'unlisted']
              || isAdmin();
  allow create: if isAuth() && request.resource.data.ownerId == request.auth.uid;
  allow update: if isOwner(resource.data.ownerId);
  allow delete: if isOwner(resource.data.ownerId) || isAdmin();
}

match /builds/{buildId} {
  allow read: if isAuth() && (resource.data.userId == request.auth.uid || isAdmin());
  allow create: if isAuth() && request.resource.data.userId == request.auth.uid;
  allow update, delete: if isAdmin(); // Builds are immutable once written by server
}
```
- **Audit Result:** **SECURE**. Role escalation is impossible from the client SDK. Private projects cannot be discovered by unauthorized users. Build records are immutable.

### Storage Security Rules (`storage.rules`)
- **Project Files:** `/projects/{projectId}/{fileName}` restricted to authenticated project owners; 10 MB maximum.
- **Firmware Binaries:** `/projects/{projectId}/firmware/{buildId}/{fileName}` restricted to owners; 8 MB maximum.
- **Public Assets:** `/public/{fileName}` permits open read access, upload restricted to authenticated users; 5 MB maximum.
- **Audit Result:** **SECURE with 1 Warning**. ESLint reports open read on `/public/**`. This is intentional for public component sprites, but should be documented.

---

## 4. Compiler Subprocess Threat Model & Isolation

| Threat Vector | Potential Impact | Mitigation Implemented | Verification Status |
|---------------|------------------|------------------------|---------------------|
| **Command Injection** | Arbitrary code execution via malicious project name or FQBN | Process spawned using argument array `spawn(bin, args)` with `shell: false`. FQBN validated against `ALLOWED_FQBN_RE`. | **VERIFIED** |
| **Path Traversal in Source Files** | Overwriting system files or reading server configuration | Filenames validated against `SAFE_SOURCE_PATH_REGEX`. Resolved via `resolveConfined` using `path.resolve` and `path.sep` prefix checks. | **VERIFIED** |
| **Include File Exfiltration** | Reading `/etc/passwd` or `.env` via `#include "/etc/passwd"` | Worker scans source files with `FORBIDDEN_INCLUDE_RE` and aborts compilation with `FORBIDDEN_INCLUDE` error code before invoking toolchain. | **VERIFIED** |
| **Compiler Denial of Service (ReDoS / Fork Bomb)** | Sandbox freeze via infinite macros or deep template recursion | Compile jobs run with 35s (AVR) / 60s (ESP32) hard timeout. Worker sends `SIGTERM` followed by `SIGKILL` to entire process tree. | **VERIFIED** |
| **Secret Theft via Compiler Environment** | Toolchain dumping environment variables | Worker environment is scrubbed of all `FIREBASE_*`, `GEMINI_*`, and application tokens. | **VERIFIED** |
| **Malicious Firmware Upload** | Serving weaponized binaries to unsuspecting users | All artifacts pass strict Intel HEX checksum verification or binary magic number checks before download is permitted. | **VERIFIED** |

---

## 5. Security Recommendations for Phase 01 & Beyond

1. **SR-01 (Rate Limiting):** Introduce IP-based or UID-based token bucket rate limiting on `/api/auth/session` to prevent credential stuffing.
2. **SR-02 (Token Expiration):** Implement automatic background token refresh handling in `useAuthStore` to prevent session abruptness.
3. **SR-03 (Audit Trail):** Activate the `/activity_logs` collection to log all administrative role changes, project deletions, and compiler errors.
