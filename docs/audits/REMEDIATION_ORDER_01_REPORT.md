# ORI V STUDIO — Remediation Order 01 Report

**Timestamp:** `2026-12-16T07:12+05:30` (`2026-12-16T01:42Z UTC`)  
**Branch:** `fix/remediation-order-01-phase09-test` (branched from `main` @ `f4e4d129bc9c223a84117ae6378327b2aed3bb29`)  
**Scope:** Remediation Order 1 ONLY — deterministic CI test correction & capability-contract limitation verification in [`features/compiler/compiler-phase09.test.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/compiler-phase09.test.ts)  
**Frozen Phases Modified:** **NONE** (`Phase 07`, `Phase 08`, and `Phase 09` production source files untouched; `package.json`, `package-lock.json`, and GitHub Actions workflows untouched)

---

## 1. Root Cause

In [`features/compiler/compiler-phase09.test.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/compiler-phase09.test.ts), the original test asserted `localOptInCaps.available === false` without isolating `process.env.PATH`. Because [`LocalIsolatedWorkerProvider.detectOsSandboxBinary()`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution/local-isolated-worker.provider.ts#L37-L47) probes `bwrap --version` and `nsjail --version` via `process.env.PATH`, the test failed (`true !== false`) on GitHub Actions `ubuntu-latest` (Run `49607300707`), where `bwrap` is pre-installed, causing `.github/workflows/ci-verification.yml` to skip `npm run build`.

---

## 2. Capability Contract & `probeCapabilities()` Inspection

### A. `CompilerIsolationCapabilities` Type ([`features/compiler/types/compiler.types.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/types/compiler.types.ts#L525-L535))
- `available: boolean`
- `providerId: string`
- `mode: 'disabled' | 'container' | 'local-isolated' | 'mock'`
- `runtimeBinary: string | null`
- `verifiedIsolation: boolean`
- `networkIsolated: boolean`
- `filesystemIsolated: boolean`
- `resourceLimitsEnforced: boolean`
- `reason: string`

### B. Precise Meaning of `available` and `verifiedIsolation` in `LocalIsolatedWorkerProvider` ([`local-isolated-worker.provider.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution/local-isolated-worker.provider.ts#L49-L101))
1. **`available`:** Functions strictly as the `execute()` admission gate (`if (!caps.available || !caps.runtimeBinary) throw new CompilerIsolationUnavailableError(caps)`). In `LocalIsolatedWorkerProvider.probeCapabilities()`, `available` is `true` **if and only if**:
   - `ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED?.trim() === '1'`, **and**
   - `execFileAsync(candidate, ['--version'], { timeout: 2_500 })` exits `0` for `bwrap` or `nsjail`.
2. **`verifiedIsolation` when only a `bwrap --version` stub is detected:** Confirmed as boolean **`true`** (NOT `false` and NOT `undefined`). When opt-in is set and `bwrap --version` exits `0`, `probeCapabilities()` unconditionally returns `verifiedIsolation: true`, `networkIsolated: true`, `filesystemIsolated: true`, and `resourceLimitsEnforced: true`.
3. **Documented Contract Limitation:** The frozen Phase 09 `CompilerIsolationCapabilities` / `probeCapabilities()` implementation **cannot distinguish** "`bwrap --version` responded in `PATH` with operator opt-in" from "Linux namespaces (`--unshare-all`) and cgroup resource limits actually work on this kernel".
4. **Actual Linux Isolation Verification Status:** **Actual Linux isolation remains `NOT VERIFIED`.** Neither the host Android/Termux environment nor this deterministic test proves functional `bwrap --unshare-all` / `nsjail` / Docker isolation.

---

## 3. Exact File Changes

Only **one** tracked file was modified:
- [`features/compiler/compiler-phase09.test.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/compiler-phase09.test.ts):
  - Added `withIsolatedPath(binDir, fn)` helper isolating `process.env.PATH` with `finally` restoration.
  - Under `emptyBinDir` (`bwrap`/`nsjail` absent): verifies un-opted-in and opted-in `LocalIsolatedWorkerProvider.probeCapabilities()` return `available: false`, `verifiedIsolation: false`, `runtimeBinary: null`, and `execute()` rejects with `CompilerIsolationUnavailableError` (`503`).
  - Under `stubBinDir` (`bwrap` stub returning `0` ONLY on `--version` and exiting `1` with `Permission denied` on `--unshare-all`):
    1. Confirms `resolveDefaultCompilerIsolationProvider({})` stays `DisabledCompilerIsolationProvider` (`available: false`, `verifiedIsolation: false`).
    2. Confirms `LocalIsolatedWorkerProvider({ env: {} })` without opt-in stays fail-closed (`available: false`, `verifiedIsolation: false`, `runtimeBinary: null`).
    3. Confirms current frozen contract behavior: with opt-in + `--version` stub, `probeCapabilities()` sets `runtimeBinary: 'bwrap'`, `available: true`, and `verifiedIsolation: true` (documented as a provider limitation).
    4. Explicitly asserts that invoking `bwrap --unshare-all --ro-bind / / true` against the exact same `--version` stub **fails with exit code `1` (`Permission denied`)**, proving deterministically that `--version` discovery does **not** establish verified Linux namespace isolation.

---

## 4. Before / After Behavior

| Scenario | Before Order 1 | After Order 1 |
| :--- | :--- | :--- |
| Host lacks `bwrap`/`nsjail` | `compiler-phase09.test.ts` **PASS** | `compiler-phase09.test.ts` **PASS** |
| Host has `bwrap` in `PATH` (`ubuntu-latest`) | `compiler-phase09.test.ts:95` **FAIL** (`true !== false`), blocking `next build` in CI | `compiler-phase09.test.ts` **PASS** (verified with simulated `bwrap` in outer `PATH`) |
| `--version` stub vs Linux namespace verification | Untested | Explicitly proves `--version` returning `0` does **not** establish `bwrap --unshare-all` isolation |
| Production Phase 07–09 code | Unchanged | **Unchanged** |

---

## 5. Test Commands & Exit Codes

All checks ran after the final edit to `features/compiler/compiler-phase09.test.ts`:

| Check | Exact Command | Exit Code | Result |
| :--- | :--- | :---: | :--- |
| Targeted Phase 09 test (host `PATH`) | `npx tsx --test features/compiler/compiler-phase09.test.ts` | `0` | `7/7` passed (`3278.35 ms`) |
| Targeted Phase 09 test (simulated `ubuntu-latest` with `bwrap` in outer `PATH`) | `PATH="<stub_bwrap_dir>:$PATH" npx tsx --test features/compiler/compiler-phase09.test.ts` | `0` | `7/7` passed (`2916.97 ms`) |
| TypeScript compilation | `npx tsc --noEmit --incremental false` | `0` | `0` errors |
| ESLint (App + Security Rules) | `npm run lint` | `0` | `0` errors, `1` pre-existing warning (`storage.rules:107`) |
| Complete 29-file regression suite | `NODE_ENV=test ORIV_EDITOR_DEPLOYMENT_MODE=single-instance ORIV_SERVER_REPLICAS=1 npx tsx --test <all 29 *.test.ts files>` | `0` | `155` total: `154` passed, `0` failed, `1` skipped (`10917.31 ms`) |

---

## 6. Security & Release Status

- **Fail-closed defaults intact:** `DisabledCompilerIsolationProvider` remains the unconditional default; `LocalIsolatedWorkerProvider` fails closed without `ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED=1` or when binaries are absent.
- **Actual Linux isolation status:** **NOT VERIFIED** (both locally and in this deterministic stubbed test).
- **Release status:** **`C. RELEASE BLOCKED`** pending Orders 2–5.
