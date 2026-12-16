# ORI V STUDIO — Universal Hardware Backend Implementation Roadmap

**Date:** `2026-12-16T07:25:31+05:30` (`2026-12-16T01:55Z UTC`)  
**Prerequisite Audits:**
- [`HARDWARE_BACKEND_ARCHITECTURE_AUDIT.md`](file:///data/data/com.termux/files/home/ori-v-studio/docs/audits/HARDWARE_BACKEND_ARCHITECTURE_AUDIT.md)
- [`HARDWARE_COMPATIBILITY_MATRIX.md`](file:///data/data/com.termux/files/home/ori-v-studio/docs/audits/HARDWARE_COMPATIBILITY_MATRIX.md)
- [`LIBRARY_ECOSYSTEM_AUDIT.md`](file:///data/data/com.termux/files/home/ori-v-studio/docs/audits/LIBRARY_ECOSYSTEM_AUDIT.md)
- [`POST_AUDIT_REMEDIATION_PLAN.md`](file:///data/data/com.termux/files/home/ori-v-studio/docs/audits/POST_AUDIT_REMEDIATION_PLAN.md)

**Execution Status:** **STOPPED FOR REVIEW & APPROVAL.** Zero implementation code written.

---

## 1. Target Production Architecture (Stages 3–8)

### A. Universal Core Manager (Stage 3)
- **Role:** Manage pinned core indexes (`arduino:avr`, `esp32:esp32`, `esp8266:esp8266`, `rp2040:rp2040`) in an isolated provisioning layer (CI image build or dedicated volume manager), never inside `--network=none` user build containers.
- **Capabilities:**
  - Pinned index URLs & core versions stored in a single declarative `toolchain-manifest.json` (`arduino-cli@1.6.0`, `arduino:avr@1.8.8`, `esp32:esp32@3.1.1`, `esp8266:esp8266@3.1.2`, `rp2040:rp2040@4.x`).
  - Advisory file lock + atomic staging directory + `.verified` SHA-256 stamp + rollback to previous version directory on failed/corrupt install.
  - Selective architecture pruning / split worker images (`oriv-compile-worker:avr`, `oriv-compile-worker:esp`, `oriv-compile-worker:rp2040`, or unified CI image with storage budget checks `>= 2048 MiB` RAM / disk quota checks).
  - Generate `/opt/oriv-toolchain/manifest.json` during image build listing exact installed cores, compiler versions, and pinned library versions.

### B. Universal Library Manager (Stage 4)
- Read real worker manifest (`/opt/oriv-toolchain/manifest.json` or container `lib list` cache) instead of `base-arduino.adapter.ts`'s `request.libraries` fallback.
- Add recursive `library.properties` `depends=` transitive resolver + circular/version-conflict detector + duplicate header detector.
- Expand curated registry to support `avr`, `esp32` (classic + S2/S3/C3/C6), `esp8266`, `rp2040` (including `Adafruit GFX Library`, `Adafruit SSD1306`, `FastLED`, `DHT sensor library`, `ESP32Servo`, and core-specific `Wire`/`SPI`/`EEPROM`/`Servo` mappings).
- Add project-level `sketch.yaml` / dependency manifest export for 100% reproducible `arduino-cli` builds.

### C. Secure Worker & ESP32 `esptool` `noexec` Solution (Stages 5–6)
- **Root fix preserving `--tmpfs /tmp:rw,noexec,nosuid`:** During `Dockerfile` build, unpack or replace PyInstaller `esptool` with a read-only script calling system `/usr/bin/python3` + `esptool.py` (or pre-extracted read-only libs inside `/opt/oriv-toolchain`) so zero runtime extraction or `PROT_EXEC` `mmap()` happens in writable `/tmp`.
- **Exit-code & artifact truth:** Update `worker.mjs` or CI/provider checks so non-zero compiler exit cannot be masked, and validate primary + secondary outputs (`.hex`/`.bin`/`.uf2`/`.elf`/`.map`) + SHA-256 before reporting `COMPLETED`.
- **Per-architecture container budgets:** AVR (`768 MiB` RAM / `64` PIDs / `128 MiB` `/tmp`); ESP32/ESP8266/RP2040 (`1024–1536 MiB` RAM / `96` PIDs / `192–256 MiB` `/tmp`).
- **Shared read-only core build cache:** Pre-warm core archives per FQBN at image build time or mount per-FQBN read-only precompiled core cache to cut ESP32 compile time.

### D. Distributed Build Queue, Persistence & Artifact Storage (Stages 7–8)
- Replace `globalThis` queue + `/tmp` disk-only artifacts with:
  - Durable Firestore/Redis job records (`builds/{buildId}` + lease/heartbeat fields for worker crash recovery).
  - Persistent user quotas & distributed rate limiting.
  - Upload validated firmware artifacts (including ESP32 `.bootloader.bin`, `.partitions.bin`, `.merged.bin`, and RP2040 `.uf2`) to Firebase Storage (`projects/{projectId}/firmware/{buildId}/{fileName}`) with signed/authenticated streaming + SHA-256 verification + TTL retention cleanup.

---

## 2. Milestone Implementation Plan (Dependencies & Test Gates)

| Milestone | Scope | Depends On | Frozen Ph 07–09 Approval Needed? | Exit Gate (Real Evidence Required) |
| :---: | :--- | :---: | :---: | :--- |
| **M0** *(Done locally)* | Deterministic `compiler-phase09.test.ts` on `fix/remediation-order-01-phase09-test` | — | **No** (test-only) | Push branch (blocked on user PAT/SSH) & pass `ci-verification.yml` + `next build` |
| **M1** | Fix ESP32 `esptool` `noexec` in `Dockerfile`, enforce CI output assertions, verify **Tier 1** targets (`Uno`, `Mega`, `Nano New`, `Nano Old`, `ESP32 Dev Module`, `DOIT ESP32 DevKit V1`) | M0 | Optional (`container-compiler.provider.ts` limits) | All 6 Tier 1 boards compile in `--network=none --read-only --tmpfs /tmp:rw,noexec` Docker + valid SHA-256 `.hex`/`.bin`/`.elf`/`.map` |
| **M2** | Worker manifest + fix `base-arduino.adapter.ts` `installedLibraries` trust bug + add `Adafruit GFX`, `Adafruit SSD1306`, `FastLED`, `DHT` + transitive resolver | M1 | **Yes** (Ph 09 `base-arduino.adapter.ts`, `library-manager.ts`) | Real Docker compile of all 10 representative libraries across Tier 1 boards |
| **M3** | Expand ESP32 core (`S2`, `S3`, `C3`, `C6`) + `ESP8266` (`NodeMCU 1.0`, `Wemos D1 Mini`) + `RP2040` (`Raspberry Pi Pico` `.uf2`) via Universal Core Manager & adapters | M1, M2 | **Yes** (Ph 09 adapters/types + `firestore.rules` / `TargetBoard`) | Real Docker compile of all 13 requested boards with verified `.hex`/`.bin`/`.uf2`/`.elf`/`.map` |
| **M4** | ESP32 `.bootloader`/`.partitions`/`.merged.bin` + RP2040 `.uf2` validation + Firebase Storage artifact persistence & retention | M1 | **Yes** (`artifact-manager.ts`, `build-store.ts`) | End-to-end artifact upload/download + SHA-256 tamper rejection + Storage Emulator rules pass |
| **M5** | Multi-worker / distributed build queue, Firestore job leasing, multi-user concurrency & abuse quotas, worker health & crash recovery | M2, M4 | **Yes** (`build-queue.ts`) | Concurrent multi-user stress tests + crash-recovery tests + cross-user `403` isolation |
| **M6** | Phase 08 live container terminal CI verification + Firebase Emulator CI + Hardware Designer board parity (`Mega 2560`, `ESP8266`, `ESP32-Sx/Cx`) | M3, M5 | **No** (CI + `features/hardware/`) | Full GitHub Actions release pipeline green across all suites & emulators |

---

## 3. Production Readiness Gate (Stage 10)

Ori V Studio's hardware backend **MUST remain `NOT PRODUCTION READY` (`C. RELEASE BLOCKED`)** until **all** of the following pass with real execution evidence:
1. All Tier 1 (and targeted Tier 2) boards compile inside hardened `--network=none --read-only --tmpfs /tmp:rw,noexec` containers with non-zero validated `.hex`/`.bin`/`.uf2`/`.elf`/`.map` artifacts and SHA-256 manifests.
2. Core & library resolution runs deterministically from pinned manifests without faking container library availability.
3. Multi-user isolation, distributed rate limits, concurrency queues, and artifact downloads pass automated and emulator-backed tests.
4. Both `ci-verification.yml` (including `next build`) and `compiler-worker-build.yml` pass in GitHub Actions with zero masked failures.

**Next Step:** Review this roadmap and explicitly approve **M0 push** (after updating GitHub token/SSH) and **M1** before any code changes begin.
