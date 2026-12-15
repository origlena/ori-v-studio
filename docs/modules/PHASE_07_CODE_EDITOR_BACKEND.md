# Phase 07 — Code Editor Backend Module Specification

**Status:** COMPLETE (Local Backend & Tests Verified; Firebase Production Deployment ON HOLD)  
**Owner:** Ori V Studio Engineering  
**Depends On:** Phase 01 (Auth/CSRF/Rate Limiter), Phase 02 (RBAC), Phase 03 (Workspace), Phase 04 (Project), Phase 05 (VFS/Storage), Phase 06 (Project Persistence)

---

## 1. Overview

Phase 07 delivers the complete project-isolated Code Editor Backend across 13 subsystems (Modules A–M):

1. **Document Manager (`server/editor/documents/document.service.ts`)**: Loads non-binary files from Phase 05 VFS + Firebase Storage, validates permissions (`READ` / `WRITE`), prevents editing binary artifacts (`400 BINARY_FILE_NOT_EDITABLE`), tracks external VFS drift conflicts, supports `forceReload`, and guards unsaved dirty buffers on close (`409 UNSAVED_BUFFER_CHANGES`).
2. **Buffer Engine (`server/editor/buffer.service.ts`)**: Maintains project-isolated working copies with 1-based line offset tables, line-ending detection (`LF` / `CRLF`), SHA-256 tracking, `bufferRevision` increments, clean-only LRU eviction (`MAX_OPEN_BUFFERS_PER_PROJECT = 24`), and `BufferCapacityError` (`409`) protection when all open buffers have unsaved edits.
3. **Text Editing Operations (`server/editor/operations.service.ts`)**: Validates ranges strictly against line/column bounds (`INVALID_EDIT_RANGE`), rejects overlapping/duplicate edits atomically (`OVERLAPPING_EDIT_OPERATIONS`), enforces the 1 MiB text buffer cap (`413 BUFFER_SIZE_LIMIT_EXCEEDED`), applies batches in reverse offset order, and computes cumulative-delta post-edit inverse descriptors.
4. **Undo/Redo History (`server/editor/history.service.ts`)**: Coalesces contiguous single-line typing inserts/deletes inside a `1000ms` merge window, breaks merging on newlines/batch edits/`preventMerge`, clears redo on new edits, caps stack depth (`MAX_HISTORY_ENTRIES = 200`), and supports multi-step undo/redo with cursor restoration.
5. **Language Detection & Configuration (`server/editor/language.service.ts`)**: Detects 14 languages from extension/filename or explicit override and publishes bracket pairs, comments, indentation defaults, and truthful per-capability matrices (`FULL`, `SYNTAX_ONLY`, `LEXICAL_ONLY`, `UNSUPPORTED`).
6. **Pluggable Provider Registry (`server/editor/providers/`)**:
   - `TypeScriptLanguageProvider`: In-process `typescript.createLanguageService` over live open buffers + VFS project files.
   - `JsonLanguageProvider`: AST + `JSON.parse` diagnostics, JSONPath hover, AST key symbols, pretty formatting, manifest/literal suggestions.
   - `CssLanguageProvider`: Selector outline symbols, brace/comment/unclosed-string structural diagnostics, structural indent formatting, property completion/hover.
   - `FallbackLexicalLanguageProvider`: Honest `LEXICAL_ONLY` completions and `SYNTAX_ONLY` outline for Python, C/C++, Arduino, Markdown, HTML, YAML, and plain text; explicitly returns `supported: false` / `UNSUPPORTED` for compiler diagnostics, go-to-definition, and formatting without fake intelligence.
7. **Completions, Hover, Diagnostics, Formatting, Code Actions & Symbols (`completion.service.ts`, `diagnostics.service.ts`, `formatting.service.ts`, `symbols.service.ts`)**: Reads dirty open buffers ahead of saved VFS content, enforces caps, and integrates with buffer history (`applyToBuffer`, `applyActionId`).
8. **Editor Session Persistence (`server/editor/session.service.ts`, `firestore-adapter.ts`)**: Persists `editorSessions/{sessionId}` in Firestore with optimistic concurrency (`expectedVersion` -> `409 SESSION_VERSION_CONFLICT`), immutable field guards (`403`), automatic VFS stale-tab/viewState pruning on read/write, and owner/project deletion cleanup integration (`server/users/deletion.service.ts`).
9. **Phase 05 & Phase 06 Integration (`saveEditorDocument`, `reconcileProjectBuffersAfterExternalChange`)**: Atomically saves buffers into Phase 05 VFS (`crev_` + SHA-256 + snapshot storage-key protection + `PROJECT_UPDATED` audit log), optionally triggers Phase 06 `executeProjectAutosave`, preserves dirty buffers on any save error, and reconciles open buffers cleanly after external VFS writes or Phase 06 snapshot restores.

---

## 2. API Surface (`app/api/projects/[id]/editor/*`)

| Route | Methods | Purpose |
|---|---|---|
| `/api/projects/[id]/editor/documents` | `GET`, `POST` | List open buffers / open file into buffer |
| `/api/projects/[id]/editor/documents/[fileId]` | `GET`, `DELETE` | Inspect document buffer / close with dirty guard |
| `/api/projects/[id]/editor/documents/[fileId]/edits` | `POST` | Apply atomic range edit batch with history |
| `/api/projects/[id]/editor/documents/[fileId]/undo` | `POST` | Undo 1..50 history steps |
| `/api/projects/[id]/editor/documents/[fileId]/redo` | `POST` | Redo 1..50 history steps |
| `/api/projects/[id]/editor/documents/[fileId]/save` | `POST` | Save buffer to VFS/Storage + Phase 06 autosave |
| `/api/projects/[id]/editor/completions` | `POST` | Position-aware completions |
| `/api/projects/[id]/editor/hover` | `POST` | Type signature / docs / structural hover |
| `/api/projects/[id]/editor/definition` | `POST` | Cross-file go-to-definition |
| `/api/projects/[id]/editor/references` | `POST` | Cross-file find-references |
| `/api/projects/[id]/editor/symbols` | `POST` | Document outline & workspace symbol query |
| `/api/projects/[id]/editor/diagnostics` | `GET`, `POST` | Live buffer + workspace diagnostics |
| `/api/projects/[id]/editor/format` | `POST` | Document/range formatting + optional undoable apply |
| `/api/projects/[id]/editor/code-actions` | `POST` | Quick-fixes & Organize Imports + optional apply |
| `/api/projects/[id]/editor/session` | `GET`, `PUT` | Load & save persistent `editorSessions` state |

---

## 3. Security & Isolation Guarantees

- Every route requires Phase 01 `requireAuth`, same-origin CSRF validation (`requireCsrf: true` on all `POST`/`PUT`/`DELETE`), and Phase 01 distributed rate limiting.
- Every service checks `authorizeProjectVfsAccess` (owner full `READ`/`WRITE` on `ACTIVE` projects; `ADMIN`/`SUPER_ADMIN` `READ` only; unrelated users `403`; archived/pending-deletion mutations `409`).
- `editorSessions` Firestore rules enforce `allow read` for owner/admin and `allow create, update, delete: if false;` so all session mutations go exclusively through server Admin SDK handlers.
- Production routes fail closed with `503 ADMIN_SERVICE_ACCOUNT_REQUIRED` when Firebase Admin / Storage credentials are absent.
