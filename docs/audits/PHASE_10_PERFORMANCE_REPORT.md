# ORI V STUDIO — Phase 10 Performance & Scalability Report

**Date:** December 16, 2026  
**Branch:** `feat/client-hardware-runtime`  
**Measurement Host:** Android Termux ARM64 (`Node.js v24.23.0`)  
**Test Harness:** `features/compiler/compiler-phase10.test.ts` (real TCP RESP2 + real HTTP SigV4 S3 test servers + `CompilerWorkerDaemon` + `MockCompilerIsolationProvider`)

---

## 1. Measured Distributed Queue & Worker Reliability Results

| Benchmark / Scenario | Measured Result | Scope / Conditions |
| :--- | :--- | :--- |
| **8 Concurrent Multi-User Builds (4 users)** | **8/8 `COMPLETED` in 978 ms** | Real TCP RESP2 Redis queue + `CompilerWorkerDaemon` + HTTP SigV4 S3 upload (`MockCompilerIsolationProvider` 15 ms simulated compile delay) |
| **Average Queue Wait Latency** | **409 ms** | Measured from `enqueue` to `claimNextJob` across 8 concurrent submissions serialized by `MAX_USER_CONCURRENT_BUILDS = 1` & `MAX_CONCURRENT_BUILDS` |
| **Average Build Execution Duration** | **56 ms** | Includes adapter pipeline, SHA-256 verification, and HTTP S3 artifact + `build-report.json` upload |
| **Process Memory Footprint (RSS)** | **152 MB** | `process.memoryUsage().rss` at completion of concurrent batch |
| **Queue & Active Cleanup Post-Batch** | **0 queued / 0 active** | Verified via `getBuildQueueMetrics()` after completion |
| **Per-User Queue Backpressure** | **`429 USER_QUEUE_LIMIT_REACHED`** | Enforced atomically on 4th pending build (`MAX_USER_QUEUED_BUILDS = 3`) |
| **Worker Crash Recovery & DLQ** | **100% recovered** | Expired worker lease re-queued on attempt 0 (`retried=2`), dead-lettered on exhausted retry (`WORKER_CRASH_RECOVERED` in `{prefix}:dlq`) |
| **Cross-Instance SSE Reconnection (`Last-Event-ID`)** | **Zero lost/duplicate frames** | App Instance B replayed strictly `seq > 1` monotonically after Instance A enqueue & worker completion (`429.66 ms` full E2E test) |
| **Cross-Instance Cancellation Cleanup** | **`CANCELLED` within <100 ms** | App Instance B `POST /cancel` propagated via Redis Pub/Sub to abort active worker compilation |
| **Interrupted S3 Upload Rollback** | **0 orphaned objects** | Failing `PutObject` on `firmware.elf` deleted prior `firmware.hex` automatically |

---

## 2. Resource Limits & Horizontal Scaling Model

- **AVR Container Limits**: `512 MB` RAM (`--memory-swap=512m`), `1.0` CPU, `64` PIDs, `128 MB` tmpfs, `35s` timeout.
- **ESP32 Container Limits**: `1024 MB` RAM (`--memory-swap=1024m`), `1.5` CPU, `96` PIDs, `192 MB` tmpfs, `60s` timeout.
- **Redis Memory Bounds**: Streams capped at `500` events/build (`6h` TTL), job records `6h` TTL, user history ZSET capped at `100` builds (`24h` TTL), DLQ capped at `200` entries, idempotency keys `10m` TTL.

---

## 3. Scope Distinction

- **Measured on Local TCP/HTTP Test Servers**: Queue throughput, backpressure, crash recovery, SSE replay, cancellation propagation, S3 SigV4 upload/download, and worker daemon health probes were executed over real local TCP sockets and HTTP requests with `MockCompilerIsolationProvider` simulating compiler execution.
- **Live Cloud Toolchain & Production Load**: Live Linux container compilation (`arduino-cli`, `avr-gcc`, `xtensa-esp32-elf-gcc`) was verified in GitHub Actions (`compiler-worker-build.yml`); uncontrolled load testing against live cloud production was intentionally NOT run.
