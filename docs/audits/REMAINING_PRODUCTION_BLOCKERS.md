# ORI V STUDIO — Remaining Production Blockers

**Last Updated:** December 16, 2026

| Blocker | Severity | Scope | Required Operator Action |
| :--- | :--- | :--- | :--- |
| **1. Production Compiler Worker Deployment** | Medium | Cloud Compilation | Deploy `workers/compile-worker/Dockerfile` on a Linux host/runner with Docker/OCI (`ORIV_COMPILER_ISOLATION_MODE=container`). Local Android Termux dev host lacks Docker, so live compilation is verified in GitHub Actions CI rather than on the dev host. |
| **2. Managed Redis (`BullMQ`) Provisioning** | Medium (Multi-Instance) | Distributed Build Queue | For multi-replica Cloud Run / Kubernetes deployment, provision managed Redis and set `ORIV_QUEUE_BACKEND=redis` + `ORIV_REDIS_URL`. Single-instance mode uses `InMemoryQueueBackendAdapter` (non-distributed). |
| **3. Cloud Object Storage Binding** | Medium (Multi-Instance) | Artifact Persistence | Bind GCS / S3 client in `CloudObjectArtifactStorage` and set `ORIV_ARTIFACT_STORAGE_MODE=cloud` + `ORIV_ARTIFACT_BUCKET` for multi-instance artifact sharing. |
| **4. Firebase Production Deployment ON HOLD** | Hold (Policy) | Auth / Firestore / Storage | Firebase Admin credentials are not configured locally and production deployment remains intentionally ON HOLD per release policy. |
| **5. RP2040 Cloud Compilation Toolchain** | Low / Feature Gap | Cloud Compiler | RP2040 executes UF2/BIN in the browser (`rp2040js`), while cloud compilation for `rp2040-pico` is not yet provisioned in `workers/compile-worker/Dockerfile`. Users can upload local `.uf2`/`.bin` binaries directly. |
| **6. ESP32 / STM32 Browser Execution** | Known Limitation | Browser Emulator | Intentionally marked `UNSUPPORTED_IN_BROWSER` (`Unsupported target`); ESP32 cloud compilation works, while browser execution requires a future lightweight Xtensa LX6 WASM core. |
