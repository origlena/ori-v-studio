# ORI V STUDIO — Security Verification Report

**Last Updated:** December 16, 2026

---

## 1. Compiler & Backend Security Controls Verified

| Security Domain | Enforcement | Verified Test Evidence |
| :--- | :--- | :--- |
| **Fail-Closed Isolation** | Default `DisabledCompilerIsolationProvider` returns `503 COMPILER_ISOLATION_UNAVAILABLE`; unsandboxed `shell: false` execution forbidden. | `features/compiler/compiler-phase09.test.ts` |
| **Docker Sandbox Hardening** | `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--memory`, `--memory-swap`, `--cpus`, `--pids-limit`, `--tmpfs /tmp:rw,noexec,nosuid`, `USER orivbuilder`. | `workers/compile-worker/Dockerfile`, `container-compiler.provider.ts`, `compiler-worker-build.yml` |
| **Trusted Library Manifest** | `BaseArduinoCompilerAdapter` validates dependencies against `readTrustedCompilerManifest()` (`/opt/oriv-toolchain/manifest.json` baked at Docker build time), never trusting user-supplied library arrays. Arbitrary URLs/git repos blocked. | `src/runtime/tests/compiler-queue-storage.test.ts`, `compiler-phase09.test.ts` |
| **Multi-User Isolation & CSRF** | Cross-user access to status, SSE stream, artifacts, and cancellation returns `403`. Cross-origin mutations return `403 CSRF_REJECTED`. Unauthenticated requests return `401`. | `features/compiler/compiler-backend-security.test.ts` |
| **Queue & Rate Abuse Governance** | `MAX_USER_CONCURRENT_BUILDS=1`, `MAX_USER_QUEUED_BUILDS=3`, `MAX_QUEUED_BUILDS=10`, `RATE_LIMIT_MAX_BUILDS=12 / 5m`. Redis mode fails closed (`503 QUEUE_BACKEND_UNCONFIGURED`) if `ORIV_REDIS_URL` is missing. | `compiler-backend-security.test.ts`, `compiler-queue-storage.test.ts` |
| **Artifact Integrity & Traversal** | Path traversal & symlink rejection (`lstat`), binary header validation (Intel HEX checksums, ELF magic, ESP32 `0xE9`/`0xAA50`), SHA-256 verified on storage & download. | `compiler-phase09.test.ts`, `compiler-queue-storage.test.ts` |
| **Firebase Production Hold** | Zero automatic Firebase rules/index/hosting deployments. Named DB/bucket pinning preserved (31 collections / 35 indexes). | `server/security/firebase-remediation-sprint01.test.ts` |

---

## 2. Browser Runtime Security Controls Verified

| Control | Enforcement | Verified Test Evidence |
| :--- | :--- | :--- |
| **Firmware Size Cap** | Rejects firmware binaries > 4 MB before loading into emulator flash. | `src/runtime/tests/runtime-engine.test.ts` |
| **Strict Binary Parsing** | Rejects malformed Intel HEX checksums, missing EOF records, non-RP2040 UF2 family IDs, and invalid ELF/BIN vector tables. | `avr-hardware.test.ts`, `rp2040-hardware.test.ts`, `runtime-engine.test.ts` |
| **Watchdog & Bounded Queues** | Worker command queue capped (`128`), serial TX batched (`512 B`), cycle watchdog halts runaway loops (`WATCHDOG_TRIPPED`). | `runtime-engine.test.ts`, `runtime.worker.ts` |
| **Cross-Instance Isolation** | Separate `RuntimeEngine` / Worker instances isolate flash, SRAM, GPIO, and UART state with zero cross-contamination. | `runtime-engine.test.ts` |
