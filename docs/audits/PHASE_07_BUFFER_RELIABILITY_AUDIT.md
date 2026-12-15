# ORI V STUDIO — PHASE 07 BUFFER & CONCURRENCY RELIABILITY AUDIT

**Audit Scope:** `server/editor/buffer.service.ts`, `server/editor/history.service.ts`, `server/editor/documents/document.service.ts`, `server/editor/completion.service.ts`, `server/editor/diagnostics.service.ts`, `server/editor/formatting.service.ts`, `server/editor/symbols.service.ts`, `server/editor/session.service.ts`, `server/editor/providers/index.ts`, `server/editor/validation.ts`, `server/editor/route-handlers.ts`, and all 15 route files under `app/api/projects/[id]/editor/**`.  
**Audit Type:** Targeted architecture verification, reliability threat modeling, and adversarial data-loss/concurrency test verification.  
**Firebase Deployment Status:** ON HOLD (no production changes, no rule/index deployments).

---

## Executive Verdict

| Dimension | Current Status | Summary |
|---|---|---|
| **Buffer Deployment Model** | **Process-local in-memory `Map`** | `defaultEditorBufferManager` holds `Map<string, EditorBufferState>` in the Node.js process heap (`server/editor/buffer.service.ts`). |
| **Multi-Instance Safety** | **NOT SAFE without sticky routing** | Multiple Next.js server instances, autoscaled Cloud Run/serverless workers, or rolling restarts do **not** share open buffers or undo/redo stacks. |
| **All-Operations Same-Process Coupling** | **YES — Strict Heap Affinity Required** | Every document lifecycle, edit, undo/redo, save, and live-buffer language intelligence request relies on hitting the exact Node.js process holding `defaultEditorBufferManager`. |
| **Single-Process Data Integrity** | **Strong (with 2 medium gaps)** | Optimistic `expectedBufferRevision` checks (when supplied), dirty eviction protection (`BufferCapacityError`), external conflict detection, and mid-flight dirty preservation work reliably inside one process. |
| **Session Metadata Persistence** | **Durable in Firestore (`editorSessions`)** | Tabs, cursor positions, scroll offsets, split layout, and preferences are persisted transactionally in Firestore (`server/editor/firestore-adapter.ts`). Active text buffers and undo/redo history are **not** persisted there. |

**Bottom Line:** The Phase 07 editor backend is **safe only on a single long-lived Node.js process** (or strict session-sticky routing with graceful drain warnings), where unsaved edits remain at risk on process restart/crash until explicitly saved to Phase 05 VFS. It is **not safe for stateless multi-instance or serverless horizontal scaling** as currently deployed.

---

## Part A — In-Memory Buffer Reliability Analysis

### A.1 State Ownership & Coupling Verification

1. **`EditorBufferManager` (`server/editor/buffer.service.ts`)**
   - Exports module-level singleton `defaultEditorBufferManager = new EditorBufferManager()` backed by `private readonly buffers = new Map<string, EditorBufferState>()`, keyed by `${projectId}::${fileId}`.
   - Stores active text content, `lineOffsets`, SHA-256 `contentHash`, `baseVfsVersion`, `baseContentRevisionId`, incremental `bufferRevision`, `dirty` boolean, `externalConflictDetected` metadata, `undoStack`, and `redoStack`.
   - When `resolveCommonDeps()` in `server/editor/route-handlers.ts` omits an explicit `getBufferManager` override (the production Next.js route default), all 15 routes under `app/api/projects/[id]/editor/*` bind directly to this singleton inside the local V8 isolate.

2. **Undo/Redo History (`server/editor/history.service.ts`)**
   - `commitEditWithHistory`, `performUndo`, and `performRedo` mutate `buffer.undoStack` and `buffer.redoStack` (`HistoryEntry[]`, capped at `EDITOR_LIMITS.MAX_HISTORY_ENTRIES = 200`) strictly inside the in-memory `EditorBufferState`.
   - Zero persistence adapter exists for `undoStack` or `redoStack`.

3. **Language Intelligence Coupling (`providers/index.ts`, `completion.service.ts`, `diagnostics.service.ts`, `formatting.service.ts`, `symbols.service.ts`)**
   - `loadProjectVirtualFilesForAnalysis` reads `input.bufferManager.getBuffer(projectId, fileDoc.fileId)` first, falling back to Phase 05 VFS + Firebase Storage (`storage.getObject`) when no active buffer exists in **this process**.
   - As a result, TypeScript diagnostics, completions, hover, definitions, references, symbols, formatting, and code actions only reflect unsaved edits if routed to the exact instance holding the buffer.

4. **Session Store Boundary (`server/editor/session.service.ts`, `server/editor/firestore-adapter.ts`)**
   - `editorSessions` stores UI workspace session metadata (`activeFileId`, `openTabs`, `perFileViewStates`, `splitLayout`, `preferences`, `version`) via Firestore transactions (`runTransaction`), not document buffer text or undo stacks.

---

### A.2 Failure Mode Matrix (Scenarios 1–8)

| # | Scenario | Observed System Behavior | Risk / Impact |
|---|---|---|---|
| **1** | **Multiple concurrent Next.js server instances** | Instance A and Instance B maintain independent `buffers` Maps. Opening `index.ts` on A does not register it on B. Re-opening on B creates a second independent `bufferId` starting from VFS `rev=1`. | **High (Split-brain).** Divergent edits overwrite or trigger 409 VFS conflicts on save depending on save order. |
| **2** | **Requests routed to different instances** | Client opens/edits on Instance A, then `POST /edits`, `/undo`, `/redo`, `/save`, or `GET /documents/[fileId]` hits Instance B -> returns `404 DOCUMENT_NOT_OPEN`. | **High.** Active editing session breaks unpredictably behind round-robin load balancers. |
| **3** | **Server process restart (clean deploy/recycle)** | Clean `EditorBufferManager` initializes empty. All dirty unsaved edits and **all** undo/redo stacks (even for already-saved files) are permanently lost. | **High (Data loss for unsaved work).** Saved files reload cleanly from VFS, but unsaved changes vanish silently. |
| **4** | **Worker / container crash (e.g., OOM kill)** | Identical to restart: in-memory dirty buffers and undo/redo history vanish immediately. Even if a prior save failed transiently (`lastSaveError` retained in RAM), crashing before retry loses the unpersisted buffer. | **High (Data loss).** Verified in `Audit C.5`. |
| **5** | **Concurrent edits** | **Across instances:** impossible without hitting same heap (`404` or split-brain). **Single instance WITH `expectedBufferRevision`:** second edit cleanly fails with `409 BUFFER_REVISION_CONFLICT`. **Single instance WITHOUT `expectedBufferRevision`:** `applyEditsRequestSchema` makes `expectedBufferRevision` optional (`validation.ts:86`), so concurrent requests apply sequentially against shifted line/column coordinates, risking unintended placement. | **Medium.** Callers can accidentally corrupt coordinates if they omit `expectedBufferRevision`. |
| **6** | **Concurrent autocomplete & diagnostics requests** | **On the owning instance:** safe in Node's single-threaded event loop (`loadProjectVirtualFilesForAnalysis` reads live synchronous `buffer.content` before async awaits; TS language service runs synchronously per request). **On another instance:** silently falls back to last-saved Phase 05 VFS content, returning false clean diagnostics or stale completions with HTTP `200`. | **High (Silent stale intelligence).** Verified in `Audit C.1` & `Audit C.3`. |
| **7** | **Buffer eviction** | `MAX_OPEN_BUFFERS_PER_PROJECT = 24`. When a 25th file opens, `openOrGetBuffer` selects only `!b.dirty` sorted by `lastAccessedAt` (clean LRU). If all 24 open buffers are dirty, throws `BufferCapacityError` -> `409 BUFFER_CAPACITY_EXCEEDED` without discarding unsaved edits. However, evicting a clean buffer destroys its `undoStack`/`redoStack`, and the 24-buffer cap is enforced **per project** only—no global multi-project heap cap exists (`N` projects × 24 × 2 MB). | **Medium.** Clean history is discarded on LRU eviction; cross-project RAM growth is unbounded per worker. |
| **8** | **Dirty buffer recovery** | **In-process transient failure:** `saveEditorDocument` catches VFS errors/conflicts or Phase 06 autosave failures, calls `markSaveFailed`, preserves `dirty=true`, buffer content, and `undoStack`. Mid-flight edits during async Storage upload keep `dirty=true` because `markBufferSaved` checks `buffer.contentHash !== input.newContentHash`. **Across process restart:** zero recovery exists. | **Medium (Safe in-process, 0% recovery across restarts).** |

### A.3 Additional Implementation Gaps Discovered During Audit

1. **Optional Optimistic Lock (`server/editor/validation.ts:86`)**: `expectedBufferRevision` is `.optional()` on `applyEditsRequestSchema`, `undoRedoRequestSchema`, `saveDocumentRequestSchema`, `formatDocumentRequestSchema`, and `codeActionsRequestSchema`. Making it required on edit/undo/redo/format-apply eliminates silent coordinate drift on single-instance concurrency.
2. **Non-Transactional Phase 05 -> Phase 06 Save Boundary (`server/editor/documents/document.service.ts:586-709`)**: `saveEditorDocument` writes Phase 05 VFS + Storage first, clears `buffer.dirty`, records activity, and **then** invokes Phase 06 `executeProjectAutosave`. If Phase 06 fails (e.g., `409 PROJECT_VERSION_CONFLICT`), VFS has already committed (`vfsSaved: true`), yet `markSaveFailed` runs and the route returns non-2xx (`409`/`500`) while `buffer.dirty` is already `false` (assuming no mid-flight edits). Callers must inspect `vfsSaved: true` to distinguish partial commit from total failure.
3. **Programmatic Snapshot Retention Dependency (`document.service.ts:599-601`)**: All HTTP route handlers pass `persistenceStore` to `saveEditorDocument`, preserving snapshot-referenced Storage blobs. However, if internal/background callers invoke `saveEditorDocument` with `persistenceStore: null` (default), `isStorageKeyProtectedBySnapshots` is skipped and `updateFileContent` deletes prior Storage revision blobs, breaking subsequent `restoreProjectFromSnapshot` calls (discovered live while constructing `Audit C.6`).
4. **No Cross-Project Global Buffer Memory Cap**: `EDITOR_LIMITS.MAX_OPEN_BUFFERS_PER_PROJECT = 24` limits one project to ~48 MiB of raw buffer text (24 × 2 MiB), excluding `undoStack` deltas (up to 200 entries/buffer) and TypeScript LS snapshot allocations, with no total-process LRU across projects.

---

## Part B — Recommended Architecture Comparison

Per audit scope, **do not store every keystroke in Firestore**—Firestore's per-document 1 write/sec sustained contention limit, document write pricing, and network RTT make it unsuitable for keystroke-rate operational buffering.

### Option 1 — Dedicated Persistent Editor Worker (Sticky WebSocket / RPC Stateful Service)

- **Design:** Extract buffer management (`EditorBufferManager`), undo/redo stacks, and the TypeScript LanguageService cache from stateless Next.js route handlers into a dedicated stateful Node.js editor worker process/service per project shard (keyed consistently by `projectId`), backed by local memory + periodic compact WAL/dirty-checkpoint flush to Redis or GCS/Storage on idle/shutdown.
- **Reliability:** High. Zero split-brain for a given `projectId`; TypeScript compiler host stays warm across requests instead of rebuilding from scratch on every API call. Combined with idle/SIGTERM WAL checkpointing, dirty buffers survive controlled deployments.
- **Latency:** Very low (`< 2–10 ms` edit/completion/diagnostic round-trip over persistent internal RPC/WS without re-reading VFS/Storage or re-initializing `ts.createLanguageService` per keystroke).
- **Concurrency Behavior:** Deterministic single-writer serialization per `(projectId, fileId)` inside the project's worker event loop + mandatory `expectedBufferRevision`.
- **Operational Complexity:** High. Requires consistent-hash routing by `projectId`, worker lifecycle/health management, lease failover on crash, and separate deployment outside standard serverless Next.js hosting.
- **Cost Implications:** Moderate baseline fixed cost (always-on worker instances instead of scale-to-zero Next.js functions), low per-keystroke variable cost (no DB write per edit).
- **Recovery Strategy:** On graceful shutdown (`SIGTERM`), flush dirty buffers + serialized `undoStack` snapshots to Redis/Storage; on crash, re-hydrate from last periodic checkpoint (e.g., 2–5s debounce checkpoint) plus Phase 05 VFS baseline.

### Option 2 — Shared Buffer State Store with Atomic Versioning (Redis / Memorystore + Periodic Checkpoint)

- **Design:** Keep Next.js routes stateless/horizontally scalable and store active buffer snapshots, `bufferRevision`, `dirty` flags, and bounded `undoStack`/`redoStack` in **Redis (Cloud Memorystore)** keyed by `editor:buf:{projectId}:{fileId}` using Lua CAS scripts (or `WATCH`/`MULTI` + short distributed lock per document) for atomic `expectedBufferRevision` increments—**never** per-keystroke Firestore writes. Phase 05 VFS + Storage remain authoritative persisted truth; `editorSessions` stays in Firestore.
- **Reliability:** High across multi-instance Next.js deployments and rolling restarts. Any Next.js worker instance serves `/edits`, `/undo`, `/redo`, `/diagnostics`, and `/save` identically. Redis AOF/persistence or dual-checkpointing protects dirty buffers across Next.js pod crashes.
- **Latency:** Low (`1–5 ms` Redis round-trip + serialization overhead for buffer text up to 2 MiB; language intelligence routes still pay cold `ts.createLanguageService` cost unless cached locally by `contentHash`).
- **Concurrency Behavior:** Strongly safe across multiple instances via atomic Redis Lua compare-and-swap on `bufferRevision`; concurrent edits with stale revisions receive `409 BUFFER_REVISION_CONFLICT` deterministically across all pods.
- **Operational Complexity:** Medium. Requires provisioning Redis/Memorystore + VPC connector, Lua CAS operations, and TTL/eviction rules for clean vs dirty buffers (never TTL-evicting dirty buffers silently).
- **Cost Implications:** Moderate (~$35–$100/mo managed Redis baseline + VPC networking), but avoids per-keystroke Firestore write billing entirely.
- **Recovery Strategy:** Next.js pod crash/restart causes zero buffer or undo loss (state lives in Redis). Redis failover recovers via replica promotion + client-side unsaved copy reconciliation / periodic debounced draft checkpoint to Storage if needed.

### Option 3 — Single-Instance Deployment with Documented Limitations (Current State Hardened)

- **Design:** Run Next.js (`next start` standalone or single container) pinned to **exact instance count = 1**, enforce `expectedBufferRevision` on all mutation routes, add a global LRU cap across projects for clean buffers, and rely on client-side Monaco undo/dirty state as local backup with explicit `saveEditorDocument` checkpoints into Phase 05 VFS + Phase 06.
- **Reliability:** Acceptable **only** for single-node/early-stage deployments with a single live writer; unsafe under autoscaling (`max-instances > 1`) or crash recovery of unsaved server-only buffers.
- **Latency:** Minimal (`< 1 ms` in-process `Map` lookup).
- **Concurrency Behavior:** Safe against corruption within one Node event loop **once `expectedBufferRevision` is made required**; fails across >1 instance (`404 DOCUMENT_NOT_OPEN` or split-brain).
- **Operational Complexity:** Very low (no Redis, no consistent-hash worker mesh).
- **Cost Implications:** Lowest ($0 extra state infrastructure).
- **Recovery Strategy:** No server-side recovery of dirty buffers across crashes/restarts; client Monaco editor holds local model state and re-opens + replays/saves via `/documents` + `/edits` or `/save` when server restarts (must warn users of unsaved work loss on server disconnect).

### Architecture Recommendation

**Two-Stage Path (Pragmatic Immediate + Production Scale Target):**

1. **Immediate (Before Production Multi-Instance / Phase 08+):** Do **not** auto-migrate yet, and do **not** write keystrokes to Firestore. Enforce **Option 3** as an explicit operational guardrail today (single Next.js instance topology), paired with 3 small low-risk code hardenings:
   - Make `expectedBufferRevision` required on `/edits`, `/undo`, `/redo`, and mutating `/format` / `/code-actions` calls.
   - Move single-keystroke high-frequency typing/undo ergonomics cleanly onto the client Monaco model (Phase 08 UI integration), flushing debounced batches / checkpoints rather than relying on server memory as primary keystroke storage.
   - Add a global server memory budget (evicting clean buffers across all projects) and tighten the Phase 05 VFS + Phase 06 autosave failure status contract.
2. **Production Horizontal Scaling Target:** Adopt **Option 2 (Redis / Memorystore Shared Buffer Store with Lua CAS on `bufferRevision`)** if server-authoritative multi-instance editing is preserved, **or** transition into **Option 1 (Dedicated Project-Sharded Editor Worker)** if real-time multi-user CRDT/OT collaboration and persistent warm TypeScript LanguageService performance become core requirements.

---

## Part C — Data-Loss & Concurrency Test Suite Results

Implemented in `/features/editor/editor-reliability-audit.test.ts` (executed via `npx tsx --test features/editor/editor-reliability-audit.test.ts` and `npx tsx --test features/editor/*.test.ts`):

| Test Case | What It Proves (No Mocked Distributed Correctness) | Result |
|---|---|---|
| **Audit C.1** | Cross-instance buffer visibility: Instance B returns `404 DOCUMENT_NOT_OPEN` for edits/state and silently analyzes stale VFS content (0 errors) for diagnostics while Instance A holds unsaved TypeScript errors. | **PASS** |
| **Audit C.2** | Stale versions rejected cleanly (`409 BUFFER_REVISION_CONFLICT`, `409 FILE_VERSION_CONFLICT`, `409 SESSION_VERSION_CONFLICT`) across buffers, VFS, and Firestore sessions. | **PASS** |
| **Audit C.3** | Single-instance concurrency: optimistic `expectedBufferRevision` cleanly blocks racing edits (`409`); omitting `expectedBufferRevision` allows coordinate drift; concurrent diagnostics/completions read live mutated buffer. | **PASS** |
| **Audit C.4** | Restart undo/redo loss: process restart (fresh `EditorBufferManager`) wipes undo/redo stacks (`canUndo=false`, `undoDepth=0`, `409 NOTHING_TO_UNDO`) even for saved documents. | **PASS** |
| **Audit C.5** | Dirty buffer recovery: transient VFS/Storage failure preserves dirty content, `lastSaveError`, and `undoStack` in-process, whereas a worker crash before retry permanently loses unsaved edits. | **PASS** |
| **Audit C.6** | External Phase 06 snapshot restore reconciliation: `reconcileProjectBuffersAfterExternalChange` auto-reloads clean buffers and flags dirty buffers as `externalConflictDetected=true` without clobbering unsaved edits (and surfaced the requirement to pass `persistenceStore` into `saveEditorDocument` so snapshot Storage blobs remain protected). | **PASS** |
| **Audit C.7** | Concurrent autosave/VFS/mid-flight edits: VFS CAS permits exactly 1 winner (`409 FILE_VERSION_CONFLICT` to loser); Phase 05 commit + Phase 06 `409` conflict accurately surfaces `vfsSaved: true` split boundary; mid-flight edit during async Storage `putObject` preserves `dirty: true` via hash comparison. | **PASS** |

All **18/18 tests** across `features/editor/*.test.ts` pass (`0` failures).
