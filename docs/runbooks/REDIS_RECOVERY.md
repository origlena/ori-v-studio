# ORI V STUDIO — Runbook: Redis Outage, Backlog & Recovery

**Last Updated:** December 16, 2026  
**Scope:** Redis outage, queue backlog, dead-letter queue inspection, memory bounds

---

## 1. Fail-Closed Behavior During Redis Outage

When `ORIV_QUEUE_BACKEND=redis`:
- App instances **never** fall back to process-local in-memory queues.
- `GET /api/health/ready` returns `503` (`queue.ok: false`).
- `POST /api/builds` returns `503 QUEUE_BACKEND_UNAVAILABLE`.
- In-flight worker jobs whose leases cannot be renewed abort gracefully rather than running uncoordinated.

---

## 2. Incident: Redis Outage / Connectivity Loss

1. Check managed Redis health, TLS certificate validity (`rediss://`), ACL credentials, and VPC/firewall rules.
2. Verify connectivity from app/worker network (without logging credentials):
   ```bash
   redis-cli --tls -u "$ORIV_REDIS_URL" ping
   ```
3. Once Redis recovers:
   - App instances automatically reconnect on the next command and `/api/health/ready` returns `200 OK`.
   - Worker daemons automatically re-register heartbeats and run `reconcileStaleJobs()` to retry or fail (`WORKER_CRASH_RECOVERED`) any jobs orphaned during the outage.

---

## 3. Incident: Queue Backlog / Backpressure (`429 QUEUE_FULL`)

**Symptoms:**
- `oriv_queue_depth` stays at `MAX_QUEUED_BUILDS` (`10`) and new submissions receive `429 QUEUE_FULL`.

**Mitigation:**
1. Check `GET /api/health/metrics` for `queue.queuedTotal`, `queue.activeTotal`, and `queue.dlqTotal`.
2. Verify workers are online (`listActiveWorkers()`). If healthy workers are saturated, scale out additional `compile-worker` replicas.
3. Inspect dead-letter queue `{prefix}:dlq` (`LRANGE oriv:builds:dlq 0 20`) for systemic toolchain or storage errors causing repeated retries.

---

## 4. Redis Memory & Persistence Guardrails

- Configure Redis with `--appendonly yes` and `--maxmemory-policy noeviction` so active job metadata and pending queues are never silently evicted.
- All build keys carry bounded TTLs (`6h` for jobs/events/payloads, `24h` for user history ZSET capped at 100 entries, `10m` for idempotency keys, DLQ trimmed to 200 entries).
