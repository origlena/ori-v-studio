# ORI V STUDIO — Stateless Cloud Compilation & Queue Architecture

**Last Updated:** December 16, 2026  
**Architectural Principle:** Stateless, disposable, container-isolated compilation only. Zero continuous hardware simulation on backend hosts.

---

## 1. Compilation Pipeline Data Flow

```mermaid
flowchart LR
  Editor["Monaco Editor Files"] --> API["POST /api/builds (CSRF + Auth + Ownership + Zod)"]
  API --> Queue["Build Queue & Governance (Per-User / Global / Arch Budgets)"]
  Queue --> Adapter["BaseArduinoCompilerAdapter + Trusted Manifest Check"]
  Adapter --> Isolation["ContainerCompilerIsolationProvider (Docker --network=none --read-only)"]
  Isolation --> Worker["workers/compile-worker/worker.mjs (arduino-cli + core cache)"]
  Worker --> Store["ArtifactManager + StorageAdapter (SHA-256 + Validation)"]
  Store --> Download["GET /api/builds/[id]/artifacts (Owner Auth + SHA-256 Re-verify)"]
  Download --> Browser["Browser Runtime Web Worker"]
```

---

## 2. Queue & Resource Governance (`server/compiler/queue/queue-adapter.ts`)

| Mechanism | Configuration / Enforcement |
| :--- | :--- |
| **Distributed Queue Adapter** | `ORIV_QUEUE_BACKEND=redis` activates `RedisQueueBackendAdapter` (requires `ORIV_REDIS_URL` or `REDIS_URL`; fails closed with `503 QUEUE_BACKEND_UNCONFIGURED` if missing). Default local mode uses `InMemoryQueueBackendAdapter`, which explicitly reports `distributed: false, persistent: false`. |
| **Measured Architecture Budgets** | `computeArchitectureResourceBudgets(totalRamBytes, cpuCores)`:<br>- **AVR**: measured peak ~280 MB RSS → 512 MB container cap, 1.0 CPU, 64 PIDs, 128 MB tmpfs, concurrency `min(4, cpuCores, floor(workerRam / 512MB))`.<br>- **ESP32**: measured peak ~780 MB RSS → 1024 MB container cap, 1.5 CPU, 96 PIDs, 192 MB tmpfs, concurrency `min(2, floor(cpuCores/2), floor(workerRam / 1024MB))`. |
| **Abuse & Rate Controls** | `MAX_USER_CONCURRENT_BUILDS = 1`, `MAX_USER_QUEUED_BUILDS = 3`, `MAX_QUEUED_BUILDS = 10`, `RATE_LIMIT_MAX_BUILDS = 12` per 5 minutes, idempotency deduplication (`10 min` TTL). |
| **Crash & Timeout Recovery** | `AVR_TIMEOUT_MS = 35s`, `ESP32_TIMEOUT_MS = 60s`, `STALE_JOB_TIMEOUT_MS = 120s`. `reconcileStaleBuildJobs()` marks orphaned active jobs `FAILED` (`WORKER_CRASH_RECOVERED`). |

---

## 3. Compiler Cache & Trusted Library Manifest

- **Versioned Cache Keys** (`server/compiler/cache/compiler-cache.ts`): `computeCompilerCacheKeys()` generates SHA-256 `coreArchiveKey` (`schemaVersion | platformId | coreVersion | arduinoCliVersion | fqbn | optimization | buildFlags`) and `buildCacheKey` (`coreArchiveKey | libs | sourceDigest`).
- **Worker Core Cache** (`workers/compile-worker/worker.mjs`): Passes isolated `--build-cache-path` keyed by `${fqbn}_${optimization}` inside ephemeral tmpfs so incompatible board/flag outputs are never reused.
- **Trusted Image Manifest** (`workers/compile-worker/Dockerfile` & `readTrustedCompilerManifest()`): Docker build writes `/opt/oriv-toolchain/manifest.json` from `arduino-cli lib list --format json`. `BaseArduinoCompilerAdapter` validates libraries against `readTrustedCompilerManifest()` / `TRUSTED_COMPILER_IMAGE_LIBRARIES`—never trusting user-supplied library lists.

---

## 4. Artifact Storage Abstraction (`server/compiler/artifacts/`)

- **`LocalTempArtifactStorage`**: Default dev storage under `/tmp/oriv-artifacts/<buildId>/` with symlink rejection, 8 MB per-file cap, 16 MB per-build cap, and 6-hour expiration pruning.
- **`CloudObjectArtifactStorage`**: Production boundary enabled by `ORIV_ARTIFACT_STORAGE_MODE=cloud` + `ORIV_ARTIFACT_BUCKET`; fails closed unless configured.
- **Preserved Outputs**:
  - AVR: `firmware.hex` (primary), `firmware.elf`, `firmware.map`, `build-report.json`.
  - Classic ESP32: `firmware.bin` (primary), `bootloader.bin`, `partitions.bin` (`0xAA 0x50` magic check), `merged.bin`, `firmware.elf`, `firmware.map`, `build-report.json`.

---

## 5. Environment Variables

| Variable | Purpose | Default |
| :--- | :--- | :--- |
| `ORIV_COMPILER_ISOLATION_MODE` | `disabled` \| `container` \| `local-isolated` | `disabled` (fail-closed) |
| `ORIV_COMPILER_CONTAINER_RUNTIME` | `docker` \| `podman` | `docker` |
| `ORIV_COMPILER_WORKER_IMAGE` | Hardened OCI worker image tag | `oriv-compile-worker:latest` |
| `ORIV_QUEUE_BACKEND` | `in-memory` \| `redis` | `in-memory` |
| `ORIV_REDIS_URL` / `REDIS_URL` | Redis endpoint when `ORIV_QUEUE_BACKEND=redis` | unset |
| `ORIV_ARTIFACT_STORAGE_MODE` | `local-temp` \| `cloud` | `local-temp` |
| `ORIV_ARTIFACT_BUCKET` | Cloud object storage bucket when `cloud` | unset |
