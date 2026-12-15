# ORI V STUDIO — Terminal Security Model & Threat Controls (Phase 08)

**Document Version:** 1.0.0  
**Scope:** `server/terminal/**`, `app/api/terminal/**`, `features/terminal/**`  
**Security Posture:** Fail-Closed Default (`503 TERMINAL_ISOLATION_UNAVAILABLE`); Strict Allowlist; Zero Host Secrets; Owner-Isolated

---

## 1. Security Boundaries

1. **No Unsandboxed Execution Fallback:**
   - `resolveDefaultIsolationProvider()` selects `DisabledSandboxIsolationProvider` by default.
   - Unless `ORIV_TERMINAL_SANDBOX_MODE=container` points to a Linux Docker daemon passing all mandatory capability checks (`OSType=linux`, `MemoryLimit=true`, `PidsLimit=true`, `CpuCfsQuota=true`), every execution request is rejected with `503 TERMINAL_ISOLATION_UNAVAILABLE`.
   - `MockIsolationProvider` refuses instantiation whenever `NODE_ENV === 'production'` or `allowInTestHarness !== true`.

2. **Authentication, CSRF & Rate Limiting:**
   - All `/api/terminal/**` handlers invoke Phase 01 `requireAuth()` (verifying Firebase ID tokens or `__session` cookies) and fail closed with `503 ADMIN_SERVICE_ACCOUNT_REQUIRED` if server Firebase Admin stores are unconfigured.
   - Mutating routes (`POST /api/terminal/executions`, `POST /api/terminal/executions/[executionId]/cancel`) require `requireCsrf: true` (`isSameOriginMutation`) and per-IP + per-UID rate limiting (`429 RATE_LIMITED`).

3. **RBAC, Project, Workspace & Execution Ownership (`server/terminal/security/permissions.ts`):**
   - `authorizeTerminalExecutionStart`: Requires an `ACTIVE` user account, `READ` or `WRITE` project permission (determined strictly by `command.requiresWriteProjectPermission`), `ACTIVE` project status (`409` on archived/deleted), and an `ACTIVE` owner-matched parent workspace (`403` / `409`). Notice that platform `ADMIN`/`SUPER_ADMIN` accounts cannot mutate or start executions in another user's project.
   - `authorizeTerminalExecutionAccess`: Strictly confines `CANCEL` to the execution owner (`403 TERMINAL_EXECUTION_FORBIDDEN` for everyone else) and restricts `READ` / `stream` to the execution owner or read-only `ADMIN`/`SUPER_ADMIN` audit inspection.

4. **Command Injection & Argument Smuggling Prevention (`server/terminal/security/command-validator.ts`):**
   - Validates requests with Zod `.strict()` schemas rejecting unknown fields (`env`, `shell`, etc.).
   - Rejects shell metacharacters (`;`, `|`, `&`, `$`, `` ` ``, `>`, `<`, `(`, `)`, quotes, newlines, NUL bytes), environment assignment prefixes (`KEY=value`), unapproved flags (`--eval`, `-e`, `--watch`), and non-allowlisted command IDs.
   - Commands execute via `spawn(binary, args, { shell: false })` only—never concatenated shell strings.

5. **Filesystem Confinement & Symlink Escape Prevention (`server/terminal/security/workspace-path-validator.ts`):**
   - Blocks `..`, URL-encoded `%2e%2e`, leading `/`, `~`, `file://`, Windows drive prefixes, backslashes, and NUL bytes in both `cwd` and file arguments.
   - `materializeProjectWorkspace()` writes into an isolated temporary root, validates SHA-256 content integrity, asserts zero symlinks (`assertNoSymlinksInDirectory`), verifies `realpath()` confinement inside the materialized workspace, and deletes the temporary folder on completion/failure/cancellation.

6. **Environment & History Secret Scrubbing:**
   - `buildIsolatedExecutionEnv()` constructs a minimal allowlisted map (`PATH`, `HOME=/tmp`, `TMPDIR=/tmp`, `LANG=C.UTF-8`, `LC_ALL=C.UTF-8`, `TERM=dumb`, `NO_COLOR=1`) and explicitly rejects sensitive prefixes (`FIREBASE_`, `GEMINI_`, `GOOGLE_`, `AWS_`, `STRIPE_`, `OPENAI_`, `NODE_OPTIONS`, `LD_PRELOAD`, etc.). Host environment variables are never forwarded.
   - `sanitizeTerminalOutputPreview()` strips ASCII control characters and redacts PEM private keys, `Bearer` tokens, Google API keys (`AIza...`), and secret `KEY=value` patterns before storing in-memory history previews or forwarding `TERMINAL_EXECUTION_FINISHED` metadata to `projectActivity`.

---

## 2. Threat Mitigation Matrix

| Threat Vector | Control Mechanism | Enforcement Point | Verification |
|---|---|---|---|
| Arbitrary host shell RCE | No shell (`shell: false`), strict command allowlist, default `DisabledSandboxIsolationProvider` (`503`) | `command-validator.ts`, `isolation-provider.ts` | Unit + API tests (`Step 3`, `Step 10 C & D`) |
| Secret exfiltration via `env` | Allowlisted secret-free env builder + container isolation + preview scrubber | `environment-builder.ts`, `history.service.ts` | Security tests (`Step 3`, `Step 10 G & H`) |
| Path traversal / symlink escape | Pre-materialization regex/URI normalization + post-write `lstat`/`realpath` confinement | `workspace-path-validator.ts`, `workspace-materializer.ts` | Traversal & symlink tests (`Step 3`, `Step 10 C & D`) |
| Cross-user execution hijack / cancel | Execution & workspace ownership checks per request; cross-user `GET`/`cancel`/`stream` return `403` | `permissions.ts`, `route-handlers.ts` | Multi-user HTTP tests (`Step 10 G`) |
| Container resource exhaustion / fork bomb | Mandatory Linux cgroup v2 probe (`MemoryLimit`, `PidsLimit`, `CpuCfsQuota`), 60s timeout, 1 MiB output cap, 2 active / 5 queued limits | `container-sandbox.provider.ts`, `resource-monitor.ts`, `queue-manager.ts` | Governance tests (`Step 3`, `Step 10 F`) |
| DoS via unbounded SSE or memory leak | `16` subscribers/exec, `10` streams/user, `200` global streams, `200` registry entries, `100` history entries/user, 30m TTL | `output-stream.service.ts`, `session-manager.ts`, `execution-registry.ts` | Stream & eviction tests (`Step 10 E`) |

---

## 3. Mandatory Pre-Enablement Production Checklists

Before setting `ORIV_TERMINAL_SANDBOX_MODE="container"` in any environment:

1. Deploy on a dedicated Linux host/VM where Docker / OCI runtime enforces cgroup v2 `memory`, `cpu`, and `pids` limits (never inside unprivileged multi-tenant serverless containers lacking cgroup delegation).
2. Build and pin a minimal non-root (`UID 65532`) read-only sandbox image containing only required runtime tools (`ls`, `cat`, `find`, `pwd`, `grep`, `stat`, `node`, `tsc`, `python3`, verified `arduino-cli` if enabled).
3. Restrict Docker socket access strictly to the single isolated execution service account and run rootless Docker / gVisor (`runsc`) where available.
4. Keep Firebase Admin client credential boundaries clean (verified by `lib/firebase/firebase-architecture.test.ts`).
