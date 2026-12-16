# ORI V STUDIO — Phase 10 Production Infrastructure Architecture

**Last Updated:** December 16, 2026  
**Branch:** `feat/client-hardware-runtime`  
**Firebase Deployment Status:** STRICTLY ON HOLD (`31` collections / `35` composite indexes preserved)

---

## 1. System Topology Overview

ORI V STUDIO separates untrusted user-facing web instances from isolated firmware compilation workers, backed by managed Redis for distributed coordination and private cloud object storage for durable artifacts.

```mermaid
flowchart TB
  Browser["Browser SPA + Web Worker Runtime (AVR8js / RP2040js)"]
  LB["TLS Reverse Proxy / Load Balancer"]
  AppA["Next.js App Instance A (Stateless, No Docker Socket)"]
  AppB["Next.js App Instance B (Stateless, No Docker Socket)"]
  Redis["Managed Redis / Valkey (TLS rediss://, ACL, AOF, noeviction)"]
  WorkerAgent["Dedicated Compiler Worker Host Agent (workers/compile-worker/daemon.ts)"]
  CompileBox["Ephemeral Hardened Container (--network=none --read-only --cap-drop=ALL)"]
  ObjectStore["Private Cloud Object Storage (S3 SigV4 / GCS V4, No Public Access)"]

  Browser -->|"HTTPS + SSE (Last-Event-ID)"| LB
  LB --> AppA
  LB --> AppB
  AppA -->|"Queue, Leases, SSE Pub/Sub & ZSET Stream"| Redis
  AppB -->|"Queue, Leases, SSE Pub/Sub & ZSET Stream"| Redis
  WorkerAgent -->|"Atomic Claim, Lease Heartbeat, Cancel Sub"| Redis
  WorkerAgent -->|"Local Isolated Exec"| CompileBox
  WorkerAgent -->|"PutObject + SHA-256 Metadata"| ObjectStore
  AppA -->|"GetObject / Short-Lived Signed URL"| ObjectStore
  AppB -->|"GetObject / Short-Lived Signed URL"| ObjectStore
```

---

## 2. Deployment & Security Boundaries

1. **Zero Docker Socket on Web Tier**:
   - `deploy/Dockerfile.app` builds the Next.js standalone server without Docker CLI, socket mounts, or embedded C++ toolchains.
   - Web instances run as unprivileged `orivapp` with `read_only: true` root filesystem, `cap_drop: [ALL]`, and `no-new-privileges: true`.
   - Web instances operate with `ORIV_COMPILER_ISOLATION_MODE=distributed-worker` and verify live worker fleet heartbeats in Redis before accepting builds.
2. **Dedicated Compiler Worker Fleet**:
   - `deploy/Dockerfile.worker-agent` runs `workers/compile-worker/daemon.ts` (`CompilerWorkerDaemon`) on isolated compiler worker hosts.
   - Each build executes inside an ephemeral `workers/compile-worker/Dockerfile` container (`oriv-compile-worker`) with:
     - `--network=none` (zero outbound network access)
     - `--read-only` root filesystem + bounded `--tmpfs /tmp:rw,noexec,nosuid`
     - `--cap-drop=ALL` + `--security-opt=no-new-privileges:true`
     - Architecture-calibrated cgroup caps (`AVR`: `512m` RAM, `1.0` CPU, `64` PIDs, `128m` tmpfs; `ESP32`: `1024m` RAM, `1.5` CPU, `96` PIDs, `192m` tmpfs)
     - Non-root `orivbuilder` UID
     - Optional pinned digest verification (`ORIV_COMPILER_WORKER_DIGEST`)
     - Trusted library manifest verification (`readTrustedCompilerManifest()`)
   - Startup executes `node /worker/worker.mjs --healthcheck` and cleans up orphaned `oriv-build-*` containers.
   - Never falls back to unrestricted host execution; fails closed with `503 COMPILER_ISOLATION_UNAVAILABLE`.
3. **Stateless Multi-Instance Compatibility**:
   - Build queue, job state, rate limits, idempotency keys, active fingerprint deduplication, SSE monotonic sequence counters + bounded stream history, cancellation signals, and worker heartbeats live in Redis (`server/compiler/queue/redis-queue-engine.ts`).
   - Compiled binaries and `build-report.json` live in private cloud object storage (`CloudObjectArtifactStorage`).
   - A build submitted on **Instance A** can be monitored via SSE (`Last-Event-ID`), cancelled, and downloaded from **Instance B**.
   - *Phase 07 Editor Boundary*: `server/editor/deployment-guardrail.service.ts` remains preserved; server-side `EditorBufferManager` still requires single-instance/sticky routing (`ORIV_EDITOR_DEPLOYMENT_MODE=single-instance`) until a future editor-buffer migration.

---

## 3. Health, Readiness & Metrics Endpoints

| Endpoint | Purpose | Auth | Status Codes |
| :--- | :--- | :--- | :--- |
| `GET /api/health/live` | Process liveness & instance ID | Public probe | `200 OK` |
| `GET /api/health/ready` | Checks Redis connectivity, object storage readiness, compiler worker fleet heartbeats, and deployment config | Public/LB probe (redacted diagnostics) / full `reason` & `config` with `ORIV_METRICS_TOKEN` Bearer | `200 OK` / `503 Service Unavailable` |
| `GET /api/health/metrics` | JSON or Prometheus (`?format=prometheus`) queue, latency, build, crash, and artifact metrics | `ORIV_METRICS_TOKEN` Bearer or `ADMIN`/`SUPER_ADMIN` session | `200 OK` / `401 Unauthorized` |
| Worker `GET /healthz` | Worker daemon liveness | Localhost (`127.0.0.1:9100`) | `200 OK` / `503` |
| Worker `GET /readyz` | Worker daemon Redis + storage + isolation + manifest readiness | Localhost (`127.0.0.1:9100`) | `200 OK` / `503` |
| Worker `GET /metrics` | Worker Prometheus metrics | Localhost (`127.0.0.1:9100`) | `200 OK` |

---

## 4. Reference Deployment Artifacts

- `deploy/Dockerfile.app` — Stateless Next.js standalone image (pinned `node:22-bookworm-slim@sha256:...` digest)
- `deploy/Dockerfile.worker-agent` — Dedicated worker fleet agent image (pinned `node:22-bookworm-slim@sha256:...`, embedded `bubblewrap` + pinned `/opt/oriv-toolchain`, zero Docker socket)
- `workers/compile-worker/Dockerfile` — Hardened `--network=none` compiler image (pinned `node:22-bookworm-slim@sha256:...`)
- `deploy/docker-compose.production.yml` — Zero-Docker-socket multi-instance stack (`app-1`, `app-2`, digest-pinned `redis:7.4-alpine`, `compile-worker` in `local-isolated` `bwrap` mode, immutable `ORIV_IMAGE_TAG` required)
- `deploy/docker-compose.worker-host.yml` — Separate dedicated Docker worker-host stack (`ORIV_COMPILER_ISOLATION_MODE=container`, requires pinned `ORIV_COMPILER_WORKER_DIGEST`)
- `deploy/docker-compose.staging.yml`, `deploy/staging.app.env.example`, `deploy/staging.worker.env.example` — Isolated staging topology with dedicated staging Redis, bucket, worker environment, and metrics credentials
- `scripts/install-compile-toolchain.sh` — Pinned toolchain & curated library installer for worker agent images
- `deploy/worker-host.env.example` & `.env.example` — Non-secret environment templates
- `scripts/validate-deployment-config.ts` — Pre-deploy strict configuration validator (enforces immutable digests & zero floating `:latest` worker tags in strict production)
- `.github/workflows/production-release-gate.yml` — Real Redis 7.4, real S3 (VersityGW), real Linux `bwrap` & Docker isolation, staging E2E + bounded perf tests, immutable image digest checks, blocking `CRITICAL` Trivy scans, SPDX SBOM artifacts, staging gate, manual `production` approval & rollback workflow

## 5. Intentional Image Digest Update Process

Base OS images (`node:22-bookworm-slim`) and Redis (`redis:7.4-alpine`) are pinned by immutable OCI manifest-list SHA-256 digest in Dockerfiles, `deploy/docker-compose.production.yml`, and `.github/workflows/production-release-gate.yml`. To rotate digests intentionally:

1. Query the upstream Docker Hub v2 manifest list digest (`curl -sSL -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" -H "Authorization: Bearer $TOKEN" https://registry-1.docker.io/v2/library/<repo>/manifests/<tag>` -> `Docker-Content-Digest` header).
2. Update the `@sha256:...` digest in `deploy/Dockerfile.app`, `deploy/Dockerfile.worker-agent`, `workers/compile-worker/Dockerfile`, `deploy/docker-compose.production.yml`, and `.github/workflows/production-release-gate.yml`.
3. Run `.github/workflows/production-release-gate.yml` (`verify-staging`) so Trivy re-scans every rebuilt image and blocks on `CRITICAL` CVEs before promotion.
