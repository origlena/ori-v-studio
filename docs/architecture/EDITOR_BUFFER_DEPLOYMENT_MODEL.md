# Ori V Studio — Editor Buffer Deployment Model

**Status:** Active (Phase 07 Remediation Sprint)  
**Owner:** Code Editor & Backend Architecture Team  
**Related Audits:** `docs/audits/PHASE_07_BUFFER_RELIABILITY_AUDIT.md`, `docs/audits/PHASE_07_REMEDIATION_REPORT.md`  
**Firebase Production Deployment:** ON HOLD (no deployment triggered by this document)

---

## 1. Current Architecture & Hard Topology Contract

`defaultEditorBufferManager` (`server/editor/buffer.service.ts`) stores open document buffers, line-offset tables, `bufferRevision` counters, dirty markers, and in-memory undo/redo stacks in **process-local Node.js memory**.

Because of that state locality, Ori V Studio enforces a **strict single-instance deployment contract** for Phase 07:

| Dimension | Phase 07 Requirement |
|---|---|
| Active Topology | **Single-instance stateful Node.js server** (`ORIV_EDITOR_DEPLOYMENT_MODE=single-instance`, replicas = `1`) |
| Horizontal Autoscaling (`replicas > 1`) | **STRICTLY PROHIBITED** — rejected fail-closed with HTTP `503 EDITOR_TOPOLOGY_UNSUPPORTED` |
| Multi-Worker Node Cluster (`NODE_APP_INSTANCE > 0`, `WEB_CONCURRENCY > 1`) | **STRICTLY PROHIBITED** — rejected fail-closed with HTTP `503 EDITOR_TOPOLOGY_UNSUPPORTED` |
| Unpinned Serverless Runtimes (`K_SERVICE`, `VERCEL`, Lambda without `MAX_INSTANCES=1`) | **STRICTLY PROHIBITED** — rejected fail-closed with HTTP `503 EDITOR_TOPOLOGY_UNSUPPORTED` |
| Durable Source of Truth | **Phase 05 VFS + Firebase Storage** (`projectFiles` + `projects/{projectId}/vfs/{fileId}/{contentRevisionId}`) and **Phase 06 Persistence Engine** (`projectPersistenceJobs`, `projectSyncStates`, `projectSnapshots`) |
| Crash Recovery Scope | Bounded, deliberate, SHA-256-verified dirty buffer checkpoints in `editorSessions` (metadata + bounded draft content). **Per-keystroke Firestore writes are prohibited.** |
| Undo / Redo Across Restarts | **Explicitly NOT preserved across server restarts/crashes.** Undo/redo stacks live in memory for active editing sessions only. |

---

## 2. Runtime Guardrail Enforcement

`server/editor/deployment-guardrail.service.ts` exposes:

- `evaluateEditorDeploymentReadiness(env, options)`
- `assertEditorSingleInstanceTopology(env, options)`

Every editor route handler (`server/editor/route-handlers.ts`) runs the topology guardrail before processing document, intelligence, formatting, checkpoint, or recovery operations:

1. Checks `ORIV_EDITOR_DEPLOYMENT_MODE`: only `single-instance` (or unset local dev defaulting to single-instance with warning) is accepted. Values such as `multi-instance`, `clustered`, `horizontal-autoscale`, or `serverless` fail closed with HTTP `503 EDITOR_TOPOLOGY_UNSUPPORTED`.
2. Checks replica scaling variables (`ORIV_SERVER_REPLICAS`, `REPLICA_COUNT`, `WEB_CONCURRENCY`, `MIN_INSTANCES`, `MAX_INSTANCES`, `CLOUD_RUN_MIN_INSTANCES`, `CLOUD_RUN_MAX_INSTANCES`): any value `> 1` fails closed.
3. Checks cluster signals (`NODE_APP_INSTANCE != 0`, `ORIV_CLUSTER_MODE=true`): any clustered worker signal fails closed.
4. Checks managed serverless signals (`K_SERVICE`, `CLOUD_RUN_JOB`, `VERCEL`, `AWS_LAMBDA_FUNCTION_NAME`, `FUNCTIONS_TARGET`, `FUNCTION_NAME`): allowed ONLY if both `ORIV_EDITOR_DEPLOYMENT_MODE=single-instance` AND `MAX_INSTANCES=1` (or `CLOUD_RUN_MAX_INSTANCES=1` / `ORIV_SERVER_REPLICAS=1`).
5. Verifies Firebase Admin credentials when `requireFirebaseAdmin: true` is passed by startup checks.

---

## 3. Concurrency & Consistency Model Under Single-Instance Operation

1. **Mandatory Optimistic Buffer Revisioning:** All buffer-mutating operations (`edits`, `undo`, `redo`, mutating `format`, mutating `code-actions`, and `save`) MUST supply `expectedBufferRevision`. Missing or stale revisions return HTTP `409 BUFFER_REVISION_CONFLICT` with the server's `currentBufferRevision`.
2. **Per-Document Serialized Mutation Lock:** `EditorBufferManager` serializes asynchronous/concurrent mutations per `(projectId, fileId)` inside `mutateBufferAtomic(...)` / `runWithDocumentLock(...)`, guaranteeing check-and-mutate atomicity.
3. **Bounded Dirty Buffer Checkpointing (Workstream C):** Clients/orchestrators trigger deliberate checkpoints (never per keystroke) stored in owner-scoped `editorSessions`. Restores verify SHA-256 content hashes and integrity checksums, respect TTL expiration, and **never overwrite newer VFS file versions**.
4. **Partial-Commit Recovery (Workstream D):** If Phase 05 VFS commit succeeds during `saveEditorDocument` while Phase 06 autosave fails or conflicts, the failure is never reported as success (`ok: false`), the committed `contentRevisionId` / `storageKey` is checkpointed on a durable `projectPersistenceJobs` record, and idempotent retry/reconciliation resumes Phase 06 without duplicating VFS versions or deleting snapshot-protected Storage blobs.

---

## 4. Documented Limitations

- **Zero Multi-Instance Support:** Running more than one active process against the same project will split in-memory buffers; the runtime guardrail explicitly blocks known multi-instance configurations.
- **Undo/Redo Stack Volatility:** Process restart or eviction clears `undoStack` and `redoStack`. Dirty text content can be recovered from the latest deliberate checkpoint (if created before the crash), with explicit `undoHistoryLost: true` feedback.
- **Checkpoint Payload Budget:** To stay safely under Firestore's 1 MiB document ceiling inside `editorSessions`, checkpoints enforce per-file (`<= 512 KiB`) and per-session total (`<= 700 KiB`, max 8 files) bounds and TTL expiration (`72 hours`).

---

## 5. Future Migration Path (Phase 08+ — Not Implemented Here)

The buffer boundary in `server/editor/buffer.service.ts` (`EditorBufferManager`) is isolated behind service interfaces and per-document locks so Phase 08+ can migrate cleanly without breaking HTTP contracts or Phase 05/06 stores:

1. **Option 1 — Shared Atomic Buffer Store (e.g., Redis / Cloud Memorystore):**
   - Store active text buffers, line offsets, and atomic `INCR` / Lua CAS `bufferRevision` state in a low-latency shared in-memory store with persistence snapshots synced periodically to VFS/checkpoints.
   - Eliminates single-instance pinning and supports horizontal Next.js scaling.
2. **Option 2 — Dedicated Sticky Stateful Editor Worker (WebSocket / RPC):**
   - Keep Next.js routes stateless and route project-partitioned editing sessions (consistent hashing by `projectId`) to a dedicated long-lived editor/LSP worker process.
   - Preserves hot TypeScript `LanguageService` AST caches alongside active buffers and undo stacks.
