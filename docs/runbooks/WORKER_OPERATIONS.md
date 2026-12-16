# ORI V STUDIO — Runbook: Compiler Worker Operations & Recovery

**Last Updated:** December 16, 2026  
**Scope:** Worker outage, stuck build, memory exhaustion, orphan container cleanup

---

## 1. Health & Telemetry Endpoints

- Worker local health probes (`127.0.0.1:9100` by default):
  - `GET /healthz` — process liveness
  - `GET /readyz` — checks Redis connectivity, cloud object storage readiness, isolation runtime (`docker`/`bwrap`), and `/opt/oriv-toolchain/manifest.json`
  - `GET /metrics` — Prometheus exposition (`oriv_queue_depth`, `oriv_builds_active`, `oriv_worker_crashes_recovered_total`)
- App-level fleet readiness:
  - `GET /api/health/ready` — verifies active compiler worker heartbeats in Redis (`{prefix}:workers`)

---

## 2. Incident: Worker Outage (Zero Online Workers)

**Symptoms:**
- `GET /api/health/ready` returns `503` with `compiler.activeWorkersCount === 0`.
- `POST /api/builds` fails closed with `503 COMPILER_ISOLATION_UNAVAILABLE`.

**Diagnosis & Recovery:**
1. Inspect worker daemon logs (`service: "oriv-compile-worker"`).
2. Verify Docker/Podman daemon health and pinned image availability:
   ```bash
   docker info
   docker image inspect "$ORIV_COMPILER_WORKER_IMAGE"
   docker run --rm --network=none --read-only --cap-drop=ALL "$ORIV_COMPILER_WORKER_IMAGE" --healthcheck
   ```
3. Verify `ORIV_COMPILER_WORKER_DIGEST` matches the pulled image's `RepoDigests`.
4. Restart the worker agent service; startup automatically cleans up stale `oriv-build-*` containers and registers a fresh heartbeat in Redis.

---

## 3. Incident: Stuck Build

**Symptoms:**
- A build remains in `PREPARING`, `COMPILING`, or `LINKING` past expected duration (`35s` AVR / `60s` ESP32).

**Automated & Manual Recovery:**
1. Worker leases expire after `30s` if heartbeats stop; `reconcileStaleJobs()` (runs on worker loop and app queries past `STALE_JOB_TIMEOUT_MS = 120s`) automatically retries once or transitions the build to `FAILED` (`WORKER_CRASH_RECOVERED`) + pushes to `{prefix}:dlq`.
2. Users can cancel directly via `POST /api/builds/{id}/cancel`, which publishes `{prefix}:cancel` over Redis Pub/Sub to abort the active worker container immediately.
3. On a worker host, inspect and kill any wedged `oriv-build-*` container:
   ```bash
   docker ps -a --filter "name=oriv-build-"
   docker rm -f <container_name>
   ```

---

## 4. Incident: Memory Exhaustion / OOM (`RESOURCE_LIMIT_EXCEEDED`)

**Symptoms:**
- Builds fail with exit code `137` (`RESOURCE_LIMIT_EXCEEDED`), or host kernel logs `oom-killer`.

**Mitigation:**
1. Verify worker host reserves at least `40%` RAM (minimum `1024 MB`) for OS + agent.
2. Confirm per-architecture container caps in `computeArchitectureResourceBudgets()`:
   - AVR: `512m` memory + `--memory-swap=512m` + `64` PIDs
   - ESP32: `1024m` memory + `--memory-swap=1024m` + `96` PIDs
3. Scale horizontally by adding worker nodes rather than increasing container concurrency beyond host RAM capacity.
