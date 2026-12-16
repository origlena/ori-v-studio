# ORI V STUDIO — Remaining Production Blockers

**Last Updated:** December 16, 2026

| Blocker | Severity | Scope | Required Operator Action |
| :--- | :--- | :--- | :--- |
| **1. Production Compiler Worker Deployment** | Medium | Cloud Compilation | Deploy `workers/compile-worker/Dockerfile` + `deploy/Dockerfile.worker-agent` on an isolated Linux host/runner with Docker/OCI (`ORIV_COMPILER_ISOLATION_MODE=container`, pinned `ORIV_COMPILER_WORKER_DIGEST`). Local Android Termux dev host lacks Docker, so live compilation is verified in GitHub Actions CI rather than on the dev host. |
| **2. Managed Redis Provisioning** | Medium (Multi-Instance) | Distributed Build Queue | `RedisRespClient` & `RedisDistributedQueueEngine` are implemented and verified over local TCP RESP2. Provision managed TLS Redis and set `ORIV_QUEUE_BACKEND=redis` + `ORIV_REDIS_URL=rediss://...` for multi-instance deployment. |
| **3. Cloud Object Storage Provisioning** | Medium (Multi-Instance) | Artifact Persistence | `CloudObjectArtifactStorage` (S3 SigV4 & GCS V4 signed URLs) is implemented and verified over local HTTP S3-interop. Provision a private S3/R2/GCS bucket and set `ORIV_ARTIFACT_STORAGE_MODE=cloud` + `ORIV_ARTIFACT_BUCKET` + IAM credentials. |
| **4. Firebase Production Deployment ON HOLD** | Hold (Policy) | Auth / Firestore / Storage | Firebase Admin credentials are not configured locally and production deployment remains intentionally ON HOLD per release policy. |
| **5. RP2040 Cloud Compilation Toolchain** | Low / Feature Gap | Cloud Compiler | RP2040 executes UF2/BIN in the browser (`rp2040js`), while cloud compilation for `rp2040-pico` is not yet provisioned in `workers/compile-worker/Dockerfile`. Users can upload local `.uf2`/`.bin` binaries directly. |
| **6. ESP32 / STM32 Browser Execution** | Known Limitation | Browser Emulator | Intentionally marked `UNSUPPORTED_IN_BROWSER` (`Unsupported target`); ESP32 cloud compilation works, while browser execution requires a future lightweight Xtensa LX6 WASM core. |
