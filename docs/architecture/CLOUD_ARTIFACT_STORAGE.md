# ORI V STUDIO — Cloud Artifact Storage Architecture

**Last Updated:** December 16, 2026  
**Implementation:** `server/compiler/artifacts/storage-adapter.ts`, `server/compiler/artifacts/artifact-manager.ts`, `app/api/builds/[id]/artifacts/route.ts`

---

## 1. Provider Abstraction & Fail-Closed Activation

- `ORIV_ARTIFACT_STORAGE_MODE=local-temp` (default dev/test only): `LocalTempArtifactStorage` under `/tmp/oriv-artifacts` with `0o700`/`0o600` permissions and symlink rejection.
- `ORIV_ARTIFACT_STORAGE_MODE=cloud` (required for multi-instance production): `CloudObjectArtifactStorage` supporting:
  - **S3-Compatible SigV4 (`ORIV_ARTIFACT_CLOUD_PROVIDER=s3`)**: AWS S3, Cloudflare R2, MinIO, GCS S3-interop using pure Node.js `AWS4-HMAC-SHA256` request signing, V4 pre-signed URLs, and paginated `ListObjectsV2` (`ContinuationToken` up to `100` pages with loop/XML guards). Requires `https://` endpoint in strict production (unless `ORIV_ALLOW_INSECURE_STORAGE_ENDPOINT=1`).
  - **Google Cloud Storage (`ORIV_ARTIFACT_CLOUD_PROVIDER=gcs`)**: Dedicated private GCS bucket via JSON API (`probeReadiness`, `writeObject`, `readObject`, `getObjectMetadata`, `deleteBuildObjects`, `pruneExpiredBuilds`, `pageToken` pagination) + OAuth2 JWT + `GOOG4-RSA-SHA256` V4 signed URLs (completely separate from Firebase production deployment, which remains ON HOLD).
- **Fail-Closed**: `probeReadiness()` returns `ok: false` whenever `ORIV_ARTIFACT_BUCKET` (validated by strict bucket regex) or provider credentials are absent, or when connectivity probe fails.

---

## 2. Security & Integrity Controls

| Control | Enforcement |
| :--- | :--- |
| **Path Confinement** | `SAFE_BUILD_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/` and `SAFE_FILE_NAME_RE = /^[a-zA-Z0-9._-]{1,96}$/`; all objects strictly confined to `{prefix}/{buildId}/{fileName}`. |
| **Private Access Only** | Uploads set `Cache-Control: private, no-store, max-age=0` and optional `x-amz-server-side-encryption`. Public bucket access is never used. |
| **Authenticated Downloads** | `GET /api/builds/[id]/artifacts` enforces `resolveBuildCallerStrict()` + `job.userId === caller.uid` before reading bytes or issuing a signed URL. |
| **Short-Lived Signed URLs** | `?signedUrl=1` clamps `expiresInSeconds` strictly to `[30, 300]` seconds (default `120s`) and binds `response-content-disposition=attachment` + `response-content-type`. |
| **SHA-256 Verification** | Computed on worker packaging, stored in `x-amz-meta-sha256` / `BuildJobRecord.artifacts`, and re-verified on download (`409 INTEGRITY_MISMATCH` on mismatch). |
| **Content-Type & Magic Validation** | Validates `.hex` (Intel HEX checksum + EOF), `.elf` (`0x7F ELF`), `.bin` (`0xE9` Espressif / `0xAA 0x50` `partitions.bin`), `.map` (GNU ld headers), `.json` (`build-report.json`). |
| **Size Limits** | `16 MB` single artifact cap (supports ESP32 ELF); `32 MB` total per-build cap. |
| **Interrupted-Upload Recovery** | If any object upload fails mid-build, `storeBuildArtifacts()` immediately calls `storage.deleteBuildObjects(buildId)` to clean partial objects and returns validation errors so the build never transitions to `COMPLETED`. |
| **Idempotent Persistence** | `writeObject()` verifies `HeadObject` `x-amz-meta-sha256` & size before redundant uploads. |
| **Retention & Pruning** | `ARTIFACT_RETENTION_MS = 6 hours`; `pruneExpiredBuilds()` deletes expired build prefixes. |
