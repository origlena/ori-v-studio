# Ori V Studio — Code Editor Backend Architecture

## 1. Layered Dependency Flow

```
Next.js App Router (app/api/projects/[id]/editor/**/route.ts)
  └── server/editor/route-handlers.ts  (Auth, CSRF, Param Validation, 503 Fail-Closed)
        ├── Document & Buffer Layer
        │     ├── server/editor/documents/document.service.ts
        │     ├── server/editor/buffer.service.ts
        │     ├── server/editor/operations.service.ts
        │     └── server/editor/history.service.ts
        ├── Language & Intelligence Layer
        │     ├── server/editor/language.service.ts
        │     ├── server/editor/providers/registry.ts
        │     ├── server/editor/providers/typescript.provider.ts
        │     ├── server/editor/providers/json.provider.ts
        │     ├── server/editor/providers/css.provider.ts
        │     ├── server/editor/providers/fallback.provider.ts
        │     ├── server/editor/completion.service.ts
        │     ├── server/editor/diagnostics.service.ts
        │     ├── server/editor/formatting.service.ts
        │     └── server/editor/symbols.service.ts
        └── Session Persistence & Cross-Phase Bridges
              ├── server/editor/session.service.ts <-> editorSessions (Firestore)
              ├── Phase 05 VFS & Storage (readFileContent, updateFileContent)
              └── Phase 06 Persistence (executeProjectAutosave, isStorageKeyProtectedBySnapshots)
```

---

## 2. Live Buffer vs. Persisted Truth Boundary

| Layer | Authoritative Role | Source of Truth |
|---|---|---|
| **Working Text State** | Unsaved edits, undo/redo history, CRLF/LF tracking, line offsets | `EditorBufferManager` (in-memory per-project isolated buffers) |
| **Persisted File Content** | Saved bytes, SHA-256 checksum, `crev_*` revisions, optimistic VFS version | Phase 05 `projectFiles` + Firebase Storage |
| **Project Checkpoints** | Autosave operation log, immutable snapshots, pre-restore safety | Phase 06 `projectSnapshots` + `projectSyncStates` |
| **IDE Session Layout** | Active file tab, pinned tabs, scroll/cursor view states, split pane layout, editor prefs | Firestore `editorSessions` collection |

When intelligence endpoints execute (`completions`, `hover`, `diagnostics`, `symbols`, `definition`, `references`, `format`, `code-actions`), `loadProjectVirtualFilesForAnalysis` merges **active open editor buffers first** over persisted VFS + Storage files so unsaved user typing immediately drives TypeScript type checking, member completion, and cross-file navigation without requiring disk saves.

---

## 3. Undo/Redo Coordinate Calibration Invariant

When applying a multi-edit batch `[E1, E2, ...]` in a single request:
1. All ranges are strictly bounds-checked against original document line offsets (`positionToOffsetStrict`).
2. Overlapping or duplicate spans are rejected atomically (`OVERLAPPING_EDIT_OPERATIONS`).
3. Edits are spliced in **descending document offset order** so earlier offsets never shift before processing.
4. `appliedRecords` and `inverseRecords` are emitted with **post-edit line/column coordinates** computed via cumulative length deltas in ascending order, guaranteeing that multi-line batch undo/redo restores exact byte-for-byte text even when upstream edits insert or delete lines.
