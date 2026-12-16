# ORI V STUDIO — Runbook: Artifact Storage Outage & Upload Failures

**Last Updated:** December 16, 2026  
**Scope:** Cloud object storage outage, failed artifact uploads, SHA-256 integrity mismatches

---

## 1. Integrity & Completion Invariants

- Builds **never** transition to `COMPLETED` unless primary binary upload and SHA-256 verification succeed.
- If a multi-file upload (e.g., ESP32 `firmware.bin` + `bootloader.bin` + `partitions.bin`) fails midway, `storeBuildArtifacts()` immediately calls `storage.deleteBuildObjects(buildId)` to roll back partial objects.

---

## 2. Incident: Storage Outage (`ORIV_ARTIFACT_STORAGE_MODE=cloud`)

**Symptoms:**
- `GET /api/health/ready` returns `503` (`storage.ok: false`).
- Builds fail at `PACKAGING` with `Artifact upload failed and was rolled back`.

**Mitigation:**
1. Verify `ORIV_ARTIFACT_BUCKET`, `ORIV_ARTIFACT_ENDPOINT`, `ORIV_ARTIFACT_REGION`, and rotating credentials in secret manager.
2. Confirm IAM policy grants `s3:PutObject`, `s3:GetObject`, `s3:HeadObject`, `s3:DeleteObject`, `s3:ListBucket` (or GCS equivalents) **only** on `${ORIV_ARTIFACT_PREFIX}/*` with zero public bucket ACLs.
3. Check clock skew on worker hosts (`chronyc tracking` / `timedatectl`); AWS SigV4 rejects requests with >5 minute clock drift.

---

## 3. Incident: Failed Artifact Upload or `409 INTEGRITY_MISMATCH`

1. A `409 INTEGRITY_MISMATCH` on `GET /api/builds/[id]/artifacts` indicates stored object bytes no longer match the SHA-256 checksum recorded in `BuildJobRecord.artifacts`.
2. **Do not bypass checksum verification.** Treat unexpected mismatches as potential storage corruption or tampering; inspect bucket audit logs and ask the user to trigger a clean rebuild.
3. Verify bucket lifecycle retention policy aligns with `ARTIFACT_RETENTION_MS` (`6h` default, or longer if configured).
