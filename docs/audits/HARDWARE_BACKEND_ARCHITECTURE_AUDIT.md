# ORI V STUDIO — Universal Hardware Backend Architecture Audit

**Audit Date:** `2026-12-16T07:25:31+05:30` (`2026-12-16T01:55Z UTC`)  
**Branch / Baseline:** `audit/universal-hardware-backend` (branched from `main` @ `f4e4d129bc9c223a84117ae6378327b2aed3bb29`)  
**Execution Mode:** Strictly Read-Only Discovery (zero source, dependency, workflow, or Firebase changes)

---

## 1. Executive Summary

ORI V STUDIO already possesses a well-structured **Phase 09** firmware compilation foundation across [`server/compiler/`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler), [`workers/compile-worker/`](file:///data/data/com.termux/files/home/ori-v-studio/workers/compile-worker), [`features/compiler/`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler), and [`app/api/builds/`](file:///data/data/com.termux/files/home/ori-v-studio/app/api/builds). Its fail-closed isolation boundaries, Zod request validation, dual SHA-256 artifact checksumming, 11-state lifecycle, and SSE streaming are strong architectural assets.

However, **five critical production gaps and confirmed defects** prevent it from operating as a universal multi-platform, multi-user hardware compilation backend:

1. **Classic ESP32 Compilation Broken in Hardened Containers (`CRITICAL`):** `esptool` in `esp32:esp32@3.1.1` fails under `--tmpfs /tmp:rw,noexec,nosuid` (`libz.so.1: failed to map segment from shared object`, `exit status 127`), and `worker.mjs` exits `0` on `COMPILE_FAILED`, causing CI Run `49607300645` to report green despite ESP32 build failure.
2. **No Runtime Core Manager & Narrow Static Toolchain (`HIGH`):** Only `arduino:avr@1.8.8` and classic `esp32:esp32@3.1.1` exist in `Dockerfile`; ESP32-S2/S3/C3/C6 are actively pruned, and **ESP8266** and **RP2040** have zero core provisioning or compiler adapters.
3. **Static 9-Library Allowlist & Container Verification Bypass Bug (`HIGH`):** `base-arduino.adapter.ts:166-169` blindly trusts `request.libraries` as `installedLibraries` when running in `container` mode on a host without `/opt/oriv-toolchain`. There is no transitive dependency resolution, version conflict detection, or `arduino-cli lib search` integration.
4. **Single-Process In-Memory Queue & Ephemeral `/tmp` Artifact Storage (`HIGH`):** `build-queue.ts` stores active jobs, rate limits, idempotency keys, and SSE `BuildEventBus` strictly in `globalThis`, while `artifact-manager.ts` stores binaries only on local `/tmp/oriv-artifacts` with no Firebase Storage upload and no Firestore fallback in `getBuildJobById()`.
5. **ESP32 Bootloader/Partition Artifacts Stripped (`MEDIUM`):** `artifact-manager.ts:212-220` drops `.bootloader.bin`, `.partitions.bin`, and `.merged.bin`, preventing standalone flashing of blank ESP32 devices.

---

## 2. Subsystem-by-Subsystem Audit (Stage 1)

### 2.1 Compiler APIs & Auth / Rate Limiting
- **Endpoints ([`app/api/builds/`](file:///data/data/com.termux/files/home/ori-v-studio/app/api/builds)):**
  - `GET / POST /api/builds`: Environment discovery + build submission (`isSameOriginMutation`, Zod `createBuildRequestSchema`, ownership check, `202` on enqueue / `200` on idempotent hit).
  - `GET /api/builds/targets`: Board profiles, isolation capabilities, ESP32 provisioning policy, installed/curated libraries.
  - `GET /api/builds/[id]`: Owner-scoped job status lookup (`job.userId === auth.caller.uid`).
  - `GET /api/builds/[id]/stream`: SSE streaming (`afterSeq` / `Last-Event-ID`, 15s heartbeat, 95s max duration).
  - `POST /api/builds/[id]/cancel`: CSRF-checked owner-scoped cancellation.
  - `GET /api/builds/[id]/artifacts`: `?manifest=1` or binary stream with `X-Artifact-SHA256` verification.
  - `GET /api/builds/history`: Merged in-memory + Firestore history (`limit <= 50`).
- **Auth & Ownership ([`server/compiler/build-auth.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/build-auth.ts)):**
  - Enforces Phase 01 `authenticateRequest` with distributed IP/UID rate limiting and checks `accountStatus` (`SUSPENDED`/`DISABLED`/`DELETED` -> `403`).
  - Demo mode (`x-ori-demo-session: 1` or `?demo=1` on streams/downloads) is strictly sandboxed to `demo-user` and `demo-*` project IDs.
  - **Gap (`build-auth.ts:132-143`):** In non-production `NODE_ENV` when Firestore Admin DB is absent, `verifyProjectOwnershipForBuild` returns `{ allowed: true }` (fail-closed `503` applies only when `NODE_ENV === 'production'`).
  - **Gap (`build-queue.ts:237-252`):** Build-level rate limit (`12` builds / `5` min per user) is stored solely in `globalThis` memory — resets on restart and is not shared across instances.

### 2.2 Board Registry, FQBN Mapping & Schema Alignment
- **Board Profiles ([`server/compiler/boards/board-profiles.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/boards/board-profiles.ts)):** Validates `ARDUINO_UNO`, `ARDUINO_NANO`, `ARDUINO_MEGA`, and `ESP32_DEVKIT` plus allowlisted flags (`-Wall`, `-Wextra`, `-fno-exceptions`).
- **Discrepancies across layers:**
  - [`types/index.ts`](file:///data/data/com.termux/files/home/ori-v-studio/types/index.ts#L1-L9) defines `ARDUINO_UNO`, `ARDUINO_NANO`, `ARDUINO_MEGA`, `ESP32_DEVKIT`, `RASPBERRY_PI_PICO`, `STM32_NUCLEO`, `CUSTOM_GENERIC` — **missing** ESP32-S2/S3/C3/C6 and ESP8266 targets.
  - [`features/hardware/pin-mapping.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/hardware/pin-mapping.ts#L502-L1072) models Uno R3, Nano V3, ESP32 DevKit V1, and **Raspberry Pi Pico** (which has no compiler!), while **Arduino Mega 2560** has a compiler but **no** Hardware Designer definition.
  - [`firestore.rules`](file:///data/data/com.termux/files/home/ori-v-studio/firestore.rules#L108-L110,L209) `isValidBoard` omits `arduino-mega`, `esp32-s2/s3/c3/c6`, `esp8266-*`, and `isValidBuild` restricts `architecture` to `['avr', 'esp32', 'unsupported']`.

### 2.3 Duplicate / Shim Implementations Found
Six backward-compatibility re-export shims sit at the root of `server/compiler/`:
- [`server/compiler/arduino-cli.adapter.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/arduino-cli.adapter.ts) -> `./targets/arduino-avr.adapter`
- [`server/compiler/artifact-manager.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/artifact-manager.ts) -> `./artifacts/artifact-manager`
- [`server/compiler/compiler.interface.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/compiler.interface.ts) -> `./core/compiler.interface`
- [`server/compiler/diagnostic-parser.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/diagnostic-parser.ts) -> `./diagnostics/diagnostic-parser`
- [`server/compiler/esp32.adapter.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/esp32.adapter.ts) -> `./targets/esp32.adapter`
- [`server/compiler/toolchain-config.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/toolchain-config.ts) -> `./targets/toolchain-config`

*(Note: They are thin `export *` shims rather than forked logic, though [`features/compiler/services/diagnostic-parser.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/services/diagnostic-parser.ts) is a separate client Monaco-marker mapper.)*

### 2.4 Arduino CLI Integration, Core & Library Management
- **Core Management ([`server/compiler/targets/toolchain-config.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/targets/toolchain-config.ts)):** Read-only probing (`version`, `core list`, `lib list`, `avr-gcc`, `xtensa-esp32-elf-gcc`) plus host RAM/disk preflight (`evaluateEsp32ProvisioningPolicy`). **Missing:** runtime core install/uninstall/rollback, concurrent lock, SHA-256 verification of core archives, ESP8266/RP2040/ESP32-Sx/Cx support.
- **Library Management ([`server/compiler/libraries/library-manager.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/libraries/library-manager.ts)):** Enforces curated allowlist (`CURATED_ARDUINO_LIBRARIES`, 9 entries) and rejects URLs/`..` traversal. **Confirmed Bug:** [`base-arduino.adapter.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/targets/base-arduino.adapter.ts#L166-L169) substitutes `request.libraries` as `installedLibraries` whenever `isolationCaps.mode === 'container'` and host `listInstalledLibraries()` returns `[]`, bypassing worker-installed verification!

### 2.5 Worker Architecture, Isolation & Compilation Engine
- **Isolation Providers ([`server/compiler/execution/`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution)):**
  - `DisabledCompilerIsolationProvider`: Fail-closed default (`503`).
  - `ContainerCompilerIsolationProvider`: Runs `docker`/`podman` with `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges:true --memory 768m --pids-limit 64 --tmpfs /tmp:rw,noexec,nosuid,size=128m`.
  - `LocalIsolatedWorkerProvider`: Opt-in (`bwrap` or `nsjail`); **limitation:** `probeCapabilities()` checks only `--version` (does not verify `--unshare-all` namespace creation, and reports `resourceLimitsEnforced: true` even under `bwrap`).
- **Confirmed Bugs in Worker Execution:**
  1. **ESP32 `esptool` `noexec` failure:** PyInstaller `esptool` extracts `libz.so.1` into `TMPDIR` (`/tmp`), failing with `exit status 127` when `/tmp` is `noexec`.
  2. **Masked worker failure exit code:** [`workers/compile-worker/worker.mjs`](file:///data/data/com.termux/files/home/ori-v-studio/workers/compile-worker/worker.mjs#L453-L465) exits `0` on `COMPILE_FAILED`; CI `compiler-worker-build.yml` checked `ls -la` rather than output files or JSON `"ok":true`.
  3. **Container resource undersizing for ESP32:** `ContainerCompilerIsolationProvider` defaults to `768m` RAM / `64` PIDs / `128m` `/tmp`, whereas ESP32 CI required `1024m` / `96` / `192m`.
  4. **No `--build-cache-path` persistence across builds:** Every build compiles the entire Arduino/ESP32 core from scratch (`buildCacheDir` is created inside ephemeral `tempRoot` and deleted in `finally`), making ESP32 builds slow (~20–45s) and CPU-intensive.

### 2.6 Build Queue, Persistence & Artifact Storage
- **Queue ([`server/compiler/build-queue.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/build-queue.ts)):** Global max `2` concurrent, `10` queued; per-user max `1` concurrent, `3` queued; `35s` AVR / `60s` ESP32 timeouts; `120s` stale recovery; `10` min idempotency TTL; `120` max jobs cached in `/tmp/oriv-artifacts/build-history.json`. **Gaps:** Not horizontally scalable; `getBuildJobById` does not query Firestore on cache miss; no retry policy on transient worker crash; no priority queue.
- **Persistence ([`server/compiler/history/build-store.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/history/build-store.ts)):** Writes `/builds/{buildId}` via `buildFirestoreCompatiblePayload` (strips `logs` and `resolvedLibraries` to fit deployed rules). `readFirestoreBuildHistory` queries without `orderBy` and ignores errors.
- **Artifact Storage ([`server/compiler/artifacts/artifact-manager.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/artifacts/artifact-manager.ts)):**
  - Strong format validators (Intel HEX checksum+EOF, ELF magic `0x7F ELF`, ESP32 `0xE9`, GNU ld `.map`, JSON report) + symlink rejection + SHA-256 verification on write and read (`INTEGRITY_MISMATCH` `409`).
  - **Gaps:** Ephemeral local `/tmp` only (`6h` TTL), not uploaded to Firebase Storage (`projects/{projectId}/firmware/{buildId}/{fileName}` already exists in `storage.rules:93-103`!); skips `.bootloader.bin`, `.partitions.bin`, `.merged.bin` (`lines 213-220`); lacks `.uf2` validator for RP2040.

---

## 3. Summary of Confirmed Working Capabilities vs. Gaps

- **Working & Verified (Unit/Mocked + Partial CI):** Auth/CSRF/ownership guards, Zod schemas, 11-state lifecycle, SSE `BuildEventBus`, GCC diagnostic parsing + path scrubbing, artifact format + SHA-256 validation, fail-closed default providers, AVR Uno & Mega 2560 CI Docker compilation.
- **Confirmed Bugs:** ESP32 `esptool` `/tmp` `noexec` crash; `worker.mjs` exit `0` masking CI failure; `base-arduino.adapter.ts` `installedLibraries` trust fallback in container mode; `compiler-phase09.test.ts:95` environment assumption (fixed in Order 1 branch).
- **Missing Capabilities:** Runtime Core Manager (AVR/ESP32-all/ESP8266/RP2040), dynamic/transitive Library Manager, ESP32 `.bootloader`/`.partitions`/`.merged` & RP2040 `.uf2` artifact support, Firebase Storage artifact persistence, distributed queue/worker pool, shared core build cache.
