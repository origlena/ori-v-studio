# ORI V STUDIO — Phase 10 Independent Security & Code Review (Pre-Commit Release Gate)

**Review Date:** December 16, 2026  
**Branch:** `feat/client-hardware-runtime`  
**Verified Baseline Commit:** `48743f1bc7b27870425868be80786a2d35513c0e`  
**Reviewer Role:** Independent Principal Security Engineer, Distributed Systems Architect & Senior Code Reviewer  
**Reviewed Verification Report:** [`PHASE_10_RELEASE_VERIFICATION.md`](./PHASE_10_RELEASE_VERIFICATION.md)

---

## Final Pre-Commit Decision: **A. READY FOR INDEPENDENT RE-REVIEW** (Post-Remediation Update)

> **Remediation Sprint Update (December 16, 2026):** All **2 HIGH**, **7 MEDIUM**, and **5 LOW** findings identified in the initial `C. BLOCKED` gate have been remediated with regression tests in `features/compiler/compiler-phase10.test.ts`, real-Redis CI service integration in `.github/workflows/production-release-gate.yml`, pinned Docker Hub image digests, and aligned `bwrap` vs dedicated Docker worker-host deployment manifests. Note: `ORIV_LIVE_REDIS_URL` execution, Docker image builds, Trivy scans, and live cloud bucket operations still require Linux CI / external provisioning because `docker` and `redis-server` binaries are not installed on this Android Termux host.

### Initial Pre-Remediation Decision (Archived for Audit Trail): C. BLOCKED — FIXES REQUIRED

Phase 10 delivers a well-structured architecture—zero-dependency RESP2 client, atomic Lua enqueue/claim/cancel scripts, S3 SigV4 & GCS V4 artifact storage, dedicated worker daemon, stateless SSE `Last-Event-ID` replay, fail-closed defaults, structured log redaction, health probes, and strong preservation of Phase 07–09 & Firebase invariants.

However, independent inspection identified **2 HIGH** defects (most critically, a real-Redis `cjson` empty-array serialization bug in Lua `CLAIM`/`CANCEL` scripts that was masked by `Resp2TestServer` using JS `JSON`, and a `docker-compose.production.yml` worker runtime mismatch) plus **6 MEDIUM** concurrency/protocol/CI-hardening issues that should be corrected before committing.

---

## 1. Git & Change Review

- **Working Tree Scope:**
  - **Modified (14):** `.env.example`, `app/api/builds/[id]/artifacts/route.ts`, `app/api/builds/[id]/stream/route.ts`, `docs/PHASE_STATUS.md`, `docs/audits/REMAINING_PRODUCTION_BLOCKERS.md`, `server/compiler/artifacts/artifact-manager.ts`, `server/compiler/artifacts/storage-adapter.ts`, `server/compiler/build-queue.ts`, `server/compiler/core/event-bus.ts`, `server/compiler/execution/container-compiler.provider.ts`, `server/compiler/queue/queue-adapter.ts`, `tsconfig.tsbuildinfo`, `workers/compile-worker/Dockerfile`, `workers/compile-worker/worker.mjs`.
  - **Untracked (29):** `.github/workflows/production-release-gate.yml`, `app/api/health/{live,ready,metrics}/route.ts`, `deploy/{Dockerfile.app,Dockerfile.worker-agent,docker-compose.production.yml,worker-host.env.example}`, `docs/architecture/{CLOUD_ARTIFACT_STORAGE,DISTRIBUTED_QUEUE_ARCHITECTURE,PRODUCTION_INFRASTRUCTURE_ARCHITECTURE}.md`, `docs/audits/{PHASE_10_PERFORMANCE_REPORT,PHASE_10_RELEASE_VERIFICATION,PHASE_10_SECURITY_AUDIT}.md`, `docs/runbooks/{ARTIFACT_STORAGE_RECOVERY,PRODUCTION_ROLLBACK,REDIS_RECOVERY,WORKER_OPERATIONS}.md`, `features/compiler/compiler-phase10.test.ts`, `features/compiler/helpers/{resp2-test-server,s3-test-server}.ts`, `scripts/validate-deployment-config.ts`, `server/compiler/queue/{redis-client,redis-queue-engine}.ts`, `server/compiler/worker/compiler-worker-daemon.ts`, `server/config/deployment-validator.ts`, `server/observability/{logger,metrics}.ts`, `workers/compile-worker/daemon.ts`.
- **Accidental Changes Check:**
  - `package.json`, `package-lock.json`: **PASS** (zero diff).
  - `server/editor/`, `server/terminal/`, `src/runtime/`, `lib/firebase/`: **PASS** (zero diff).
  - `firestore.rules`, `storage.rules`, `firestore.indexes.json`, `firebase.json`, `.firebaserc`: **PASS** (zero diff).
- **Finding [LOW-01] — Minor `git diff --check` & build-cache noise:**
  - **Files:** `.env.example:112`, `docs/PHASE_STATUS.md:3`, `tsconfig.tsbuildinfo`
  - **Explanation:** `git diff --check` exited with code `2` due to a trailing blank line in `.env.example` and trailing whitespace on `docs/PHASE_STATUS.md:3`. Tracked `tsconfig.tsbuildinfo` is also dirty from `tsc --noEmit`.
  - **Recommended Correction:** Trim whitespace in `.env.example` and `docs/PHASE_STATUS.md`, and exclude or restore `tsconfig.tsbuildinfo` before committing.

---

## 2. Redis Client & Distributed Queue Security / Concurrency Review

### Passing Controls (`PASS`)
- **RESP2 Binary Framing & ACL Auth (`server/compiler/queue/redis-client.ts` `encodeRespCommand`, `tryParseRespFrame`, `connect`):** Binary-safe `Buffer` byte-length framing, supports `AUTH username password` (ACL) and `AUTH password`, `SELECT db`, `rediss://` TLS with `servername` SNI, `rejectUnauthorized` defaulting to `true`, and optional `ORIV_REDIS_TLS_CA_PATH`.
- **Atomic Enqueue & Rate/Backpressure Governance (`server/compiler/queue/redis-queue-engine.ts` `LUA_ENQUEUE_SCRIPT`):** Single-threaded enforcement of idempotency key, active fingerprint deduplication, sliding-window rate limits, global pending cap (`10`), and per-user queued cap (`3`).
- **Lease-Based Concurrency Counting (`LUA_CLAIM_SCRIPT`):** Derives global, per-user, and per-architecture active counts directly from `{prefix}:active:leases` hash, preventing counter drift across worker crashes.
- **Artifact-Before-Complete Invariant (`finalizeJob`):** Refuses `COMPLETED` if `artifacts.length === 0`, converting to `FAILED` (`ARTIFACT_VERIFICATION_REQUIRED`).

### Findings

#### [HIGH-01] Real-Redis `cjson` Empty-Array Serialization Corruption (`{}` instead of `[]`)
- **File & Function:** `server/compiler/queue/redis-queue-engine.ts` — `LUA_CLAIM_SCRIPT` (lines 235–256) and `LUA_CANCEL_SCRIPT` (lines 316–342).
- **Technical Explanation:** In Redis Lua 5.1, `cjson.decode('{"artifacts":[],"diagnostics":[],"libraries":[]}')` decodes JSON empty arrays `[]` into empty Lua tables `{}`. When `cjson.encode(job)` re-encodes the table, empty Lua tables serialize as JSON **objects** (`{}`) rather than JSON arrays (`[]`).
- **Reproduction / Evidence:** Submit any build with `diagnostics: []`, `artifacts: []`, `libraries: []` against a real Redis/Valkey server; `LUA_CLAIM_SCRIPT` writes `{"artifacts":{},...}` back to `{prefix}:job:{buildId}`. `Resp2TestServer` masked this because `executeEval()` uses JS `JSON.parse`/`JSON.stringify`.
- **Security / Reliability Impact:** Calling `job.artifacts.find(...)`, `job.artifacts.length`, or `job.diagnostics.filter(...)` in API routes or UI after a real-Redis `CLAIM` or `CANCEL` fails with `TypeError` or breaks manifest checks.
- **Minimal Recommended Correction:** Normalize array fields after `cjson.decode` (e.g., set `cjson.encode_empty_table_as_object(false)` or preserve empty array metatables `cjson.empty_array` on `diagnostics`, `artifacts`, `libraries`, `logs`, `resolvedLibraries` before `cjson.encode(job)`), OR store mutable lifecycle/status fields in a Redis Hash (`job:{id}:state`) separate from the immutable JSON arrays!

#### [MEDIUM-01] Pipelined RESP2 Desynchronization on Command Timeout
- **File & Function:** `server/compiler/queue/redis-client.ts` — `RedisRespClient.sendRawCommand` (lines 319–325).
- **Technical Explanation:** When a command timer fires, `sendRawCommand` splices only that entry out of `this.pending` without closing/resetting the TCP socket. If the Redis server subsequently sends the delayed reply on that socket, `handleData()` shifts the *next* in-flight `PendingRequest` and resolves it with the timed-out command's reply.
- **Reproduction / Evidence:** Issue two pipelined commands `A` and `B` where `A` exceeds `commandTimeoutMs`; `A`'s entry is removed at `t=timeout`, then `A`'s late wire response resolves `B`.
- **Security / Reliability Impact:** Cross-command reply corruption on slow/congested Redis links (e.g., `getJob` receiving another request's string or integer).
- **Minimal Recommended Correction:** On command timeout, destroy the socket (`this.socket.destroy()`) and call `this.failAllPending(...)` so the next `command()` establishes a clean, synchronized TCP/TLS connection.

#### [MEDIUM-02] `RedisRespSubscriber` Auth Verification, Reconnect & Multi-Tab Unsubscribe
- **File & Function:** `server/compiler/queue/redis-client.ts` — `RedisRespSubscriber.ensureConnected` (lines 570–576), `subscribe`/`unsubscribe` (lines 615–637); `server/compiler/queue/redis-queue-engine.ts` — `subscribeToBuildEvents` (lines 1036–1055).
- **Technical Explanation:**
  1. `ensureConnected()` writes `AUTH` and `SELECT` via `sock.write(...)` without awaiting `+OK` verification; bad credentials silently fail on subsequent `SUBSCRIBE`.
  2. `sock.on('close')` clears `this.socket` without re-subscribing existing `this.handlers` channels.
  3. `unsubscribe(channel)` executes `this.handlers.delete(channel)` and sends `UNSUBSCRIBE` even if other local SSE tabs on the same app instance still hold active listeners on that `buildId` channel.
- **Security / Reliability Impact:** Closing one browser tab terminates live SSE updates for a second tab watching the same build on the same app replica; transient Redis restarts silently break worker cancellation subscriptions.
- **Minimal Recommended Correction:** Await `AUTH`/`SELECT` replies before resolving `ensureConnected()`, remove only the specific `handler` callback on unsubscribe (`set.delete(handler)` and `UNSUBSCRIBE` only when `set.size === 0`), and re-subscribe `this.handlers.keys()` on reconnect.

#### [MEDIUM-03] Non-Atomic Race Windows in `finalizeJob`, `updateJobStage`, and `reconcileStaleJobs`
- **File & Function:** `server/compiler/queue/redis-queue-engine.ts` — `updateJobStage` (lines 645–656), `finalizeJob` (lines 676–768), `reconcileStaleJobs` (lines 881–985).
- **Technical Explanation:**
  1. `finalizeJob` runs `releaseLease()` -> `getJob()` -> async `set`/`pushDeadLetter` -> `saveJob()`. A concurrent `cancelJob()` between `getJob()` (line 685) and `saveJob()` (line 768) is overwritten by `saveJob()`. Furthermore, `finalizeJob` does not check whether `workerId` still owns the lease before finalizing—a GC-paused zombie worker whose lease already expired and was recovered by `reconcileStaleJobs()` can overwrite the recovered/re-queued job state.
  2. `updateJobStage` uses non-atomic `getJob` + `saveJob`, which can similarly overwrite a concurrent `CANCELLED` transition.
  3. `reconcileStaleJobs` calls `await client.hdel(..., buildId)` (line 905) without checking its return count (`1` vs `0`); two instances/workers reconciling concurrently can both read the expired lease via `HGETALL` and both re-queue or duplicate DLQ entries.
- **Security / Reliability Impact:** State regression (`CANCELLED` -> `COMPLETED`), duplicate job execution, or duplicate DLQ records under high concurrency or worker pause/recovery races.
- **Minimal Recommended Correction:** Replace `updateJobStage` and `finalizeJob` check-and-write with atomic Lua `EVAL` scripts (checking `!isTerminal` and verifying lease ownership before terminal transition), and in `reconcileStaleJobs` check `if ((await client.hdel(...)) !== 1) continue;` (or perform lease reclamation in Lua).

#### [LOW-02] Bulk Frame Validation & Buffer Bounds in RESP2 Parser
- **File & Function:** `server/compiler/queue/redis-client.ts` — `tryParseRespFrame` (lines 100–112), `handleData` (line 287).
- **Technical Explanation:** `tryParseRespFrame` does not assert trailing `\r\n` at `buffer[nextPos + len..nextPos + len + 1]` and has no max bulk-string/buffer size cap.
- **Minimal Recommended Correction:** Enforce a `MAX_BULK_BYTES` bound (e.g. `32 MiB`) and verify `\r\n` terminator on bulk strings.

---

## 3. S3 / Cloud Object Storage Security Review

### Passing Controls (`PASS`)
- **SigV4 Canonical Request & Key Derivation (`server/compiler/artifacts/storage-adapter.ts` `buildS3ObjectUrlAndHeaders`, `createS3PresignedGetUrl`):** Correct RFC 3986 URI encoding (`encodeRfc3986`), sorted lowercase canonical headers, `AWS4-HMAC-SHA256` 4-step key derivation (`date` -> `region` -> `s3` -> `aws4_request`), `x-amz-content-sha256` payload hash, and `Cache-Control: private, no-store, max-age=0`.
- **Presigned URL Expiration & Headers (`createS3PresignedGetUrl`, `createGcsV4SignedGetUrl`):** Strictly clamps `X-Amz-Expires` / `X-Goog-Expires` to `[30, 300]` seconds and binds `response-content-disposition=attachment; filename="..."` + `response-content-type`.
- **Object Key Confinement & Path Traversal Prevention (`validateBuildAndFile`, `getObjectKey`):** Enforces `SAFE_BUILD_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/` and `SAFE_FILE_NAME_RE = /^[a-zA-Z0-9._-]{1,96}$/` (rejecting `..`, `/`, control chars) and confines every key to `{prefix}/{buildId}/{fileName}`.
- **Integrity, Ownership & Rollback:** `GET /api/builds/[id]/artifacts` checks caller auth + `job.userId === caller.uid`; `storeBuildArtifacts` validates binary magic/checksums and rolls back partial uploads via `deleteBuildObjects` on failure; `readVerifiedBuildArtifact` enforces SHA-256 verification (`409 INTEGRITY_MISMATCH`).
- **Real Provider Caveat:** Compatibility with `S3TestServer` does not guarantee behavior against every cloud S3 quirk (e.g., AWS STS session tokens `x-amz-security-token`, virtual-host bucket DNS rules, or GCS XML/JSON error variants), which remains `NOT VERIFIED` without live cloud credentials.

### Findings

#### [MEDIUM-04] GCS Cloud Storage Provider Incomplete for Metadata, Rollback & Pruning
- **File & Function:** `server/compiler/artifacts/storage-adapter.ts` — `CloudObjectArtifactStorage.probeReadiness` (lines 539–550), `getObjectMetadata` (lines 723–752), `deleteBuildObjects` (lines 791–825), `pruneExpiredBuilds` (lines 827–861).
- **Technical Explanation:** When `ORIV_ARTIFACT_CLOUD_PROVIDER=gcs`:
  - `getObjectMetadata()` returns `null`, causing `getVerifiedArtifactSignedUrl()` (`?signedUrl=1`) to return `404 NOT_FOUND`.
  - `deleteBuildObjects()` and `pruneExpiredBuilds()` only execute `if (this.provider === 's3')`, leaving interrupted-upload rollback and retention cleanup unimplemented for GCS.
  - `probeReadiness({ checkConnectivity: true })` does not verify GCS OAuth token exchange or bucket access.
- **Minimal Recommended Correction:** Implement GCS JSON API `GET .../o/{key}` metadata, `GET .../o?prefix=...` listing + `DELETE` in `getObjectMetadata`/`deleteBuildObjects`/`pruneExpiredBuilds`, and a bucket metadata check in `probeReadiness` (or explicitly fail closed on unsupported GCS operations until implemented).

#### [MEDIUM-05] S3 `ListObjectsV2` Missing Pagination (`ContinuationToken`)
- **File & Function:** `server/compiler/artifacts/storage-adapter.ts` — `CloudObjectArtifactStorage.pruneExpiredBuilds` (lines 827–861) and `deleteBuildObjects` (lines 791–825).
- **Technical Explanation:** `ListObjectsV2` returns at most `1000` keys per response. Buckets with `>1000` retained firmware artifacts will silently stop pruning expired builds after the first page.
- **Minimal Recommended Correction:** Loop while `<IsTruncated>true</IsTruncated>` using `<NextContinuationToken>` as `continuation-token`.

#### [LOW-03] Production S3 Endpoint TLS & Bucket Name Not Validated
- **File & Function:** `server/compiler/artifacts/storage-adapter.ts` (`CloudObjectArtifactStorage` constructor), `server/config/deployment-validator.ts` (lines 80–99).
- **Technical Explanation:** `ORIV_ARTIFACT_ENDPOINT` accepts `http://` in `NODE_ENV=production` without warning/error, and `ORIV_ARTIFACT_BUCKET` is not validated against safe bucket characters (`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`).
- **Minimal Recommended Correction:** Validate `ORIV_ARTIFACT_BUCKET` syntax in `CloudObjectArtifactStorage` and warn/fail in `validateProductionDeploymentConfig` if `ORIV_ARTIFACT_ENDPOINT` is non-HTTPS in strict production.

---

## 4. Worker Isolation Review

### Passing Controls (`PASS`)
- **Zero Docker Socket on Web Tier (`deploy/Dockerfile.app`, `deploy/docker-compose.production.yml`):** Web containers have no Docker binary, no `/var/run/docker.sock` mount, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges: true`, non-root `orivapp` user.
- **No Host Execution Fallback (`isolation-provider.ts`, `build-queue.ts`):** `resolveDefaultCompilerIsolationProvider()` still defaults to `DisabledCompilerIsolationProvider` (`503 COMPILER_ISOLATION_UNAVAILABLE`). In `ORIV_COMPILER_ISOLATION_MODE=distributed-worker`, `enqueueBuildJob()` checks active Redis worker heartbeats with `manifestVerified === true` and never calls `drainQueue()` locally.
- **Container Hardening (`ContainerCompilerIsolationProvider`, `workers/compile-worker/Dockerfile`, `worker.mjs`):** Enforces `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, architecture-calibrated `--memory`/`--memory-swap`/`--cpus`/`--pids-limit`/`--tmpfs`, non-root `orivbuilder`, `ORIV_COMPILER_WORKER_DIGEST` verification, `oriv-build-*` orphan container cleanup, process-group `SIGTERM`->`SIGKILL`, `--healthcheck` startup check, and `16 MiB` total output artifact guard.

### Findings

#### [HIGH-02] `docker-compose.production.yml` `compile-worker` Runtime Mismatch
- **File & Function:** `deploy/docker-compose.production.yml` (lines 135–179) and `deploy/Dockerfile.worker-agent` (lines 15–43).
- **Technical Explanation:** `docker-compose.production.yml` configures `compile-worker` (built from `deploy/Dockerfile.worker-agent`) with `ORIV_COMPILER_ISOLATION_MODE: container` and `ORIV_COMPILER_CONTAINER_RUNTIME: docker`, but `Dockerfile.worker-agent` installs `bubblewrap` (`bwrap`) and does **not** install `docker` CLI, nor does the compose service mount a Docker socket or toolchain. Additionally, `ENTRYPOINT ["npx", "tsx", ...]` relies on `npx` cache behavior under unprivileged user `orivworker`.
- **Security / Reliability Impact:** `CompilerWorkerDaemon.start()` will immediately fail `checkReadiness()` (`docker` unavailable) in the provided compose stack.
- **Minimal Recommended Correction:** Align `deploy/docker-compose.production.yml` and `deploy/Dockerfile.worker-agent` cleanly (e.g., either document `compile-worker` as running on a dedicated worker host with Docker socket + UID-matched writable `/tmp` exchange dir, or switch `Dockerfile.worker-agent` entrypoint to `node_modules/.bin/tsx` and configure `bwrap` + read-only toolchain mount for compose-only smoke tests).

#### [MEDIUM-06] Worker Graceful Shutdown Marks Interrupted User Builds `CANCELLED`
- **File & Function:** `server/compiler/worker/compiler-worker-daemon.ts` — `executeClaimedJob` (lines 426–430) & `shutdown` (lines 469–471).
- **Technical Explanation:** During rolling worker deployment (`SIGTERM`), `shutdown()` calls `controller.abort()` on active jobs. `adapter.compile()` returns `lifecycleState: 'CANCELLED'`, and `finalizeJob()` receives `retryableFailure: retryableFailure && !this.shuttingDown` (`false`), permanently marking an interrupted build as user-`CANCELLED` instead of re-queueing it for another worker.
- **Minimal Recommended Correction:** Track a `shuttingDownAbort` flag per worker so jobs aborted solely by worker `SIGTERM` (not user `cancel`) are re-queued (`retryableFailure: true`) if `attempts < maxAttempts`.

#### [LOW-04] `CompilerWorkerDaemon` Env Propagation & Enqueue Log Preservation
- **File & Function:** `server/compiler/worker/compiler-worker-daemon.ts` — `checkReadiness` (line 113) & `executeClaimedJob` (line 404).
- **Technical Explanation:** `checkReadiness()` calls `getActiveArtifactStorageAdapter()` (which reads global `process.env` rather than `this.env`), and `job.logs = result.logs` overwrites the initial `[queue] Enqueued build ...` log entry.
- **Minimal Recommended Correction:** Pass `resolveArtifactStorageAdapter(this.env)` (and pass it to `adapter.compile` / `storeBuildArtifacts`) and preserve `job.logs[0]` prefix.

---

## 5. Multi-Instance Correctness

- **Verified Cross-Instance Paths (`PASS`):**
  - Build submission (`enqueueBuildJob`), status lookup (`getBuildJobById`), history (`listUserBuildHistory`), artifact manifest/download (`GET /api/builds/[id]/artifacts`), distributed cancellation (`cancelBuildJob` -> `{prefix}:cancel` Pub/Sub + `{prefix}:cancel:{id}`), and SSE replay (`{prefix}:seq:{id}` `INCR` + `{prefix}:events:{id}` ZSET + `Last-Event-ID` / `afterSeq`) all coordinate via Redis + Cloud Object Storage without relying on process-local `Map`s when `ORIV_QUEUE_BACKEND=redis` and `ORIV_ARTIFACT_STORAGE_MODE=cloud`.
- **Remaining Process-Local State (`PASS` / Documented Boundaries):**
  - `server/observability/metrics.ts`: `metricsCollector` counters/histograms are per-instance (standard for Prometheus scraping per replica; queue depth/active/DLQ gauges come from Redis).
  - `server/compiler/build-queue.ts:550`: `getCompilerEnvironmentStatus(userId)` returns `queuedJobs = 0` when `isDistributedRedisMode()` and `userId` is set (minor telemetry gap; `zcard` on `{prefix}:userqueued:${userId}` fixes this).
  - `server/editor/buffer.service.ts`: Intentionally process-local per Phase 07 contract (`server/editor/deployment-guardrail.service.ts`), properly preserved and documented.
- **Note:** Concurrency race findings **[HIGH-01]** and **[MEDIUM-03]** above directly impact multi-instance correctness on real Redis and must be fixed.

---

## 6. Observability & Health Security

- **Structured Logging & Redaction (`PASS` — `server/observability/logger.ts`):** JSON logs with `instanceId`, `correlationId`, `buildId`, `workerId`, SHA-256 `userHash` (instead of raw UID), and regex/key redaction for `token`, `secret`, `password`, `privateKey`, `authorization`, `cookie`, `files`, PEM blocks, Bearer headers, URL userinfo, and SigV4/GCS signatures.
- **Metrics Authorization (`PASS` — `app/api/health/metrics/route.ts`):** Requires constant-time `crypto.timingSafeEqual` match against `ORIV_METRICS_TOKEN` or verified `ADMIN`/`SUPER_ADMIN` Firebase session (`401` otherwise).
- **Liveness (`PASS` — `app/api/health/live/route.ts`):** Returns non-sensitive status, `instanceId`, `uptimeSeconds`, `timestamp`.
- **Finding [LOW-05] — Unauthenticated `/api/health/ready` Infrastructure Metadata:**
  - **File & Function:** `app/api/health/ready/route.ts` (lines 72–106).
  - **Explanation:** Unauthenticated `GET /api/health/ready` returns `checks.storage.reason` (includes `ORIV_ARTIFACT_BUCKET` name), `checks.queue.reason` (includes Redis `host:port`), and `checks.config.errors/warnings` (names missing env vars). Zero credentials are leaked, but internal topology names are exposed if `/api/health/ready` is reachable from the public internet.
  - **Minimal Recommended Correction:** Return coarse status/booleans on public unauthenticated probes and gate verbose `reason`/`config` diagnostics behind `ORIV_METRICS_TOKEN` or ingress ACLs.

---

## 7. Deployment Configuration & CI/CD Review

- **Positive Controls (`PASS`):**
  - `.github/workflows/production-release-gate.yml`: Enforces explicit `workflow_dispatch`, `environment: staging` / `environment: production` approval gates (never auto-deploys on CI push), immutable `sha-${{ github.sha }}` image tags, worker `--healthcheck`, and explicit `rollback-production` validation requiring `target_image_tag`.
  - `scripts/validate-deployment-config.ts` & `server/config/deployment-validator.ts`: Fail closed on missing Redis/Cloud Storage/Worker config, reject `ORIV_ALLOW_TEST_PROVIDERS=1` in production, and preserve Firebase ON HOLD status.
- **Findings:**
  - **[HIGH-02]** `docker-compose.production.yml` `compile-worker` mismatch (detailed in Section 4).
  - **[MEDIUM-07] Non-Blocking Trivy Scan & Floating Base/Compose Tags:**
    - **Files:** `.github/workflows/production-release-gate.yml` (lines 105, 115), `deploy/Dockerfile.app:10`, `deploy/Dockerfile.worker-agent:7`, `workers/compile-worker/Dockerfile:15`, `deploy/docker-compose.production.yml:13,44,142`.
    - **Explanation:** `trivy-action` uses `exit-code: '0'` (ignores `CRITICAL` CVEs), `Dockerfile*` use floating `FROM node:22-bookworm-slim` without `@sha256:...` digest, and `docker-compose.production.yml` uses `redis:7.4-alpine` and defaults `ORIV_IMAGE_TAG:-latest` / `ORIV_COMPILER_WORKER_IMAGE:-oriv-compile-worker:latest`.
    - **Minimal Recommended Correction:** Pin base images by digest (`@sha256:...`), remove `:latest` default in production compose (`:?Set ORIV_IMAGE_TAG`), and set Trivy `exit-code: '1'` for unignored `CRITICAL` vulnerabilities before promotion.

---

## 8. Test Integrity & Classification

Observed execution on this host (command exit code `0`, `21.4s` / `16.7s` runtime):
- `npx tsc --noEmit`: **PASS (0 errors)**
- `npm run lint`: **PASS (0 errors, 1 pre-existing warning in `storage.rules:107`)**
- `npx eslint firestore.rules storage.rules`: **PASS (0 errors, 1 pre-existing warning)**
- `NODE_ENV=test npx tsx --test ...` (34 test files): **180 tests — 179 PASS, 0 FAIL, 1 SKIPPED** (`LIVE AVR INTEGRATION` honestly skipped due to absent host `docker` and `/opt/oriv-toolchain`).

Honest separation of Phase 10 test evidence (`features/compiler/compiler-phase10.test.ts`):

| Category | What Was Tested | Honesty / Coverage Notes |
| :--- | :--- | :--- |
| **A. Unit Tests** | `validateProductionDeploymentConfig`, `logStructured` secret/file redaction, `metricsCollector`, `Prometheus` formatting, `CloudObjectArtifactStorage` path traversal & URL TTL clamping | Real code paths executed directly without external services. |
| **B. Local TCP/HTTP Integration Tests** | `RedisRespClient` TCP `AUTH` + `PING` + `EVAL` against `Resp2TestServer` (`127.0.0.1`); `CloudObjectArtifactStorage` SigV4 `PUT`/`GET`/`HEAD`/`DELETE`/`ListObjectsV2`/presigned GET + interrupted-upload rollback + pruning against `S3TestServer` (`127.0.0.1`); `CompilerWorkerDaemon` HTTP `/healthz`, `/readyz`, `/metrics` + `worker.mjs --healthcheck` subprocess | Real TCP sockets, real HTTP requests, and real subprocess execution locally. **Does NOT replace live managed Redis Lua `cjson` or live cloud S3/GCS.** |
| **C. Mock-Based Tests** | Multi-instance E2E & 8-build benchmark (`MockCompilerIsolationProvider` simulating compilation inside `CompilerWorkerDaemon`) | Compiler execution itself is mocked locally because Docker/toolchains are absent on Android Termux. |
| **D. Real External Infrastructure Tests** | **NONE RUN IN PHASE 10** (Note: prior Phase 09 CI runs verified 6-board Docker compilation on GitHub Actions; live managed Redis & live S3/GCS were not provisioned or run). | `Resp2TestServer` and `S3TestServer` are strictly local test harnesses; **not** live managed infrastructure. |
| **E. Not Tested** | Live Redis 7 `cjson` Lua behavior (which would have caught **[HIGH-01]**), live AWS S3 / R2 / GCS bucket IAM & CORS, `npm run build` on this ARM64 Termux host (`lightningcss.android-arm64.node` absent), live Docker Compose stack startup (which would have caught **[HIGH-02]**). | Requires Linux CI / staging runner with Docker + Redis + MinIO/S3. |

---

## 9. Firebase & Existing Phases Invariant Check

- **31 Firestore collections** (`lib/firebase/collections.ts`): **PASS** (verified programmatically: `31`).
- **35 composite indexes** (`firestore.indexes.json`): **PASS** (verified programmatically: `35`).
- **`firestore.rules`, `storage.rules`, `firebase.json`, `.firebaserc`:** **PASS** (zero modifications; Firebase production deployment strictly untouched and ON HOLD).
- **Phase 07 Editor Guardrails (`server/editor/`):** **PASS** (zero modifications; all 22 editor test suites pass).
- **Phase 08 Terminal Sandbox (`server/terminal/`):** **PASS** (zero modifications; fail-closed default intact; all terminal tests pass).
- **Phase 09 Compiler Security & AVR/RP2040 Browser Runtime (`src/runtime/`, `features/hardware/`):** **PASS** (browser runtime untouched; AVR & RP2040 hardware tests pass).

---

## 10. Pre-Commit Remediation Checklist & Resolution Status

All findings from the pre-commit gate have been remediated and covered by regression tests:

1. **[HIGH-01 — RESOLVED]** Replaced Lua `cjson.encode(cjson.decode(jobJson))` mutations in `server/compiler/queue/redis-queue-engine.ts` (`LUA_CLAIM_SCRIPT`, `LUA_UPDATE_STAGE_SCRIPT`, `LUA_CANCEL_SCRIPT`, `LUA_FINALIZE_SCRIPT`, `LUA_RECONCILE_SCRIPT`) with a separated Redis Hash (`{prefix}:jobmeta:{buildId}`) + Redis List (`{prefix}:joblogs:{buildId}`) merged onto canonical JSON in TypeScript via `hydrateJobRecord()`, guaranteeing `diagnostics: []`, `artifacts: []`, and `libraries: []` remain JSON arrays across all transitions. Added real-Redis CI service container job (`real-redis-integration`) in `.github/workflows/production-release-gate.yml` and optional `ORIV_LIVE_REDIS_URL` test coverage.
2. **[HIGH-02 — RESOLVED]** Aligned `deploy/Dockerfile.worker-agent` (`bubblewrap` + pinned `/opt/oriv-toolchain` + direct `./node_modules/.bin/tsx` entrypoint), `deploy/docker-compose.production.yml` (`ORIV_COMPILER_ISOLATION_MODE=local-isolated` with zero Docker socket on worker-agent), created explicit `deploy/docker-compose.worker-host.yml` for isolated Docker worker VMs (`ORIV_COMPILER_ISOLATION_MODE=container` + pinned `ORIV_COMPILER_WORKER_DIGEST`), and added `verifyRealLocalNamespaceIsolation()` in `server/compiler/worker/compiler-worker-daemon.ts` probing `bwrap --unshare-all ... /bin/true` instead of trusting `--version`.
3. **[MEDIUM-01 — RESOLVED]** Updated `RedisRespClient` (`server/compiler/queue/redis-client.ts`) to destroy the TCP/TLS socket and reject all in-flight pending requests on command timeout (`failAllPending`), enforce strict frame/buffer bounds (`MAX_RESP_BULK_BYTES = 32 MiB`, `MAX_RESP_RX_BUFFER_BYTES = 32 MiB`, `MAX_REDIS_PENDING_REQUESTS = 1000`), and verify trailing CRLF.
4. **[MEDIUM-02 — RESOLVED]** Updated `RedisRespSubscriber` to await `AUTH` and `SELECT` handshakes before accepting `SUBSCRIBE`, remove only the calling handler in `unsubscribe(channel, handler)`, deduplicate listeners, and auto-reconnect with exponential backoff + re-subscription.
5. **[MEDIUM-03 — RESOLVED]** Replaced non-atomic TS mutations in `updateJobStage`, `finalizeJob`, and `reconcileStaleJobs` with atomic Lua scripts enforcing worker lease ownership, non-terminal/cancellation priority, artifact-before-`COMPLETED`, and single-writer stale lease reclamation.
6. **[MEDIUM-04 & MEDIUM-05 — RESOLVED]** Implemented paginated S3 `ListObjectsV2` (`ContinuationToken`, `MAX_LIST_PAGES = 100`, loop/XML validation) and full GCS lifecycle (`probeReadiness({ checkConnectivity: true })`, `getObjectMetadata`, `deleteBuildObjects`, `pruneExpiredBuilds`, `pageToken` pagination) in `server/compiler/artifacts/storage-adapter.ts`, verified against local `S3TestServer` and `GcsTestServer`.
7. **[MEDIUM-06 — RESOLVED]** Updated `CompilerWorkerDaemon.shutdown()` (`server/compiler/worker/compiler-worker-daemon.ts`) to track `shuttingDownAbortIds` and re-queue interrupted active builds as retryable failures (`WORKER_SHUTDOWN_INTERRUPTED`) while preserving explicit user `CANCELLED` and already-persisted `COMPLETED` builds.
8. **[MEDIUM-07 — RESOLVED]** Pinned live Docker Hub multi-arch digests (`node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070`, `redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe`), removed `:latest` defaults in `deploy/docker-compose.production.yml`, added `deploy/Dockerfile.worker-agent` build + scan and `exit-code: '1'` blocking `CRITICAL` Trivy gates in `.github/workflows/production-release-gate.yml`.
9. **[LOW-01..05 — RESOLVED]** Trimmed whitespace in `.env.example` and `docs/PHASE_STATUS.md`, restored `tsconfig.tsbuildinfo`, added `getUserQueuedCount()` query in `getCompilerEnvironmentStatus()`, enforced `ORIV_ARTIFACT_BUCKET` format & `https://` S3 endpoint validation in `deployment-validator.ts`, propagated `this.env` storage adapter + preserved `job.logs` in `CompilerWorkerDaemon`, and redacted unauthenticated `reason`/`config.errors`/`config.warnings` on `GET /api/health/ready` without `ORIV_METRICS_TOKEN`.
