# Editor Buffer Lifecycle & Synchronization Operations

## 1. Document State Transitions

```
[Closed] --POST /documents--> [Open / Clean (dirty: false)]
   ^                                |          ^
   | DELETE /documents/[fileId]     | edit     | POST /save (VFS + Storage OK)
   | (if dirty: requires force=true)|          |
   |                                v          |
   +---[force=true]----------- [Open / Dirty (dirty: true)]
```

### Capacity & Eviction Policy
- Per-project soft cap: `MAX_OPEN_BUFFERS_PER_PROJECT = 24`.
- When opening a 25th file in a project, `EditorBufferManager` evicts the **least-recently-accessed clean buffer** (`dirty === false`).
- **Dirty buffers are never silently evicted.** If all 24 open buffers have unsaved edits, opening a new document fails cleanly with `409 BUFFER_CAPACITY_EXCEEDED`.
- Maximum single text buffer size: `MAX_BUFFER_BYTES = 1 MiB` (`413 BUFFER_SIZE_LIMIT_EXCEEDED`).

---

## 2. Optimistic Concurrency & Conflict Handling

Two independent revision counters prevent silent overwrites:
1. **`bufferRevision`** (monotonic integer incremented per edit, format, code-action, undo, redo, or VFS reload): Passed optionally as `expectedBufferRevision` to `edits`, `undo`, `redo`, `format`, `code-actions`, and `save`. Stale client requests fail with `409 BUFFER_REVISION_CONFLICT`.
2. **`baseVfsVersion`** (Phase 05 `projectFiles.version` at load/last-save): Passed on `saveEditorDocument` to `updateFileContent`. If VFS mutated concurrently, save aborts with `409 FILE_VERSION_CONFLICT`, marks `externalConflictDetected = true` + `lastSaveError`, and **preserves dirty buffer content and undo history**.

---

## 3. External Change & Snapshot Restore Reconciliation

After an external VFS mutation or Phase 06 `restoreProjectFromSnapshot`, `reconcileProjectBuffersAfterExternalChange`:
- Automatically reloads **clean** open buffers to match the restored VFS content & version.
- Never overwrites **dirty** open buffers; flags `externalConflictDetected = true` and `externalVfsVersion` until saved with explicit version or discarded via `forceReload: true`.
- Closes clean buffers whose backing VFS file was deleted.
