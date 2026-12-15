# ORI V STUDIO — Technical Debt & Architectural Risks

**Document Version:** 1.0.0  
**Audit Date:** December 14, 2026  
**Status:** Comprehensive Technical Debt Catalog  
**Author:** Senior Software Architect & Backend Engineering Lead

---

## 1. Technical Debt Classification Matrix

Technical debt items are categorized by severity, domain, effort to resolve, and target resolution phase:

| Debt ID | Title | Domain | Severity | Effort | Target Phase |
|---------|-------|--------|----------|--------|--------------|
| **TD-001** | Ephemeral Toolchain Reset in Sandbox | Infrastructure | **HIGH** | Medium | Phase 09 |
| **TD-002** | `next build` Prerendering Timeout in gVisor | Build System | **HIGH** | Medium | Phase 19 |
| **TD-003** | In-Memory Build Queue Lacks Distributed Persistence | Compiler Backend | **MEDIUM** | Medium | Phase 09 |
| **TD-004** | Dual Persistence Layer (Client SDK vs API Routes) | Architecture | **MEDIUM** | High | Phase 06 |
| **TD-005** | Duplicated Client/Server Diagnostic Translation | Code Quality | **LOW** | Low | Phase 07 |
| **TD-006** | Hardcoded Demo Fallbacks in Zustand Stores | State Management | **LOW** | Low | Phase 04 |
| **TD-007** | Read-Only Classroom API Without Evaluation Logic | Business Logic | **MEDIUM** | High | Phase 15 |
| **TD-008** | Open Read Warning in `storage.rules` | Security / Rules | **LOW** | Low | Phase 16 |
| **TD-009** | Missing Automated Toolchain Self-Healing Hook | Infrastructure | **MEDIUM** | Low | Phase 09 |
| **TD-010** | Missing Hardware Serial Communication Bridge | Hardware Engine | **HIGH** | High | Phase 12 |
| **TD-011** | TypeScript Errors (`tsc --noEmit`) & Stale `worker.ts` | Build / Types | **MEDIUM** | Low | Phase 09 / 19 |

---

## 2. Detailed Technical Debt Analysis

### TD-001: Ephemeral Toolchain Storage in Sandbox
- **Location:** `/opt/oriv-toolchain/`
- **Symptom:** When the AI Studio sandbox environment restarts or times out, directories outside the application workspace (such as `/opt/oriv-toolchain`) are wiped, causing `listInstalledCores()` to report `arduino:avr` as missing. Automated tests fall from 43/43 passing to 39/43 passing until the toolchain is re-downloaded.
- **Root Cause:** In the AI Studio gVisor sandbox, only the project workspace (`/app/applet`) is persistent across container restarts. Ephemeral system directories (`/opt`, `/tmp`) are reset upon container lifecycle events.
- **Impact:** Compiler tests and builds fail on cold boots until the 26-second lightweight `arduino-cli` bootstrap script is re-run.
- **Resolution Strategy:**
  1. Relocate the toolchain root from `/opt/oriv-toolchain` to a persistent directory inside the workspace: `/app/applet/.toolchain/` (added to `.gitignore`).
  2. Implement an automated lazy-initializer in `server/compiler/toolchain-config.ts` that detects missing binary `/app/applet/.toolchain/bin/arduino-cli` and automatically bootstraps the lightweight AVR core on demand upon the first build request.

### TD-002: `next build` Prerendering Failure & Timeout in gVisor
- **Location:** `next.config.ts`, `app/`
- **Symptom:** Running `next build` fails prerendering `/404` & `/500` (`Error: <Html> should not be imported outside of pages/_document`) due to missing App Router `app/not-found.tsx` and `app/error.tsx`, and under multi-threaded static generation can time out in the gVisor container sandbox.
- **Root Cause:** Missing App Router error/not-found boundaries force Next.js to fall back to internal Pages Router `_error`/`_document` wrappers, and static generation worker threads hit gVisor concurrency limits.
- **Impact:** Production standalone build fails via CLI, although `next dev` runs smoothly on port 3000.
- **Resolution Strategy:** 
  1. Add App Router `app/not-found.tsx` and `app/error.tsx` boundaries.
  2. Configure `experimental.cpus = 1` and `experimental.workerThreads = false` (or `dynamic = 'force-dynamic'` where appropriate) in `next.config.ts`.

### TD-003: In-Memory Build Queue Lacks Distributed Persistence
- **Location:** `server/compiler/build-queue.ts` (`globalThis.__ORIV_BUILD_QUEUE_STATE__`)
- **Symptom:** Active build jobs and queue states are stored in an in-memory `Map`. If the server process restarts during a build, the job state is lost or marked failed upon next boot.
- **Root Cause:** Prototype architecture relied on single-instance Node memory.
- **Impact:** Does not scale across multiple serverless instances or multi-container deployments.
- **Resolution Strategy:** Transition queue state and job task coordination to Firestore documents in `/builds/{buildId}` with transactional state updates (`status: 'queued' -> 'preparing' -> 'compiling' -> 'succeeded'`).

### TD-004: Dual Persistence Layer (Client SDK vs API Routes)
- **Location:** `services/*.service.ts` vs `lib/firebase/firestore.ts` vs `app/api/projects/route.ts`
- **Symptom:** Some operations (such as saving projects) write directly to Firestore using the client SDK (`firestoreSaveProject`), while others route through Next.js server API routes (`/api/projects`).
- **Root Cause:** Incremental feature addition during Sprint 01 and Sprint 02.
- **Impact:** Inconsistent server-side audit logging and potential bypassing of backend business logic validation.
- **Resolution Strategy:** Standardize all mutations through Next.js API routes with server-side validation, using Firestore Client SDK only for read-only real-time listener subscriptions where latency is critical.

### TD-005: Duplicated Client/Server Diagnostic Translation
- **Location:** `server/compiler/diagnostic-parser.ts` and `features/compiler/services/diagnostic-parser.ts`
- **Symptom:** Both files contain logic to extract and map file paths, line numbers, and error severities.
- **Root Cause:** Server parses raw GCC output into `CompilerDiagnostic`; client converts `CompilerDiagnostic` into Monaco `IMarkerData`.
- **Impact:** Redundant maintenance overhead when diagnostic formats change.
- **Resolution Strategy:** Consolidate shared regex and path mapping in `@/features/compiler/types/compiler.types.ts` and keep only Monaco-specific formatting in the client service.

### TD-006: Hardcoded Demo Fallbacks in Zustand Stores
- **Location:** `stores/useProjectsStore.ts`
- **Symptom:** Initial demo projects (`demo-uno-heartbeat`, `demo-esp32-telemetry`, `demo-nano-blink`) are embedded as large static JSON object literals inside the store file.
- **Root Cause:** Offline Demo Mode required instant availability without network requests.
- **Impact:** Bloats the JavaScript client bundle and makes editing template designs tedious.
- **Resolution Strategy:** Extract demo projects into standalone JSON fixtures under `config/templates/` and load them lazily only when Demo Mode is activated.

### TD-007: Read-Only Classroom API Without Evaluation Logic
- **Location:** `app/api/classroom/route.ts`
- **Symptom:** Returns mock or read-only assignments. Submissions cannot be run against automated test cases.
- **Root Cause:** Educational platform was designed visually before backend test evaluation was implemented.
- **Impact:** Teachers cannot automatically grade student circuit designs or firmware submissions.
- **Resolution Strategy:** Connect the classroom submission endpoint to the deterministic circuit validator (`circuit-validator.ts`) and firmware compiler (`arduino-cli.adapter.ts`) to produce automated grading reports.

### TD-008: Open Read Warning in `storage.rules`
- **Location:** `storage.rules` line 84
- **Symptom:** ESLint security rules plugin emits a warning: `Insecure open read rule detected. Warn on open reads in production`.
- **Root Cause:** Public assets `/public/{fileName}` allow unauthenticated read.
- **Impact:** Clutters linter output; could allow unauthorized data scraping if private assets are mistakenly stored in `/public`.
- **Resolution Strategy:** Add explicit documentation comments and scope public storage strictly to `/public/components/{componentId}/*`.

### TD-009: Missing Automated Toolchain Self-Healing Hook
- **Location:** `server/compiler/toolchain-config.ts`
- **Symptom:** If the toolchain binary is missing, `probeToolchain()` returns `installed: false` and compilation fails until manual intervention.
- **Resolution Strategy:** Add a self-healing bootstrap function that checks `fs.existsSync(cliBin)` and triggers automated download/installation if running in a development sandbox.

### TD-010: Missing Hardware Serial Communication Bridge
- **Location:** None (feature does not exist)
- **Symptom:** Users must download `.hex` files and use external software (Arduino IDE, AVRDUDE, or ESP Flash Tool) to flash physical hardware.
- **Resolution Strategy:** Implement Web Serial API bridge in Phase 12 for direct browser-to-USB firmware flashing.

### TD-011: TypeScript Errors (`tsc --noEmit`) & Stale `workers/compile-worker/worker.ts`
- **Location:** `workers/compile-worker/worker.ts`, `features/hardware/hardware-engine.test.ts:409`, `lib/stability-audit.test.ts:72`
- **Symptom:** `npx tsc --noEmit` exits with code 2 because:
  1. `workers/compile-worker/worker.ts` (superseded by `workers/compile-worker/launcher.ts`) lacks `NODE_ENV` in `spawn` env.
  2. `features/hardware/hardware-engine.test.ts:409` omits `isDemoData` on a `ProjectRecord` test fixture.
  3. `lib/stability-audit.test.ts:72` contains an unused `@ts-expect-error` directive.
- **Resolution Strategy:** Remove stale `workers/compile-worker/worker.ts` (since adapters import `launcher.ts`) and fix the two test fixture TypeScript errors during Phase 09/19 cleanup.
