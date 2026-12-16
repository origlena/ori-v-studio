# ORI V STUDIO — Distributed Queue Architecture (Redis)

**Last Updated:** December 16, 2026  
**Implementation:** `server/compiler/queue/redis-client.ts`, `server/compiler/queue/redis-queue-engine.ts`, `server/compiler/queue/queue-adapter.ts`, `server/compiler/build-queue.ts`, `server/compiler/core/event-bus.ts`

---

## 1. Activation & Fail-Closed Contract

- `ORIV_QUEUE_BACKEND=in-memory`: Development/single-instance local mode (`InMemoryQueueBackendAdapter`). Explicitly reports `distributed: false, persistent: false`.
- `ORIV_QUEUE_BACKEND=redis` (or `bullmq`): Activates `RedisQueueBackendAdapter` + `RedisDistributedQueueEngine`.
  - Requires valid `ORIV_REDIS_URL` or `REDIS_URL` (`redis://` or `rediss://`).
  - **Fail-Closed**: Missing/invalid URL returns `503 QUEUE_BACKEND_UNCONFIGURED`; unreachable Redis returns `503 QUEUE_BACKEND_UNAVAILABLE`. Never silently falls back to process-local in-memory queues.

---

## 2. Redis Data Model & Bounded Memory Guarantees

All keys live under `ORIV_BULLMQ_PREFIX` (default `oriv:builds`):

| Key | Type | Purpose | Memory Bound / TTL |
| :--- | :--- | :--- | :--- |
| `{prefix}:pending` | List | FIFO pending `buildId` queue | Backpressure cap `MAX_QUEUED_BUILDS = 10` |
| `{prefix}:active:leases` | Hash | Active worker leases (`buildId` → `{workerId, userId, architecture, leaseExpiresAtMs, startedAtMs}`) | Bounded by `MAX_CONCURRENT_BUILDS` |
| `{prefix}:job:{buildId}` | String (JSON) | Canonical `BuildJobRecord` base JSON + array fields (`diagnostics`, `artifacts`, `libraries`) — never mutated by Lua `cjson` | `EX 21600` (6h) |
| `{prefix}:jobmeta:{buildId}` | Hash | Mutable scalar lifecycle fields (`lifecycleState`, `status`, `attempts`, `maxAttempts`, `failureCode`, `failureReason`, timestamps, `isolationProvider`) merged at read time | `EX 21600` (6h) |
| `{prefix}:joblogs:{buildId}` | List | Append-only worker/recovery/cancellation log lines merged onto `job.logs` (preserving `diagnostics: []` / `artifacts: []` types) | `LTRIM 0 999` + `EX 21600` |
| `{prefix}:payload:{buildId}` | String (JSON) | Compilation payload + retry attempt counter | `EX 21600` (6h) |
| `{prefix}:user:{userId}:builds` | ZSET | Per-user build history index | `ZREMRANGEBYRANK 0 -101` (max 100) + `EX 86400` |
| `{prefix}:userqueued:{userId}` | ZSET | Per-user queued job set | Cap `MAX_USER_QUEUED_BUILDS = 3` + `EX 21600` |
| `{prefix}:ratelimit:{userId}` | ZSET | Sliding window rate limiter (`12` builds / `5 min`) | `ZREMRANGEBYSCORE` pruned + `EX 360` |
| `{prefix}:idem:{userId}:{projectId}:{key}` | String | Idempotency key deduplication | `EX 600` (10m) |
| `{prefix}:activefp:{userId}:{fp}` | String | Duplicate active build suppression | `EX 600` (10m) |
| `{prefix}:seq:{buildId}` | Integer | Atomic monotonic SSE event sequence counter | `EX 21600` (6h) |
| `{prefix}:events:{buildId}` | ZSET | Ordered SSE frame replay buffer scored by `seq` | `ZREMRANGEBYRANK 0 -501` (max 500) + `EX 21600` |
| `{prefix}:pubsub:{buildId}` | Pub/Sub | Real-time SSE frame fan-out across instances | Ephemeral |
| `{prefix}:cancel` / `{prefix}:cancel:{buildId}` | Pub/Sub + String | Cross-instance cancellation propagation | `EX 3600` (1h) |
| `{prefix}:dlq` | List | Dead-letter queue for crashed/exhausted builds | `LTRIM 0 199` (max 200 entries) |
| `{prefix}:workers` | Hash | Active compiler worker fleet heartbeats | Pruned on `expiresAtMs < now` (45s TTL) |

---

## 3. Atomic Operations (Lua `EVAL`)

1. **`-- ORIV_OP:ENQUEUE`**: Atomically checks idempotency key, active duplicate fingerprint, sliding-window rate limit, global pending depth, and per-user queued cap before writing job metadata and pushing to `{prefix}:pending`.
2. **`-- ORIV_OP:CLAIM`**: Atomically inspects `{prefix}:active:leases` to compute live global, per-user (`MAX_USER_CONCURRENT_BUILDS = 1`), and per-architecture (`AVR` / `ESP32`) concurrency, claims the first eligible `QUEUED` job, transitions it to `PREPARING`, and writes the worker lease with `leaseExpiresAtMs`.
3. **`-- ORIV_OP:HEARTBEAT`**: Renews `leaseExpiresAtMs` only if `lease.workerId === workerId`.
4. **`-- ORIV_OP:CANCEL`**: Verifies ownership, removes pending jobs, clears active lease, sets `{prefix}:cancel:{buildId}`, publishes `{prefix}:cancel`, and transitions the job to `CANCELLED` + emits `done`.
5. **`-- ORIV_OP:PUBLISH_EVENT`**: Atomically increments `{prefix}:seq:{buildId}`, injects `seq`/`buildId`/`timestamp` directly into the JSON object string without `cjson.encode` re-encoding nested arrays (preserving `diagnostics: []`, `artifacts: []`, `libraries: []` inside `done` build snapshots), appends the frame to `{prefix}:events:{buildId}` (capped at 500), and publishes to `{prefix}:pubsub:{buildId}`.

---

## 4. Crash Recovery, Retry Policy & Completion Invariant

- **Heartbeat & Stale Recovery**: Workers renew leases every `10s` (`leaseTtlMs = 30s`). `reconcileStaleJobs()` recovers leases past `leaseExpiresAtMs` or `STALE_JOB_TIMEOUT_MS` (`120s`).
- **Retry & Dead-Letter Handling**: Transient worker crashes (`attempts < MAX_WORKER_RETRY_ATTEMPTS`) are re-queued to `QUEUED` with incremented `attempts`. Once retries are exhausted, the job transitions to `FAILED` (`WORKER_CRASH_RECOVERED`) and a bounded record is pushed to `{prefix}:dlq`.
- **Artifact-Before-Complete Guard**: `finalizeJob()` refuses to mark any build `COMPLETED` if `job.artifacts.length === 0`, converting it to `FAILED` (`ARTIFACT_VERIFICATION_REQUIRED`).
- **11-State Lifecycle Preserved**: `QUEUED`, `PREPARING`, `INSTALLING_DEPENDENCIES`, `COMPILING`, `LINKING`, `PACKAGING`, `COMPLETED`, `FAILED`, `CANCELLED`, `TIMED_OUT`, `RESOURCE_LIMIT_EXCEEDED`.
