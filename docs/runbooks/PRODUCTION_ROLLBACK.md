# ORI V STUDIO — Runbook: Production Rollback & Security Incident Response

**Last Updated:** December 16, 2026  
**Firebase Status:** Production Firebase deployment remains ON HOLD (`docs/deployment/FIREBASE_ROLLBACK_PLAN.md` covers Firebase-specific rollback if ever authorized separately).

---

## 1. Application & Compiler Worker Rollback

All production releases use immutable image tags (`sha-<commit_sha>`).

### Option A — GitHub Actions Protected Rollback
1. Open **Actions → Ori V Studio — Phase 10 Release Gate, Container Scan & Rollback**.
2. Click **Run workflow**:
   - `action`: `rollback-production`
   - `target_image_tag`: previous verified immutable tag (e.g. `sha-48743f1`)
3. Approve the `production` GitHub Environment protection gate.

### Option B — Direct Container / Compose Rollback
1. Update `ORIV_IMAGE_TAG` and `ORIV_COMPILER_WORKER_IMAGE` / `ORIV_COMPILER_WORKER_DIGEST` to the previous known-good immutable tag/digest.
2. Roll back web tier first (`app-1`, `app-2`), then worker fleet (`compile-worker`).
3. Verify health probes on every instance:
   ```bash
   curl -fsS https://<app-host>/api/health/live
   curl -fsS https://<app-host>/api/health/ready
   ```

---

## 2. Security Incident Response Runbook

**Trigger:** Suspected compiler container escape attempt, secret exposure, unauthorized metrics/artifact access, or anomalous build abuse.

1. **Immediate Containment (Fail-Closed)**:
   - Set `ORIV_COMPILER_ISOLATION_MODE=disabled` on the app tier (or scale `compile-worker` to `0`) to immediately halt all firmware compilation (`503 COMPILER_ISOLATION_UNAVAILABLE`) without taking down the browser runtime (`AVR8js` / `RP2040js`).
2. **Credential Rotation**:
   - Rotate `ORIV_REDIS_URL` ACL password, `ORIV_ARTIFACT_ACCESS_KEY_ID` / `ORIV_ARTIFACT_SECRET_ACCESS_KEY`, and `ORIV_METRICS_TOKEN`.
   - Re-verify `validate-deployment-config.ts` and `/api/health/ready`.
3. **Forensic Preservation**:
   - Export structured JSON logs (correlation IDs, `buildId`, `workerId`, `userHash`) and Redis `{prefix}:dlq` entries before flushing compromised keys.
   - Verify no Docker socket is mounted on any web container (`docker inspect`).
4. **Recovery**:
   - Rebuild worker image cleanly from verified commit, re-verify Trivy scan + `--healthcheck` + digest pin, and re-enable `ORIV_COMPILER_ISOLATION_MODE=distributed-worker`.
