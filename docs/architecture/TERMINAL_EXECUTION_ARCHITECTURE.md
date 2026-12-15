# ORI V STUDIO — Terminal & Execution Engine Architecture (Phase 08)

**Document Version:** 1.0.0  
**Phase:** Phase 08 — Terminal & Execution Engine  
**Status:** Implemented Locally & Regression Tested (Fail-Closed `DisabledSandboxIsolationProvider` Default; Production Release Blocked on Container Runtime Verification & CI `next build` Gate)  
**Firebase Collection / Index Invariant:** Preserved at **31 collections / 35 composite indexes** (production Firebase deployment strictly ON HOLD)

---

## 1. End-to-End Execution Pipeline

```
Client UI (StudioBottomDock -> TerminalPanel / useTerminalExecution / terminal-client)
  │  POST /api/terminal/executions  (Firebase ID Token / HttpOnly Cookie + Same-Origin CSRF)
  ▼
Authenticated Route Layer (server/terminal/route-handlers.ts)
  ├── Phase 01 Auth Guard, Rate Limit, Same-Origin CSRF, 503 if Firebase Admin unconfigured
  ├── Strict Zod Validation (server/terminal/validation.ts)
  └── TerminalExecutionManager (server/terminal/execution/execution-manager.ts)
        │
        ├── 1. Command Allowlist & Arg Resolution (server/terminal/security/command-validator.ts)
        ├── 2. Project + Workspace Ownership & Active Status (server/terminal/security/permissions.ts)
        ├── 3. Mandatory Sandbox Capability Probe (resolveDefaultIsolationProvider -> probeCapabilities)
        │        └── Default: DisabledSandboxIsolationProvider -> HTTP 503 TERMINAL_ISOLATION_UNAVAILABLE
        ├── 4. Per-User Fair FIFO Queue & Concurrency Governor (TerminalQueueManager: 2 active, 5 queued)
        ├── 5. Execution Registry State Machine (QUEUED -> STARTING -> RUNNING -> terminal)
        ├── 6. VFS Workspace Materialization (materializeProjectWorkspace: SHA-256 + no-symlink confinement)
        ├── 7. Secret-Free Environment Construction (buildIsolatedExecutionEnv)
        ├── 8. Process Lifecycle + Hang Grace Timeout (TerminalProcessManager -> TerminalIsolationProvider)
        ├── 9. Server-Side Timeout & Output Monitor (TerminalResourceMonitor: 60s / 1 MiB)
        ├── 10. Bounded SSE Stream & Replay (TerminalOutputStreamService + TerminalStreamSessionManager)
        └── 11. Sanitized History & Project Audit Log (TerminalHistoryService + projectActivity)
```

---

## 2. Isolation Provider Abstraction & Fail-Closed Design

`TerminalIsolationProvider` (`server/terminal/execution/isolation-provider.ts`) decouples execution scheduling from host execution privileges:

1. **`DisabledSandboxIsolationProvider` (`server/terminal/execution/disabled-sandbox.provider.ts`) — Production Default**
   - Always reports `available: false`, `isolationLevel: 'NONE_DISABLED'`, and fails closed with HTTP `503 TERMINAL_ISOLATION_UNAVAILABLE`.
   - Never falls back to `child_process.spawn` on the host OS.
2. **`ContainerSandboxIsolationProvider` (`server/terminal/execution/container-sandbox.provider.ts`) — Opt-In Linux Hardened Container**
   - Enabled only when `ORIV_TERMINAL_SANDBOX_MODE=container` and `ORIV_TERMINAL_SANDBOX_IMAGE` matches `SAFE_IMAGE_RE`.
   - Probes `docker info --format '{{json .}}'` prior to accepting any job and requires `OSType === 'linux'`, `MemoryLimit === true`, `PidsLimit === true`, and `CpuCfsQuota === true`. Missing any single capability triggers fail-closed `503 TERMINAL_ISOLATION_UNAVAILABLE`.
   - Launches ephemeral non-root containers (`--rm --init --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges:true --user 65532:65532 --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m --memory --memory-swap --cpus --pids-limit`) with `shell: false`.
3. **`MockIsolationProvider` (`server/terminal/execution/mock-isolation.provider.ts`) — Tests Only**
   - Explicitly throws `MockIsolationProviderNotAllowedError` if instantiated under `NODE_ENV === 'production'` or without `allowInTestHarness: true`. Never registered by `resolveDefaultIsolationProvider()`.

---

## 3. Command Allowlisting & Workspace Materialization

- **No Arbitrary Shell (`bash -c`, `sh -c`):** Every request resolves through `ALLOWED_TERMINAL_COMMANDS` in `server/terminal/security/command-validator.ts`:
  - Read-only (`READ` project permission): `workspace.ls`, `workspace.cat`, `workspace.tree`, `workspace.pwd`, `workspace.grep`, `workspace.stat`, `node.version`.
  - Write/check (`WRITE` project permission): `node.check`, `typescript.typecheck`, `python.syntax`, `arduino.verify`.
- **Materialization Integrity (`server/terminal/execution/workspace-materializer.ts`):**
  - Loads Phase 05 VFS directories/files (or legacy `project.files` fallback), checks `contentHash` SHA-256 digests, enforces workspace caps (`500` files, `32 MiB`), validates relative paths (blocking traversal, null bytes, Windows drive letters, URL-encoded escapes), verifies zero symlinks inside the staging directory (`assertNoSymlinksInDirectory`), and registers idempotent `cleanup()` on all exit, crash, and cancellation paths.

---

## 4. Lifecycle State Machine & Bounded Streaming

- **Strict State Machine (`TerminalExecutionRegistry`):**
  - Allowed forward transitions:
    - `QUEUED -> STARTING | CANCELLED | FAILED`
    - `STARTING -> RUNNING | COMPLETED | FAILED | CANCELLED | TIMED_OUT | RESOURCE_LIMIT_EXCEEDED`
    - `RUNNING -> COMPLETED | FAILED | CANCELLED | TIMED_OUT | RESOURCE_LIMIT_EXCEEDED`
    - All terminal states are immutable (`409 INVALID_STATE_TRANSITION`).
  - Bounded retention: `MAX_IN_MEMORY_EXECUTIONS = 200`, 30-minute completed TTL eviction.
- **SSE Streaming & Reconnection (`TerminalOutputStreamService` & `TerminalStreamSessionManager`):**
  - Per-execution monotonic sequence numbers (`seq`), SSE `id:` frames, and replay cursor resolution via `?afterSeq=<n>` or `Last-Event-ID`.
  - Output capped at `1 MiB` (`1024 * 1024` bytes) and `2,000` chunks with deterministic `[output truncated ...]` marker.
  - Bounded stream connections: `16` subscribers per execution, `10` active streams per user, `200` global SSE connections, periodic `execution.heartbeat` frames, and automatic cleanup on disconnect or terminal completion.

---

## 5. HTTP API Surface

All five routes under `app/api/terminal/` share `server/terminal/route-handlers.ts` and `Cache-Control: no-store`:

| Method & Path | Auth & CSRF | Purpose |
|---|---|---|
| `POST /api/terminal/executions` | Firebase Token / Cookie + CSRF + Rate Limit | Validates command, checks project/workspace access & sandbox readiness, enqueues execution (`201`). |
| `GET /api/terminal/executions/[executionId]` | Firebase Token / Cookie + Owner or Admin `READ` | Returns current lifecycle record & resource enforcement flags (`200`). |
| `POST /api/terminal/executions/[executionId]/cancel` | Firebase Token / Cookie + CSRF + Owner `CANCEL` | Idempotently cancels queued or active execution (`200`), with orphan-safe grace timeout. |
| `GET /api/terminal/executions/[executionId]/stream` | Firebase Token / Cookie + Owner or Admin `READ` | Streams SSE events (`execution.*`) with `afterSeq`/`Last-Event-ID` deduplication and heartbeats. |
| `GET /api/terminal/history` | Firebase Token / Cookie + optional `projectId` `READ` | Returns bounded per-user scrubbed history entries and live `capabilities` status (`200`). |

*(Note: Frontend SSE consumes `/stream` via `fetch()` + `ReadableStream` + `parseSseFrameBuffer()` in `features/terminal/terminal-client.ts` so `Authorization: Bearer <idToken>` can accompany every request.)*

---

## 6. Resource Governance & Deployment Notes

- **Server-Side Limits (`TERMINAL_LIMITS`):** `60s` max timeout (`20s` default), `1 MiB` max output buffer, `4 KiB` max scrubbed history preview, `2` concurrent executions/user, `5` queued executions/user, `256 MiB` container RAM, `1.0` CPU, `32` PIDs.
- **Horizontal Scaling Note (Future Phase):** Execution registry, SSE stream buffers, and queue state are process-local in Phase 08 (matching Phase 07's single-instance `ORIV_EDITOR_DEPLOYMENT_MODE=single-instance` topology). Moving to multi-instance production scaling will require Redis/Memorystore or dedicated worker routing plus an approved `terminalExecutions` Firestore collection addition (currently deferred to preserve the 31-collection / 35-index invariant).
