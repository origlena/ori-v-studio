# ORI V STUDIO — Runbook: Incident Response

**Last Updated:** December 16, 2026  
**Severity Classification:** SEV-1 (Security/Data/Full Outage), SEV-2 (Compiler/Queue Degraded), SEV-3 (Single-Build/Non-Critical)

---

## 1. Immediate Containment Matrix

| Incident Type | Immediate Action | Customer Impact |
| :--- | :--- | :--- |
| **Suspected Compiler Sandbox Escape / Abuse** | Set `ORIV_COMPILER_ISOLATION_MODE=disabled` on web tier and stop `compile-worker` fleet | Cloud builds fail closed (`503 COMPILER_ISOLATION_UNAVAILABLE`); Editor, Auth, and Browser AVR/RP2040 runtime stay online |
| **Redis Outage / Corruption** | Leave `ORIV_QUEUE_BACKEND=redis` (fail-closed `503`); do NOT switch to in-memory on multi-instance | Cloud builds return `503 QUEUE_BACKEND_UNAVAILABLE`; zero split-brain state |
| **Artifact Storage Outage / Tampering** | Verify bucket IAM/CORS/TLS; never disable SHA-256 verification | `409 INTEGRITY_MISMATCH` blocks tampered downloads; failed uploads roll back cleanly |
| **CVE / Compromised Dependency or Image** | Trigger `rollback-production` workflow with previous verified `sha-<commit>` tag | Restores known-good immutable image digest |

---

## 2. Triage & Diagnostic Commands

1. **Check App Readiness (with redacted diagnostics unlocked):**
   ```bash
   curl -fsS -H "Authorization: Bearer $ORIV_METRICS_TOKEN" https://<app-host>/api/health/ready | jq .
   ```
2. **Check Prometheus Metrics:**
   ```bash
   curl -fsS -H "Authorization: Bearer $ORIV_METRICS_TOKEN" "https://<app-host>/api/health/metrics?format=prometheus"
   ```
3. **Inspect Structured JSON Logs:**
   - Filter by `event`, `buildId`, `workerId`, `correlationId`, or `userHash`.
   - Confirm zero secret leakage (`token`, `password`, `privateKey`, `files`, SigV4 URLs are auto-redacted).
4. **Verify Web Tier Has Zero Docker Access:**
   ```bash
   docker inspect <app-container> --format '{{json .Mounts}}'
   ```

---

## 3. Specific Incident Playbooks

### 3.1 Zero Online Compiler Workers (`503 COMPILER_ISOLATION_UNAVAILABLE`)
1. Check `GET /readyz` on worker host (`curl -fsS http://127.0.0.1:9100/readyz`).
2. Verify Docker daemon (`docker info`) or `bwrap --unshare-all ... /bin/true`.
3. Verify `ORIV_COMPILER_WORKER_DIGEST` matches pulled image `RepoDigests`.
4. Clean any wedged compile containers (`docker ps -a --filter name=oriv-build-` -> `docker rm -f`), then restart the worker service.

### 3.2 Queue Backlog Saturation (`429 QUEUE_FULL`)
1. Check `oriv_queue_depth`, `oriv_builds_active`, and `oriv_dlq_depth`.
2. Inspect `{prefix}:dlq` for systemic failures (e.g., storage `403`, toolchain error, OOM exit `137`).
3. Scale out additional isolated worker nodes once root cause is cleared; do not raise per-container concurrency beyond host RAM (`40%` OS reserve).

### 3.3 Secret Exposure or Credential Rotation
1. Rotate `ORIV_REDIS_URL` ACL password, `ORIV_ARTIFACT_ACCESS_KEY_ID`/`SECRET_ACCESS_KEY` (or GCS service account key), and `ORIV_METRICS_TOKEN` in Secret Manager.
2. Perform rolling restart of workers and app replicas.
3. Confirm old credentials fail auth and `/api/health/ready` returns `200`.

### 3.4 Production Rollback
See [`PRODUCTION_ROLLBACK.md`](./PRODUCTION_ROLLBACK.md) — run `.github/workflows/production-release-gate.yml` (`action=rollback-production`, `target_image_tag=sha-<previous_known_good>`) with `production` environment approval.
