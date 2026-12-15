# ORI V STUDIO — Current System Architecture

**Document Version:** 1.0.0  
**Audit Date:** December 14, 2026  
**Status:** Phase 00 Baseline Architecture Audit  
**Author:** Senior Software Architect & Backend Engineering Lead

---

## 1. System Overview & Technology Stack

ORI V STUDIO is a browser-based, full-stack Virtual Electronics Lab, Robotics Prototyping Platform, and Embedded Firmware Development Studio. The system enables users to design electronic circuits, place manufactured microcontrollers and breakout modules, route electrical connections, validate deterministic circuit rules, write Arduino C++ firmware, compile source code against actual embedded toolchains, inspect real compiler diagnostics, and download validated firmware binaries.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                             CLIENT BROWSER (UI)                             │
│  Next.js 15 App Router · React 19 · Zustand · Tailwind v4 · Monaco Editor   │
│  Interactive SVG Hardware Designer · Circuit Netlist Engine · PWA Offline   │
└───────────────────────┬─────────────────────────────┬───────────────────────┘
                        │ HTTPS / Same-Origin         │ Firebase Client SDK
                        ▼                             ▼
┌──────────────────────────────────────┐  ┌───────────────────────────────────┐
│     NEXT.JS SERVER / API ROUTES      │  │        FIREBASE CLOUD SUITE       │
│  /api/auth/session · /api/profile    │  │  Firebase Auth (Email/Google)     │
│  /api/projects · /api/builds         │  │  Cloud Firestore (12 Collections) │
│  Firebase Admin SDK · CSRF Guard     │  │  Firebase Storage (Blobs/Binaries)│
└──────────────────┬───────────────────┘  └───────────────────────────────────┘
                   │ IPC / Child Process Spawn
                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                   ISOLATED COMPILER WORKER SUBSYSTEM                        │
│  workers/compile-worker/worker.mjs (Zero Secrets · Scrubbed Process Env)    │
│  Arduino CLI 1.6.0 · avr-gcc 7.3.0 · arduino:avr 1.8.8 · /tmp/oriv-artifacts│
└─────────────────────────────────────────────────────────────────────────────┘
```

### Core Technologies
- **Frontend Framework:** Next.js 15.5+ (App Router), React 19, TypeScript 5.9
- **State Management:** Zustand 5.1 (modular stores: `useAuthStore`, `useProjectsStore`, `useWorkspaceStore`, `useCompilerStore`)
- **Code Editor:** Monaco Editor (`@monaco-editor/react` 4.7) with custom syntax highlighting, C++ multi-file support, and compiler diagnostic marker integration
- **Styling & Design System:** Tailwind CSS v4, Lucide React icons, dark/light theme support
- **Persistence & Cloud Backend:**
  - Firebase Authentication 13.5 (Email/Password, Google OAuth with popup deduplication)
  - Cloud Firestore (`firebase-admin` 14.6 server-side, `firebase` 13.5 client-side)
  - Named Firestore Database: `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`
  - Firebase Storage (project media, portable JSON exports, compiled firmware archives)
- **Validation & Serialization:** Zod 4.6 (strict input schemas, path confinement regex, byte limits)
- **Embedded Toolchains:**
  - Arduino CLI 1.6.0 (`/opt/oriv-toolchain/bin/arduino-cli`)
  - Arduino AVR Boards Core 1.8.8 (`arduino:avr`) with `avr-gcc` 7.3.0
  - Curated C++ embedded libraries (Servo, ArduinoJson, PubSubClient, Adafruit BME280, Adafruit Unified Sensor, Adafruit BusIO)
  - ESP32 adapter architecture (`esp32:esp32`) and dedicated Docker worker configuration

---

## 2. Client Architecture & Route Hierarchy

### Route Layout
- **Root Layout (`app/layout.tsx`):** Configures viewport, global dark theme, offline indicator, and PWA manifest.
- **Error & Fallback Pages:** Custom App Router `app/not-found.tsx` and `app/error.tsx` boundaries are **missing** in the current repository (causing Next.js 15 fallback prerender conflicts during `next build`).
- **Route Groups:**
  - `(workspace)/`: Protected layout requiring authentication (or Demo Mode). Contains:
    - `/dashboard`: Project overview, recent circuits, community feed, and quick actions (`DashboardView.tsx`).
    - `/projects`: Paginated project list with search, filter, and sorting (`ProjectsListView.tsx`).
    - `/projects/new`: Interactive board-selection and template wizard (`NewProjectWizard.tsx`).
    - `/components`: Hardware breakout catalog and pinout documentation (`ComponentCatalogView.tsx`).
    - `/explore`: Public circuit showcase and cloneable community projects (`ExploreView.tsx`).
    - `/classroom`: Educational assignments and student project submissions (`ClassroomView.tsx`).
    - `/learn`: Interactive embedded engineering tutorials (`LearningHubView.tsx`).
    - `/settings`: User profile, developer preferences, and cloud storage quotas (`SettingsView.tsx`).
  - `auth/`: Authentication views:
    - `/auth/login`: Email/password and Google OAuth sign-in (`LoginForm.tsx`).
    - `/auth/signup`: Account registration with password strength verification (`SignupForm.tsx`).
    - `/auth/forgot-password`: Password reset request flow (`ForgotPasswordForm.tsx`).
    - `/auth/verify-email`: Email verification confirmation view (`VerifyEmailView.tsx`).
  - `studio/[id]/page.tsx`: The primary IDE workspace for circuit design and firmware development.

### Workspace IDE Subsystem
The Studio IDE (`features/studio/StudioWorkspace.tsx`) is organized as a desktop-resizable, mobile-responsive engineering environment:
1. **Left Dock:** `ComponentLibraryPanel.tsx` (categorized parts palette: Microcontrollers, Sensors, Actuators, Displays, Power, Passive).
2. **Center Canvas:** `CircuitCanvasShell.tsx` (interactive pan/zoom canvas rendering realistic SVG PCBs, breadboard rails, and orthogonal net wires).
3. **Right Panel:** `CodeEditorPanel.tsx` (collapsible multi-file tree, C++ Monaco editor, library dependency manager, and jump-to-line diagnostic markers).
4. **Bottom Dock:** `StudioBottomDock.tsx` (tabbed inspection console):
   - **Build Output:** Real-time compiler stdout/stderr, Flash/RAM telemetry bar, and artifact downloads.
   - **Diagnostics:** Structured list of GCC errors, warnings, and notes with click-to-navigate editor focus.
   - **Build History:** Historic compilation records with one-click re-build and artifact retrieval.
   - **Electrical Validation:** Real-time deterministic electrical rule checks (shorts, LED resistor checks, voltage level mismatches).
   - **Netlist Inspector:** Graph netlist table showing connected pins and signal domains.
   - **Console:** Workspace system and telemetry log entries.

---

## 3. Server Architecture & API Contracts

All server-side logic runs under the Node.js runtime (`runtime = 'nodejs'`) inside Next.js App Router Route Handlers.

```
Incoming Request
       │
       ▼
[CSRF Same-Origin Guard: isSameOriginMutation(req)]
       │
       ▼
[Authentication Resolver: resolveBuildCaller(req)]
  ├── 1. Firebase ID Token / Bearer Header
  ├── 2. __session Cookie
  └── 3. x-ori-demo-session: 1 (Strictly confined to projectId "demo-*")
       │
       ▼
[Input Validation: Zod Safe Parsing]
       │
       ▼
[Authorization & Ownership Verification]
  ├── Verify user owns project in Firestore
  └── Reject unauthorized tampering
       │
       ▼
[Business Logic & Background Worker Execution]
```

### Server Route Catalog
| Route Path | Method | Auth Required | Purpose |
|------------|--------|---------------|---------|
| `/api/auth/session` | `POST` | Yes | Verifies Firebase ID token and sets secure session cookie. |
| `/api/auth/session` | `DELETE` | No | Clears active authentication session cookie. |
| `/api/profile` | `GET` | Yes | Retrieves user profile, role, and subscription details. |
| `/api/profile` | `PATCH` | Yes | Updates user display name, bio, and preferences (enforces role immutability). |
| `/api/projects` | `GET` | Yes | Lists projects owned by authenticated user. |
| `/api/projects` | `POST` | Yes | Creates new project with Zod payload validation. |
| `/api/projects/[id]` | `GET` | Yes | Loads project record (checks ownership or public visibility). |
| `/api/projects/[id]` | `PATCH` | Yes | Updates circuit components, wires, files, and metadata (checks ownership). |
| `/api/projects/[id]` | `DELETE` | Yes | Deletes project and associated storage assets (checks ownership). |
| `/api/classroom` | `GET` | Yes | Retrieves enrolled classrooms, assignments, and submissions. |
| `/api/builds` | `GET` | No | Probes installed compiler platforms, CLI versions, and queue status. |
| `/api/builds` | `POST` | Yes | Submits firmware build request; enqueues isolated compile job (`202 Accepted`). |
| `/api/builds/[id]` | `GET` | Yes | Retrieves live status, logs, memory metrics, and diagnostics for build job. |
| `/api/builds/[id]/cancel`| `POST` | Yes | Cancels queued or running compilation job via `AbortController`. |
| `/api/builds/[id]/artifacts` | `GET` | Yes | Downloads validated firmware binary (`.hex`, `.elf`, `.bin`) as attachment. |
| `/api/builds/history` | `GET` | Yes | Lists previous compilation jobs for specified project. |

---

## 4. Compiler Subsystem Architecture

The firmware compilation engine is decoupled from the web server process to guarantee security isolation, prevent resource starvation, and prevent secret exfiltration.

```
┌────────────────────────────────────────────────────────┐
│               BuildQueue (build-queue.ts)              │
│  Max Concurrent Builds: 2 · Max Queue: 10              │
│  User Rate Limit: 12 builds / 5 min · In-Memory Map   │
└───────────────────────────┬────────────────────────────┘
                            │ Dispatches to Adapter
                            ▼
┌────────────────────────────────────────────────────────┐
│           CompilerAdapter Interface & Adapters         │
│  ArduinoAvrCompilerAdapter (arduino:avr)               │
│  Esp32CompilerAdapter (esp32:esp32 - sandbox probed)   │
└───────────────────────────┬────────────────────────────┘
                            │ Spawns via Node.js
                            ▼
┌────────────────────────────────────────────────────────┐
│        spawnIsolatedCompileWorker (launcher.ts)        │
│  Executes workers/compile-worker/worker.mjs            │
│  Scrubbed env: No FIREBASE_*, No GEMINI_*, No secrets  │
│  Memory Cap: NODE_OPTIONS='--max-old-space-size=256'   │
└───────────────────────────┬────────────────────────────┘
                            │ Sanitized CLI execution
                            ▼
┌────────────────────────────────────────────────────────┐
│             Arduino CLI 1.6.0 Subprocess               │
│  arduino-cli compile --fqbn <fqbn> --output-dir <dir>  │
│  Timeout: 35s (AVR) / 60s (ESP32)                      │
│  Strict Argument Arrays (Zero Shell Interpolation)     │
└───────────────────────────┬────────────────────────────┘
                            │ Generates Outputs
                            ▼
┌────────────────────────────────────────────────────────┐
│           ArtifactManager (artifact-manager.ts)        │
│  Validates Intel HEX (:00000001FF EOF + checksums)     │
│  Validates ELF (0x7F ELF magic)                        │
│  Validates ESP32 BIN (0xE9 magic byte)                 │
│  Stores under /tmp/oriv-artifacts/<buildId>/ (SHA-256) │
└────────────────────────────────────────────────────────┘
```

### Security Safeguards in Compiler Subsystem
1. **Zero Shell Execution:** Process invocation uses `spawn(process.execPath, [workerScript])` and `execFile(cliBin, args)` with explicit array arguments. Shell interpolation (`shell: true` or `bash -c`) is strictly forbidden.
2. **Environment Scrubbing:** The child process receives only toolchain paths (`PATH`, `ARDUINO_CLI_*`, `NODE_ENV`). All database credentials, session secrets, and API tokens are omitted.
3. **Path Traversal Blocker:** Source file paths must match `SAFE_SOURCE_PATH_REGEX` (`^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+){0,3}\.(?:ino|cpp|c|h|hpp|txt|json)$`). Paths containing `..`, leading slashes, backslashes, or null bytes are rejected.
4. **Include Directive Sanitization:** The worker inspects source files with regex `FORBIDDEN_INCLUDE_RE` to block malicious directives like `#include "/etc/passwd"` or `#include "../../secret"`.
5. **Controlled Artifact Storage:** Artifacts are verified against binary formats and written only within `/tmp/oriv-artifacts/<buildId>/` using `path.resolve` and `path.sep` confinement checks.

---

## 5. Hardware Engine Architecture

The hardware designer provides vector-accurate representations of manufacturing-grade microcontrollers and electronic breakouts:
- **Board Registry (`features/hardware/board-registry.ts`):** Central catalog of supported hardware modules:
  - Arduino Uno R3 (ATmega328P DIP, 5V logic, 14 digital pins, 6 analog pins, ICSP header)
  - Classic Arduino Nano (ATmega328P, 5V logic, breadboard-mountable header layout)
  - ESP32 DevKit V1 (ESP-WROOM-32, 3.3V logic, dual-row 30-pin headers, capacitive touch, DAC)
  - 400-Tie-Point Breadboard (two power buses + 30 tie-point rows with central divider)
  - Peripheral breakout modules: Red/Green/Blue/Yellow LEDs, Resistors (220Ω, 1kΩ, 10kΩ), Pushbuttons, SG90 Micro Servo, Potentiometer, Piezo Buzzer, DHT11 Temperature/Humidity Sensor.
- **Circuit Validation Engine (`features/hardware/circuit-validator.ts`):** Deterministic electrical rule checking:
  - Direct short detection (power-to-ground connections).
  - Reverse polarity detection.
  - Logic voltage mismatch detection (e.g., connecting a 5V output directly to a 3.3V GPIO without level shifting).
  - Missing current-limiting resistor detection for LEDs.
  - Input-only pin misuse (e.g., driving an actuator from ESP32 GPIO 34/35/36/39).
- **Netlist Generation (`features/hardware/netlist.ts`):** Disjoint-set union-find graph algorithm mapping wired pins into discrete electrical nets, taking breadboard internal rail conductivity into account.

---

## 6. Persistence & Security Rules

### Firestore Blueprint Schema (`firebase-blueprint.json`)
The application defines 12 collections under named database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`:
1. `/users/{userId}`: User profiles, roles (`student`, `educator`, `engineer`, `admin`), preferences.
2. `/projects/{projectId}`: Circuit designs, component placements, wire nets, source files, libraries.
3. `/components/{componentId}`: Hardware component catalog definitions and pin metadata.
4. `/boards/{boardId}`: Supported microcontroller specifications and pin mappings.
5. `/templates/{templateId}`: Starter circuit templates.
6. `/simulations/{simulationId}`: Saved simulation runs and electrical audit reports.
7. `/builds/{buildId}`: Firmware compilation jobs, diagnostics, memory reports, and artifact metadata.
8. `/libraries/{libraryId}`: Curated Arduino C++ library packages.
9. `/classrooms/{classroomId}`: Educator classrooms and member rosters.
10. `/assignments/{assignmentId}`: Classroom lab assignments and deadlines.
11. `/submissions/{submissionId}`: Student project submissions and evaluation grades.
12. `/activity_logs/{logId}`: Audit trail logs for security and administrative actions.

### Deployed Security Rules (`firestore.rules` & `storage.rules`)
- **Profile Hardening:** Users can update their own profile fields but cannot modify their `accountRole` or `subscriptionPlan`.
- **Project Isolation:** Projects marked `visibility: "private"` are strictly restricted to the owner. Projects marked `public` or `unlisted` permit read access to authorized callers.
- **Build Record Protection:** Compilation jobs can only be created by the owning user and are immutable once finalized.
- **Storage Path Confinement:** Project attachments are confined to `/projects/{projectId}/**` with a 10 MB limit. Firmware binaries are confined to `/projects/{projectId}/firmware/{buildId}/**` with an 8 MB limit. Public assets are restricted to `/public/**` with a 5 MB limit.
