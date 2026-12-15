# ORI V STUDIO — Firmware Build Security Model (Phase 09)

**Version:** 2.0.0 (Phase 09)  
**Date:** December 15, 2026

---

## 1. Threat Model & Mitigations

| Threat | Phase 09 Mitigation | Verification |
| :--- | :--- | :--- |
| **Untrusted C/C++ compiler execution on web host** | Fail-closed `DisabledCompilerIsolationProvider` default; `ContainerCompilerIsolationProvider` (`--network=none`, `--read-only`, `--cap-drop=ALL`, `--pids-limit`, `--memory`); `LocalIsolatedWorkerProvider` requires verified `bwrap`/`nsjail`. Cosmetic `ORIV_DOCKER_WORKER` removed. | Tested (`compiler-phase09.test.ts`) |
| **Command / flag injection** | Strict Zod schemas, exact FQBN regex allowlist, explicit allowlisted build flags (`-Os`, `-O2`, `-Og`, `-Wall`, `-Wextra`, `-fno-exceptions`), `shell: false` array arguments. | Tested (`compiler-engine.test.ts`, `compiler-phase09.test.ts`) |
| **Source path traversal & `#include` file disclosure** | `SAFE_SOURCE_PATH_REGEX`, `FORBIDDEN_INCLUDE_RE` blocking `/etc/`, `/proc/`, `../`, absolute paths, plus `path.resolve` confinement and `lstat` symlink checks. | Tested |
| **Arbitrary library / supply-chain download** | Curated version-pinned allowlist (`CURATED_ARDUINO_LIBRARIES`) with provenance metadata; arbitrary URLs (`http://`, `https://`, `.git`) rejected at both Zod schema and `resolveProjectLibraries`; worker runs with `--network=none`. | Tested |
| **Artifact symlink escape & tampering** | `lstat` rejects symlinks during both storage ingestion (`storeBuildArtifacts`) and download (`readVerifiedBuildArtifact`); SHA-256 is computed on store and **re-verified on every download** (`409 INTEGRITY_MISMATCH` on mismatch). | Tested |
| **Unauthenticated environment / target enumeration** | `GET /api/builds` and `GET /api/builds/targets` require authentication (or confined Demo Mode session), emit `Cache-Control: private, no-store`, and scope queue counts to caller UID. | Tested |
| **Cross-user / archived project compilation** | `resolveBuildCallerStrict` enables Phase 01 rate limiting and verifies `ACTIVE` account status; `verifyProjectOwnershipForBuild` verifies `ownerUid`/`ownerId`, `ACTIVE` project status, owning workspace status, and fails closed in production if Admin DB is absent. | Tested |
| **Cross-origin request forgery (CSRF)** | `isSameOriginMutation(req)` enforced on `POST /api/builds` and `POST /api/builds/[id]/cancel`. | Tested |
| **DoS / queue flooding / zombie processes** | Global concurrency (2), per-user concurrency (1), global queue (10), per-user queue (3), rate limit (12/5 min), idempotency/duplicate suppression, output byte/line caps (256 KB / 1,000 lines), detached process-group `SIGTERM`/`SIGKILL` + `docker rm -f`, stale job crash recovery. | Tested |
| **Secret & host path leakage** | Scrubbed worker env (no Firebase/Gemini/session vars); `sanitizeCompilerPath` and `sanitizeCompilerLogLine` strip `/tmp/oriv-build-*`, `/work-out/`, and `/opt/oriv-toolchain/`. | Tested |
