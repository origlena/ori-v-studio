# ORI V STUDIO — Runbook: Disaster Recovery

**Last Updated:** December 16, 2026  
**Recovery Objectives:** RTO <= 15 minutes (stateless app + worker rebuild), RPO = ephemeral build queue (`<= 6h` retention; durable project source remains in Firestore/VFS, ON HOLD for separate Firebase DR)

---

## 1. Recovery Principles

- **App Tier is Stateless:** Web replicas hold zero durable build state; any lost replica is replaced directly from the immutable `oriv-studio-app:sha-<commit>` image.
- **Worker Tier is Ephemeral & Self-Healing:** Worker hosts hold zero source truth; startup runs `cleanupOrphanContainers()` and `reconcileStaleJobs()` automatically.
- **Fail-Closed Under Partial Recovery:** Neither web nor worker tiers degrade to insecure local execution or process-local queues during recovery.

---

## 2. Scenario A — Total Redis Failure / Replacement

1. Provision a new managed TLS Redis 7.4+ instance (`--appendonly yes`, `--maxmemory-policy noeviction`).
2. Update `ORIV_REDIS_URL` (`rediss://...`) in Secret Manager across app and worker fleets.
3. Restart app replicas and worker daemons.
4. Verify:
   - `GET /api/health/ready` returns `200` (`checks.queue.ok: true`, `checks.compiler.activeWorkersCount >= 1`).
   - Note: In-flight builds stored only in the lost Redis instance cannot be resumed if AOF/RDB snapshots were unrecoverable; users re-submit from preserved editor/VFS project state. If restoring from Redis AOF/snapshot, `reconcileStaleJobs()` automatically re-queues or dead-letters expired leases on startup.

---

## 3. Scenario B — Cloud Object Storage Bucket Loss / Corruption

1. Provision replacement private S3-compatible or GCS bucket with:
   - Public access **blocked**
   - Server-side encryption enabled (`AES256` / KMS)
   - Least-privilege IAM scoped to `${ORIV_ARTIFACT_PREFIX}/*`
   - Lifecycle expiration rule matching retention (`>= 6h` / configured policy)
2. Update `ORIV_ARTIFACT_BUCKET`, `ORIV_ARTIFACT_ENDPOINT`, and rotated IAM credentials.
3. Verify `probeReadiness({ checkConnectivity: true })` and `/api/health/ready` return `200`.
4. Any historical build whose stored SHA-256 object is missing returns `410` / `409 INTEGRITY_MISMATCH` cleanly without serving corrupted binaries; users rebuild from source.

---

## 4. Scenario C — Worker Host Loss

1. Provision replacement Linux host meeting isolation requirements (Docker/OCI with `--network=none --read-only --cap-drop=ALL` or verified Linux `bwrap` userns).
2. Pull pinned `oriv-compile-worker@sha256:<digest>` and `oriv-compile-worker-agent:sha-<commit>`.
3. Verify `docker run --rm --network=none --read-only --cap-drop=ALL <worker-image> --healthcheck` exits `0`.
4. Start worker daemon with `deploy/docker-compose.worker-host.yml`.
5. Active leases from the lost host expire after `leaseTtlMs` (`30s`) and are automatically recovered by `reconcileStaleJobs()` on remaining/new workers.

---

## 5. Scenario D — Firebase Hold Boundary

- Production Firestore (`31` collections, `35` composite indexes), Storage rules, and Firebase IAM remain **ON HOLD** and untouched by Phase 10 infrastructure changes.
- Any Firebase-level recovery or migration must follow `docs/deployment/FIREBASE_DEPLOYMENT_PLAN.md` and `docs/deployment/FIREBASE_ROLLBACK_PLAN.md` under separate explicit authorization.
