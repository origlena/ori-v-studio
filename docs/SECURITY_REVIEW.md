# ORI V STUDIO — Security Review & Isolation Controls

## 1. Execution & Process Isolation Invariants

- **Server Terminal (`server/terminal/`)**: `DisabledSandboxIsolationProvider` remains the fail-closed default (`503 TERMINAL_ISOLATION_UNAVAILABLE`). No unrestricted `child_process` fallback exists anywhere in the codebase.
- **Server Compiler (`server/compiler/`)**: `DisabledCompilerIsolationProvider` remains the fail-closed default (`503 TOOLCHAIN_UNAVAILABLE`). Docker/OCI execution requires verified runtime capabilities, non-root execution, `--network=none`, `--read-only`, `--cap-drop=ALL`, and memory/CPU/PID caps.
- **Local Runtime Companion (`runtime/ori-v-local-runtime/`)**:
  - Binds strictly to `127.0.0.1` loopback.
  - Enforces strict `Origin` header validation against configured allowlist.
  - Uses single-use 6-digit pairing codes with rate limiting (`429` lockout on repeated failures) and random 256-bit session tokens stored only in browser `sessionStorage`.
  - Uses `execFile` (`shell: false`) with canonicalized paths, relative path traversal rejection, bounded output buffers, and timeout kills.

## 2. Firebase Firestore & Storage Security Invariant

- **Collections / Composite Indexes**: Preserved strictly at **31 Firestore collections / 35 composite indexes**.
- Production `firestore.rules` and `storage.rules` remain untouched and validated cleanly via `npx eslint firestore.rules storage.rules`.
- Client-only fallback (Demo Mode) persists non-sensitive local workspace state in browser storage without exposing server secrets.

## 3. Browser Simulation Sandbox

- All AVR machine-code execution runs purely in memory inside a dedicated browser Web Worker (`avr8js`), with zero host filesystem or network access and strict flash size bounds + slice cycle caps preventing UI freezes on infinite firmware loops.
