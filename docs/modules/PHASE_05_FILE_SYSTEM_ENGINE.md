# Phase 05 — Virtual File System (VFS) Engine

**Module Status:** Completed (Pending Explicit Approval — Production Rules/Indexes Deployment ON HOLD)  
**Scope Rule:** `ONE PHASE = ONE COMPLETE MODULE` (Phase 05 only; no Phase 06 autosave engine, no Git branching, no Studio UI redesign, no browser testing)

---

## 1. Architecture Overview

The Phase 05 Virtual File System Engine provides a project-isolated, persistent, security-hardened backend storage layer for Ori V Studio projects.

- **Metadata & Hierarchy Authority (Cloud Firestore):** Stores directory nodes (`projectDirectories`), file metadata (`projectFiles`), checkpointed copy/move/project-clone operations (`filesystemOperations`), and checkpointed reference-protected deletion jobs (`filesystemDeletionJobs`).
- **Content Storage Authority (Firebase Storage):** Stores actual text and binary file bytes exclusively under server-controlled keys (`projects/{projectId}/vfs/{fileId}/{contentRevisionId}`). Large payloads and binary contents are never stored in Firestore documents.
- **No Direct Host Path Mapping:** Virtual paths (e.g., `src/drivers/imu.cpp`) are purely logical paths derived from stable `directoryId` parent chains and are never joined onto the host OS filesystem.
- **Reuse of Phases 01–04:** Every API route enforces Phase 01 `requireAuth` (token/session verification, CSRF same-origin enforcement on mutations, distributed rate limiting, `Cache-Control: no-store`), Phase 02 `resolveAuthoritativeSystemRole` & `accountStatus` gating, and Phase 04 `authorizeProjectAction` project ownership isolation.

---

## 2. File & Directory Data Models

### `projectDirectories/{directoryId}` (`dir_<hex16>`)
| Field | Type | Notes |
| --- | --- | --- |
| `directoryId` | `string` | Stable server-generated ID (`^dir_[a-f0-9]{16}$`) |
| `projectId` | `string` | Owning project ID (strict isolation boundary) |
| `ownerUid` | `string` | Authoritative project owner UID |
| `parentDirectoryId` | `string \| null` | `null` for project root |
| `name` | `string` | Validated NFC-normalized display name |
| `normalizedName` | `string` | NFC + lowercase for deterministic sibling collision checks |
| `version` | `number` | Monotonic optimistic concurrency version |
| `createdAt`, `updatedAt` | `string (ISO-8601)` | Server-managed timestamps |

### `projectFiles/{fileId}` (`file_<hex16>`)
| Field | Type | Notes |
| --- | --- | --- |
| `fileId` | `string` | Stable server-generated ID (`^file_[a-f0-9]{16}$`) |
| `projectId`, `ownerUid` | `string` | Strict project & owner binding |
| `directoryId` | `string \| null` | Parent directory ID (`null` for root) |
| `name`, `normalizedName` | `string` | Validated entry name + collision key |
| `extension`, `category`, `mimeType` | `string` | Resolved via extensible file type registry |
| `isBinary`, `contentEncoding` | `boolean`, `'utf-8' \| 'base64'` | Explicit text vs binary storage contract |
| `size` | `number` | Byte length of persisted object |
| `storageKey` | `string` | Immutable canonical Storage path `projects/{projectId}/vfs/{fileId}/{contentRevisionId}` |
| `contentHash` | `string` | SHA-256 hex digest of persisted bytes |
| `contentRevisionId` | `string` | Server-generated revision token (`crev_<hex16>`) |
| `version` | `number` | Optimistic concurrency version |
| `createdAt`, `updatedAt` | `string (ISO-8601)` | Server-managed timestamps |

---

## 3. Virtual Path Normalization & Security Rules

Implemented in `server/filesystem/path-utils.ts`:
- **Traversal Prevention:** Rejects `..`, `.`, `/`, `\`, percent-encoded (`%2e%2e`, `%2f`, `%5c`), and double-encoded (`%252e`, `%252f`, `%255c`) traversal via iterative decode probing.
- **Host Path Blocking:** Rejects leading `/`, leading `\`, Windows drive prefixes (`C:\`), and UNC paths (`\\server\share`).
- **Null Byte & Control Protection:** Rejects `\0`, `%00`, ASCII control chars, zero-width chars, and Unicode bidirectional override characters.
- **Unicode Normalization:** Normalizes all entry names to Unicode NFC and derives `normalizedName = name.normalize('NFC').trim().toLowerCase()` so NFC/NFD and case variants cannot collide as siblings.
- **Reserved Names & Depth Caps:** Rejects Windows device names (`CON`, `NUL`, `PRN`, `AUX`, `COM1`–`COM9`, `LPT1`–`LPT9`), enforces max segment length (120 chars), and enforces max hierarchy depth (20 levels).

---

## 4. Storage Layout & Bucket Policy

- **Canonical Storage Key Pattern:** `projects/{projectId}/vfs/{fileId}/{contentRevisionId}` (via `STORAGE_PATHS.projectVfsObject` and `buildVfsStorageKey`). User-supplied filenames and virtual paths never appear in Storage object paths.
- **Confinement Assertion:** `assertSafeVfsStorageKey(storageKey, expectedProjectId)` validates strict regex confinement before every read, write, signed URL generation, or deletion.
- **Storage Rules (`storage.rules` — local only, NOT deployed):**
  - `allow read: if isProjectOwner(projectId) && isSafeFilename(fileId) && isSafeFilename(revisionId);`
  - `allow write, delete: if false;` — All content writes and deletions execute server-side through the Firebase Admin SDK so clients cannot spoof paths, bypass SHA-256 hashing, exceed quotas, or delete referenced objects.

---

## 5. File Type Support & Extensibility Strategy

Implemented in `server/filesystem/validation.ts`:
- **Built-in Categories:** `html`, `css`, `js`, `ts`, `tsx`, `jsx`, `json`, `md`, `txt`, `c`, `cpp`, `h`/`hpp`, `ino`, `yaml`/`yml`, `xml`, `svg`, plus explicit allowlisted binary assets (`png`, `jpg`/`jpeg`, `webp`, `gif`, `ico`, `pdf`, `wasm`, `bin`, `woff2`).
- **Extensibility:** Future phases can register additional language/tool extensions at runtime via `registerFileType(definition)` without modifying core VFS services. Unregistered non-executable UTF-8 source files default safely to `category: 'text'`, `mimeType: 'text/plain'`.
- **Binary & Executable Policy:** Executable Windows/script binaries (`.exe`, `.dll`, `.bat`, `.ps1`, etc.) are rejected (`400 DISALLOWED_FILE_TYPE`). Text files reject NUL bytes (`400 BINARY_DATA_IN_TEXT_FILE`), and binary uploads require valid base64 plus an allowlisted binary MIME type (`ALLOWED_MIME_TYPES.VFS_BINARY`).

---

## 6. Directory Operations

Implemented in `server/filesystem/directory.service.ts`:
- Create root or nested directories with parent project ownership validation, depth cap enforcement, and sibling collision checks against both directories and files.
- Retrieve directory metadata with computed virtual `path`, `isEmpty`, `childDirectoryCount`, and `childFileCount`.
- List directories with optional `parentDirectoryId` filter (`root`, specific ID, or all) and cursor pagination.
- Rename and move directories with optimistic concurrency (`expectedVersion`), subtree height depth-cap verification, and strict circular move prevention (`isDescendantDirectory` -> `409 CIRCULAR_DIRECTORY_MOVE`).

---

## 7. File Operations & Content Handling

Implemented in `server/filesystem/file.service.ts` and `server/filesystem/content.service.ts`:
- **Creation:** Validates name, file type, parent directory, sibling uniqueness, file size limit, and project storage quota; persists bytes to Firebase Storage; persists metadata to Firestore; rolls back the Storage object if metadata write fails.
- **Content Read:** Verifies `storageKey` confinement, downloads bytes, recomputes SHA-256 hash against metadata (`500 FILE_INTEGRITY_MISMATCH` on tampering/corruption), and optionally issues short-lived signed download URLs (30–900s).
- **Content Write (`PUT /content`):** Enforces `expectedVersion` (`409 FILE_VERSION_CONFLICT` with `currentVersion`), file size limit (`413 FILE_TOO_LARGE`), and project quota (`413 PROJECT_STORAGE_QUOTA_EXCEEDED`); writes to a brand-new immutable `crev_<hex16>` Storage key; commits metadata transactionally; deletes the superseded Storage key only when `countFilesByStorageKey(oldKey) === 0`.

---

## 8. File Tree Generation Strategy

Implemented in `server/filesystem/tree.service.ts`:
- **Deterministic Ordering:** Directories first, then files, sorted lexicographically by `normalizedName`.
- **Depth Control & Lazy Listing:** Configurable `maxDepth` (default 16; `maxDepth=1` for lazy single-level folder expansion) with `truncated: true` markers and `stats.truncatedBranches`.
- **Filtering & Pagination:** `includeHidden` toggle (dot-prefixed files/directories), `isEmpty` indicator on every directory node, and top-level cursor pagination (`limit`, `cursor`).
- **Cycle Protection:** Tracks ancestor directory IDs during traversal and scans parent links to report `stats.cyclesDetected` cleanly without infinite recursion.

---

## 9. Copy & Move Architecture

Implemented in `server/filesystem/move-copy.service.ts`:
- Supports single-file and recursive-directory copy within the same project or across projects owned by the same authenticated actor (strict `OWNER` check on BOTH source and target projects).
- Generates brand-new `dir_*`, `file_*`, `crev_*`, and independent `storageKey`s so copies never share mutable storage objects.
- Verifies source SHA-256 before copying and destination SHA-256 read-back after persisting.
- Persists progress checkpoints in `filesystemOperations` (`directoryIdMap`, `copiedFileIdMap`, `verifiedFileHashes`, `failedItems`) supporting `idempotencyKey` replay (`200`) and `retryOperationId` resume after `PARTIAL_FAILURE` (`202`).

---

## 10. Project Duplication & Forking File Copy Integration

Implemented across `server/filesystem/move-copy.service.ts` (`copyProjectFilesystem`), `server/projects/duplication-fork.service.ts`, `server/projects/types.ts`, and `server/projects/route-handlers.ts`:
- Upgrades Phase 04 duplication and forking from metadata-only cloning to **full VFS deep copy** whenever a VFS context is attached and the source project contains VFS directories or files.
- Preserves the complete directory hierarchy, copies every file's actual bytes to independent Storage keys under the new `projectId`, verifies every copied file's SHA-256 digest, assigns ownership to the authenticated user, and records `fileCopyBoundary: 'VFS_DEEP_COPY_PHASE_05'` (`copiedMetadataOnly: false`) with copy counts and `vfsOperationId`.
- On partial copy failure, returns `500 VFS_PROJECT_COPY_PARTIAL_FAILURE` with `vfsOperationId` without exposing a half-copied project; retrying with the same `idempotencyKey` resumes from checkpoint and completes without duplicating already-copied entries.
- Remains 100% backward compatible for legacy metadata-only projects (honestly reporting `METADATA_ONLY_PHASE_04` when no VFS files exist).

---

## 11. Diff Engine Architecture

Implemented in `server/filesystem/diff.service.ts`:
- Compares two project files (`sourceFileId` + `targetFileId`), a project file against inline text (`sourceFileId` + `targetText`), or two inline text snapshots.
- Uses prefix/suffix-trimmed LCS line diffing to return structured `addedLines`, `removedLines`, `modifiedLines`, `hunks`, and `summary` (`added`, `removed`, `modified`, `unchanged`).
- Enforces configurable `maxDiffBytes` (default 512 KiB -> `413 DIFF_FILE_TOO_LARGE`).
- Binary files skip text line diffing and return metadata + SHA-256 hash comparison (`isBinaryComparison: true`).

---

## 12. Deletion & Storage Cleanup Strategy

Implemented in `server/filesystem/deletion.service.ts` and integrated into `server/projects/deletion.service.ts`:
- Checkpointed 5-step orchestrator in `filesystemDeletionJobs`: `plan_targets` -> `delete_metadata` -> `cleanup_storage_objects` -> `detect_orphans` -> `verify_cleanup`.
- Blocks non-empty directory deletion unless `recursive: true` (`409 DIRECTORY_NOT_EMPTY`).
- **Shared Storage Reference Guard:** Checks `countFilesByStorageKey(key)` before every Storage deletion; referenced keys are recorded in `preservedStorageKeys` and never deleted.
- **Orphan Detection:** `detectOrphanedStorageKeys(projectId)` compares Storage objects under `projects/{projectId}/vfs/` against active `projectFiles` metadata.
- **Retry & Idempotency:** Mid-flight failures return `202 PARTIAL_FAILURE` and resume safely via `retryJobId`; completed deletions replay idempotently (`200`, `idempotentReplay: true`).

---

## 13. API Endpoint Contracts

All endpoints require authentication (`requireAuth`), enforce `Cache-Control: no-store`, enforce CSRF on mutations, and fail closed (`503 ADMIN_SERVICE_ACCOUNT_REQUIRED`) when server Admin credentials are absent:

| Method & Endpoint | Purpose |
| --- | --- |
| `GET /api/projects/[id]/directories` | List project directories (optional `parentDirectoryId`, `limit`, `cursor`) |
| `POST /api/projects/[id]/directories` | Create root or nested directory |
| `GET /api/projects/[id]/directories/[directoryId]` | Retrieve directory metadata & emptiness counts |
| `PATCH /api/projects/[id]/directories/[directoryId]` | Rename or move directory (`expectedVersion` optional) |
| `DELETE /api/projects/[id]/directories/[directoryId]` | Delete empty directory or recursive subtree (`recursive: true`, `retryJobId`) |
| `GET /api/projects/[id]/files` | List project files (filters: `directoryId`, `search`, `extension`, `limit`, `cursor`) |
| `POST /api/projects/[id]/files` | Create file with optional initial text/base64 content |
| `GET /api/projects/[id]/files/[fileId]` | Retrieve file metadata |
| `PATCH /api/projects/[id]/files/[fileId]` | Rename or move file (`expectedVersion` optional) |
| `DELETE /api/projects/[id]/files/[fileId]` | Safe checkpointed file & storage cleanup (`retryJobId`) |
| `GET /api/projects/[id]/files/[fileId]/content` | Read SHA-256 verified file content (`signedUrl=true` optional) |
| `PUT /api/projects/[id]/files/[fileId]/content` | Atomic versioned content update (`expectedVersion` optimistic concurrency) |
| `GET /api/projects/[id]/tree` | Generate deterministic recursive or lazy file tree (`maxDepth`, `includeHidden`, `limit`, `cursor`) |
| `POST /api/projects/[id]/filesystem/copy` | Copy file or directory (same-project or authorized cross-project, idempotent/retryable) |
| `POST /api/projects/[id]/filesystem/move` | Move file or directory safely within the same project |
| `GET /api/projects/[id]/filesystem/operations/[operationId]` | Inspect copy/move operation checkpoints & status |
| `POST /api/projects/[id]/filesystem/diff` | Compare two text files, a file vs text, or binary hashes |

---

## 14. Security Model & Rules

- **Strict Project Isolation:** Every query, metadata fetch, Storage read/write/delete, and tree build validates `projectId` ownership and confines Storage keys to `projects/{projectId}/vfs/{fileId}/{contentRevisionId}`.
- **Role Boundaries:** `OWNER` has full VFS CRUD on `ACTIVE` projects; `ADMIN`/`SUPER_ADMIN` have read-only inspection; unrelated users receive `403 PROJECT_ACCESS_DENIED`; archived/pending-deletion projects reject mutations (`409`).
- **Firestore & Storage Rules (Local Only — Deployment ON HOLD):** Added server-written-only rules (`allow create, update, delete: if false;`) for `projectDirectories`, `projectFiles`, `filesystemOperations`, and `filesystemDeletionJobs` in `firestore.rules`, plus owner-read / server-only-write rules for `/projects/{projectId}/vfs/{fileId}/{revisionId}` in `storage.rules`.

---

## 15. Limits, Quotas & Concurrency Safeguards

- Default text file limit: `1 MiB` (`STORAGE_LIMITS.VFS_TEXT_FILE_MAX_BYTES`)
- Default binary file limit: `5 MiB` (`STORAGE_LIMITS.VFS_BINARY_FILE_MAX_BYTES`)
- Default project VFS quota: `25 MiB` (`STORAGE_LIMITS.VFS_PROJECT_QUOTA_BYTES`)
- Default diff byte cap: `512 KiB` (`DEFAULT_VFS_CONFIG.maxDiffBytes`)
- Default max path depth: `20` levels (`DEFAULT_VFS_CONFIG.maxPathDepth`)
- Concurrency: Optimistic version locking (`expectedVersion`) on directory updates, file metadata updates, and file content updates (`409 FILE_VERSION_CONFLICT` / `DIRECTORY_VERSION_CONFLICT`).

---

## 16. Automated Testing Coverage & Honest Verification Boundaries

- **Simulated Store & Adapter Integration Tests (`features/filesystem/filesystem-engine.test.ts`):** Exercises all directory, file, security, content integrity, quota, concurrency, tree, copy/move, project duplication/forking deep copy, diff, and safe deletion workflows end-to-end through the real Next.js route handlers and services using deterministic in-memory `VfsDataStore` and `VfsContentStorageAdapter` implementations.
- **Non-Mocked Schema, Rules, Indexes & Fail-Closed Runtime Checks:** Directly validates `firebase-blueprint.json`, `firestore.rules`, `firestore.indexes.json`, `storage.rules`, `lib/firebase/collections.ts`, and real `503 ADMIN_SERVICE_ACCOUNT_REQUIRED` fail-closed responses.
- **Live Firebase Storage / Cloud Firestore Emulator Status:** Live Firebase Admin credentials (`FIREBASE_ADMIN_*`) are not present in this sandbox environment, so live Cloud Firestore / Firebase Storage bucket integration tests are **BLOCKED** pending service-account credentials or emulator provisioning.

---

## 17. Known Constraints & Deferred Items

- Production deployment of `firestore.rules`, `firestore.indexes.json`, and `storage.rules` remains **ON HOLD** pending explicit user approval.
- Project autosave, conflict resolution UI, and Studio workspace file-explorer UI belong to subsequent phases (Phase 06+).
- Git repository integration, branching, and merge workflows are intentionally excluded from Phase 05.

---

## 18. Next Phase Readiness

Phase 06 (Project Persistence & Autosave Engine) can build directly on top of:
- `GET/PUT /api/projects/[id]/files/[fileId]/content` with `expectedVersion` optimistic concurrency and SHA-256 verification.
- `GET /api/projects/[id]/tree` for deterministic workspace synchronization.
- `POST /api/projects/[id]/filesystem/diff` for unsaved-change comparison and conflict inspection.
