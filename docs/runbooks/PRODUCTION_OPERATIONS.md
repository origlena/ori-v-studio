# ORI V STUDIO — Runbook: Production Operations

**Last Updated:** December 16, 2026  
**Scope:** Multi-instance Next.js web tier, distributed Redis queue, dedicated compiler worker fleet, cloud artifact storage, health/metrics telemetry, and Firebase ON HOLD invariant

---

## 1. Production Topology Overview

| Tier | Component | Runtime / Isolation | Network & Secrets Policy |
| :--- | :--- | :--- | :--- |
| **Web Tier** | `deploy/Dockerfile.app` (`app-1`, `app-2`, ...) | Non-root `orivapp`, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges` | Zero Docker socket, zero compiler toolchain; connects to TLS Redis (`rediss://`) and private cloud object storage |
| **Queue Tier** | Managed Redis 7.4 / Valkey | TLS (`rediss://`), ACL auth, `--appendonly yes`, `--maxmemory-policy noeviction` | Key prefix `${ORIV_BULLMQ_PREFIX}` (`oriv:builds`); bounded TTLs (`6h` jobs/events, `24h` history, `10m` idempotency) |
| **Worker Tier** | `deploy/docker-compose.worker-host.yml` + `workers/compile-worker/Dockerfile` | Dedicated isolated worker VM/host; spawns ephemeral `--network=none --read-only --cap-drop=ALL` containers pinned by `ORIV_COMPILER_WORKER_DIGEST` | Outbound access ONLY to Redis + object storage; zero inbound traffic; compile containers have zero network access |
| **Artifact Tier** | Private S3-compatible / GCS bucket | `Cache-Control: private, no-store`, SHA-256 verification, `[30, 300]s` signed URLs | Scoped IAM identity limited to `${ORIV_ARTIFACT_PREFIX}/*` |
| **Firebase** | Auth / Firestore / Storage | **STRICTLY ON HOLD** (`31` collections, `35` composite indexes preserved) | Do not deploy rules/indexes/migrations without separate authorization |

---

## 2. Pre-Flight & Startup Validation

Before starting or rolling any production service, run the fail-closed deployment validator:

```bash
# Validate Web Application tier (strict production)
npx tsx scripts/validate-deployment-config.ts --strict

# Validate Dedicated Compiler Worker tier (strict production)
npx tsx scripts/validate-deployment-config.ts --worker --strict
```

Both commands **must** exit `0` (`"valid": true`). Any missing Redis TLS URL, missing private bucket credentials, `:latest` worker tag, missing `ORIV_COMPILER_WORKER_DIGEST`, or `ORIV_ALLOW_TEST_PROVIDERS=1` will fail closed.

---

## 3. Health, Readiness & Metrics Endpoints

### Application Tier
- **Liveness:** `GET /api/health/live` -> `200 OK` when Next.js process is responsive.
- **Readiness:** `GET /api/health/ready` -> `200 OK` only when Redis is reachable, cloud artifact bucket passes readiness check, active verified compiler worker heartbeats exist in Redis (`{prefix}:workers`), and strict config validation passes (`503` otherwise).
  - Unauthenticated calls redact topology details (`diagnosticsRedacted: true`).
  - Authenticated calls (`Authorization: Bearer $ORIV_METRICS_TOKEN`) return full diagnostics (`checks.*.reason`, `config.errors`, `config.warnings`).
- **Metrics:** `GET /api/health/metrics?format=prometheus` -> Requires constant-time `ORIV_METRICS_TOKEN` Bearer match or `ADMIN`/`SUPER_ADMIN` session (`401` otherwise).

### Compiler Worker Agent (`127.0.0.1:9100`)
- `GET /healthz` -> Process liveness (`503` once `SIGTERM` graceful drain begins).
- `GET /readyz` -> Verifies Redis `PING`, cloud storage connectivity, real `docker`/`bwrap` isolation probe, and non-empty `/opt/oriv-toolchain/manifest.json`.
- `GET /metrics` -> Prometheus counters/gauges (`oriv_queue_depth`, `oriv_builds_active`, `oriv_dlq_depth`, `oriv_process_memory_rss_mb`).

---

## 4. Routine Operational Procedures

### 4.1 Rolling App Deployment
1. Verify `.github/workflows/production-release-gate.yml` passed all gates (lockfile provenance, `npm audit --omit=dev --audit-level=critical`, real Redis 7.4, real S3, real isolation, Trivy `CRITICAL` = 0, SBOMs).
2. Promote immutable tag `sha-<commit_sha>` to staging first and confirm all 12 staging verification steps pass.
3. Obtain manual approval on GitHub `production` environment gate.
4. Roll app replicas one at a time, verifying `curl -fsS https://<app>/api/health/ready` returns `200` before draining the next replica.
5. Note Phase 07 `EditorBufferManager` contract: keep sticky sessions or single-instance editor routing configured per `docs/architecture/EDITOR_BUFFER_DEPLOYMENT_MODEL.md`.

### 4.2 Rolling Worker Fleet Deployment
1. Send `SIGTERM` to the worker agent (`CompilerWorkerDaemon.shutdown(5000)`).
2. The daemon gives active jobs a bounded grace window to finish artifact upload; any job still compiling is aborted cleanly (`docker rm -f`), marked `WORKER_SHUTDOWN_INTERRUPTED`, and **atomically re-queued** (`attempts` incremented) instead of being lost or marked `CANCELLED`.
3. Update `ORIV_COMPILER_WORKER_IMAGE` and `ORIV_COMPILER_WORKER_DIGEST` together, pull the pinned digest, run `--healthcheck`, and start the updated worker daemon.

### 4.3 Artifact Retention & Dead-Letter Queue Inspection
- Artifact pruning (`pruneExpiredBuilds`) runs periodically and removes builds older than `6h` (`ARTIFACT_RETENTION_MS`) using paginated `ListObjectsV2` / GCS listing.
- Inspect DLQ entries (`{prefix}:dlq`, capped at 200):
  ```bash
  redis-cli --tls -u "$ORIV_REDIS_URL" LRANGE "${ORIV_BULLMQ_PREFIX:-oriv:builds}:dlq" 0 19
  ```
- Inspect active leases (`{prefix}:active:leases`) and online workers (`{prefix}:workers`):
  ```bash
  redis-cli --tls -u "$ORIV_REDIS_URL" HGETALL "${ORIV_BULLMQ_PREFIX:-oriv:builds}:workers"
  redis-cli --tls -u "$ORIV_REDIS_URL" HGETALL "${ORIV_BULLMQ_PREFIX:-oriv:builds}:active:leases"
  ```
