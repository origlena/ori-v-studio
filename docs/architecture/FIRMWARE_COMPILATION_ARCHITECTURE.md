# ORI V STUDIO — Firmware Compilation Architecture (Phase 09)

**Version:** 2.0.0 (Phase 09)  
**Date:** December 15, 2026  
**Status:** IMPLEMENTED & LOCALLY VERIFIED (External Docker/CI Toolchain Build Pending)

---

## 1. High-Level Architecture

The Phase 09 Firmware Compilation Engine upgrades the existing ORI V STUDIO compiler subsystem into a modular, fail-closed, bounded-concurrency compilation pipeline supporting Arduino AVR (Uno R3, Classic Nano New/Old, Mega 2560) and targeted Classic ESP32 (ESP-WROOM-32 / Xtensa LX6).

```
Studio IDE (BuildConfiguration, BuildButton, BuildOutputPanel, DiagnosticList, BuildHistory)
    │
    │ Authenticated HTTPS + CSRF (Same-Origin) + SSE (Last-Event-ID / afterSeq)
    ▼
Next.js API Routes (Node.js Runtime)
  ├── GET/POST /api/builds
  ├── GET      /api/builds/targets
  ├── GET      /api/builds/[id]
  ├── GET      /api/builds/[id]/stream        (SSE Live Output & Diagnostics)
  ├── POST     /api/builds/[id]/cancel
  ├── GET      /api/builds/[id]/artifacts     (?manifest=1 or Verified Binary Download)
  └── GET      /api/builds/history
    │
    ▼
server/compiler/
  ├── build-auth.ts                           (Phase 01 Auth + Rate Limit + Account/Workspace/Project Ownership)
  ├── build-queue.ts                          (Bounded Global + Per-User Queue, Idempotency, Crash Recovery)
  ├── core/
  │   ├── lifecycle.ts                        (11-State Canonical Lifecycle + Firestore Rules Mapper)
  │   ├── compiler.interface.ts               (Adapter & Compile Request/Result Contracts)
  │   └── event-bus.ts                        (Bounded Ring-Buffer SSE Event Publisher)
  ├── boards/
  │   └── board-profiles.ts                   (Uno, Nano New/Old, Mega 2560, Classic ESP32 Profiles & Flag Allowlist)
  ├── libraries/
  │   └── library-manager.ts                  (Curated Allowlist, Provenance, Architecture & Include Verification)
  ├── targets/
  │   ├── toolchain-config.ts                 (Pinned Versions, Real Probes, ESP32 RAM/Disk Budget Guardrails)
  │   ├── base-arduino.adapter.ts             (Shared Fail-Closed Compile & Packaging Pipeline)
  │   ├── arduino-avr.adapter.ts              (arduino:avr@1.8.8 Adapter)
  │   └── esp32.adapter.ts                    (esp32:esp32@3.1.1 Targeted Classic Adapter)
  ├── execution/
  │   ├── isolation-provider.ts               (Phase 08-Compatible CompilerIsolationProvider Interface)
  │   ├── disabled-compiler.provider.ts       (Fail-Closed Default)
  │   ├── container-compiler.provider.ts      (Verified Linux Docker/OCI Container Execution)
  │   ├── local-isolated-worker.provider.ts   (Opt-In bwrap/nsjail OS Sandbox Execution)
  │   └── mock-compiler.provider.ts           (Strictly Test-Only Provider)
  ├── diagnostics/
  │   └── diagnostic-parser.ts                (GCC/Linker Parser + Host Path Sanitization)
  ├── artifacts/
  │   └── artifact-manager.ts                 (HEX/ELF/BIN/MAP/JSON Validators + Dual SHA-256 Verification)
  └── history/
      └── build-store.ts                      (Bounded Disk Cache + Backward-Compatible Firestore Persistence)
```

---

## 2. Supported Board Matrix

| Board ID | Display Name | FQBN | MCU | Core Version | Primary / Secondary Artifacts | Flash / SRAM |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `arduino-uno` | Arduino Uno R3 | `arduino:avr:uno` | ATmega328P | `arduino:avr@1.8.8` | `.hex`, `.elf`, `.map`, `build-report.json` | 32,256 B / 2,048 B |
| `arduino-nano` | Classic Arduino Nano (New) | `arduino:avr:nano:cpu=atmega328` | ATmega328P | `arduino:avr@1.8.8` | `.hex`, `.elf`, `.map`, `build-report.json` | 30,720 B / 2,048 B |
| `arduino-nano` | Classic Arduino Nano (Old) | `arduino:avr:nano:cpu=atmega328old` | ATmega328P | `arduino:avr@1.8.8` | `.hex`, `.elf`, `.map`, `build-report.json` | 30,720 B / 2,048 B |
| `arduino-mega` | Arduino Mega 2560 | `arduino:avr:mega` | ATmega2560 | `arduino:avr@1.8.8` | `.hex`, `.elf`, `.map`, `build-report.json` | 253,952 B / 8,192 B |
| `esp32-devkit` | DOIT ESP32 DevKit V1 | `esp32:esp32:esp32doit-devkit-v1` | ESP32-D0WDQ6 (Xtensa LX6) | `esp32:esp32@3.1.1` | `.bin`, `.elf`, `.map`, `build-report.json` | 1,310,720 B / 327,680 B |
| `esp32-devkit` | Generic ESP32 Dev Module | `esp32:esp32:esp32[:CPUFreq,FlashSize,FlashMode]` | ESP32-D0WDQ6 (Xtensa LX6) | `esp32:esp32@3.1.1` | `.bin`, `.elf`, `.map`, `build-report.json` | 1,310,720 B / 327,680 B |

---

## 3. Canonical 11-State Build Lifecycle

Every build job follows a validated state machine (`server/compiler/core/lifecycle.ts`):

1. `QUEUED` — Validated and awaiting concurrency slot (global max 2, per-user max 1).
2. `PREPARING` — Ephemeral sandbox workspace and inputs prepared.
3. `INSTALLING_DEPENDENCIES` — Curated library allowlist, architecture compatibility, and provenance verified.
4. `COMPILING` — Isolated C/C++ compilation running via verified `CompilerIsolationProvider`.
5. `LINKING` — Object files and cores linked into ELF + linker `.map`.
6. `PACKAGING` — Binary format validation (`.hex`/`.elf`/`.bin`/`.map`), SHA-256 checksumming, and `build-report.json` generation.
7. `COMPLETED` — Terminal success with verified downloadable artifacts.
8. `FAILED` — Terminal failure with sanitized diagnostics or error code.
9. `CANCELLED` — Terminal cancellation with detached process-group termination.
10. `TIMED_OUT` — Terminal execution timeout (35s AVR / 60s ESP32).
11. `RESOURCE_LIMIT_EXCEEDED` — Terminal abort when memory, PID, or output caps (256 KB / 1,000 lines) are exceeded.

---

## 4. Firebase Schema & Deployment Preservation

- **31 Firestore collections / 35 composite indexes** are strictly preserved (`lib/firebase/firebase-architecture.test.ts` passes).
- Production `firestore.rules` and `storage.rules` were **NOT modified or deployed**.
- Full-fidelity 11-state lifecycle records and `arduino-mega` board metadata live on the server/API layer and disk cache; persisted Firestore `/builds/{buildId}` writes safely map `lifecycleState` into the deployed 7-status allowlist and map `arduino-mega` into `custom-generic` (preserving `fqbn: 'arduino:avr:mega'` and `processorId: 'atmega2560'` so reads restore `TargetBoard.ARDUINO_MEGA` losslessly).

---

## 5. Real-Time SSE Streaming Architecture

- Endpoint: `GET /api/builds/[id]/stream`
- Uses `BuildEventBus` (`server/compiler/core/event-bus.ts`) with bounded per-build ring buffers (500 events/build, 64 tracked builds) and strictly monotonic `seq` IDs.
- Supports `afterSeq` query parameter and `Last-Event-ID` header for gap-free reconnection without excessive Firestore polling.
- Client `useCompilerStore` consumes SSE via authenticated `fetch()` streaming with automatic reconnect and safe polling fallback.
