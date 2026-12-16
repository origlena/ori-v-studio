# ORI V STUDIO — Post-Audit Blocker Investigation & Remediation Plan

**Investigation Date:** `2026-12-16T06:53:33+05:30` (`2026-12-16T01:23Z–01:28Z UTC`)  
**Git Baseline:** `origlena/ori-v-studio` (`main` @ `f4e4d129bc9c223a84117ae6378327b2aed3bb29`)  
**Mode:** Strictly Investigation-Only (zero source, lockfile, workflow, Firebase, or git mutations performed)  
**Prerequisite Audit Reports Reviewed:**
- [`docs/audits/ORI_V_STUDIO_COMPREHENSIVE_TEST_REPORT.md`](file:///data/data/com.termux/files/home/ori-v-studio/docs/audits/ORI_V_STUDIO_COMPREHENSIVE_TEST_REPORT.md)
- [`docs/audits/ORI_V_STUDIO_TEST_MATRIX.md`](file:///data/data/com.termux/files/home/ori-v-studio/docs/audits/ORI_V_STUDIO_TEST_MATRIX.md)

---

## 1. Executive Summary

Investigation of all seven blocker areas confirms that **ORI V STUDIO remains `C. RELEASE BLOCKED`**. Every failure mode observed in the audit has a verified, concrete root cause:

1. **CI Verification Failure (`CONFIRMED`, High):** [`features/compiler/compiler-phase09.test.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/compiler-phase09.test.ts#L91-L96) asserts `localOptInCaps.available === false` under the assumption that `bwrap`/`nsjail` are absent. On GitHub Actions `ubuntu-latest`, `bwrap` is installed, causing `LocalIsolatedWorkerProvider.probeCapabilities()` to return `true` (`Run 49607300707`), failing the test step and skipping `npm run build`. Fail-closed default security remains intact.
2. **Android Termux Production Build (`ENVIRONMENT BLOCKED`, Medium — Host-Specific):** `lightningcss@1.30.1` ships no `android-arm64` native binary or WASM `pkg/` fallback. GitHub Actions `ubuntu-latest` (`linux-x64-gnu`) **is** natively supported by `lightningcss-linux-x64-gnu@1.30.1` and `@tailwindcss/oxide-linux-x64-gnu@4.1.11` in `package-lock.json`.
3. **Classic ESP32 Container Compilation Failure & Masked CI Green (`CONFIRMED`, Critical):** PyInstaller's `esptool` binary inside `esp32:esp32@3.1.1` unpacks `libz.so.1` into `/tmp/_MEI*` and requires `PROT_EXEC` mapping, which is rejected (`exit status 127`) because both [`compiler-worker-build.yml`](file:///data/data/com.termux/files/home/ori-v-studio/.github/workflows/compiler-worker-build.yml#L59) and [`container-compiler.provider.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution/container-compiler.provider.ts#L158-L159) mount `--tmpfs /tmp:rw,noexec,nosuid`. Furthermore, [`worker.mjs`](file:///data/data/com.termux/files/home/ori-v-studio/workers/compile-worker/worker.mjs#L453-L465) exits `0` on `COMPILE_FAILED` and `compiler-worker-build.yml` only ran `ls -la /tmp/ci-esp32-out`, falsely marking Run `49607300645` green.
4. **Hardware Target Coverage Gap (`CONFIRMED`, High):** Only `2/6` required boards (Uno R3, Mega 2560) actually compiled in CI Docker; Classic ESP32 DevKit V1 **failed**; Arduino Nano New, Arduino Nano Old, and Generic ESP32 Dev Module have **zero** live CI compile tests.
5. **Dependency Security (`CONFIRMED`, Medium):** `npm audit` reports `20` vulnerabilities (`3` high: `dompurify@3.4.17` runtime via `monaco-editor@0.58.0`; `postcss@8.4.31` build-time via `next@15.5.29`; `tar@7.5.24` dev/build-time via `firebase-tools` & `@tailwindcss/oxide`; plus `17` moderate mostly in `firebase-tools` devDependency). Blindly running `npm audit fix` would cause semver-major downgrades/upgrades (`next` 15->16, `firebase-tools` 15->14, `@tailwindcss/typography` 0.5.20->0.5.4).
6. **Firebase Emulator & Storage Rules Verification (`ENVIRONMENT BLOCKED` locally / `CONFIRMED` gap, High):** Static schema/rules (`31` collections, `35` indexes, `0` errors) pass, but live Firestore/Storage Emulator rules evaluation is unverified locally (`java` and `firebase` CLI absent) and absent from CI. Firebase deployment remains **ON HOLD**.
7. **Release Pipeline Gaps (`CONFIRMED`, High):** `ci-verification.yml` skips `next build` on test failure, has no Phase 08 live container execution job, no Firebase Emulator job, no browser E2E job, and is decoupled from `compiler-worker-build.yml`.

---

## 2. Detailed Blockers & Root Cause Analysis

### Investigation 1 — CI Isolation Failure (`features/compiler/compiler-phase09.test.ts:95`)

- **Classification:** `CONFIRMED`
- **Severity:** **High** (Blocks CI verification & Next.js production build)
- **Evidence:**
  - GitHub Actions Run `49607300707`: `AssertionError [ERR_ASSERTION]: true !== false` at [`features/compiler/compiler-phase09.test.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/compiler-phase09.test.ts#L91-L96).
  - [`server/compiler/execution/local-isolated-worker.provider.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution/local-isolated-worker.provider.ts#L37-L93): `detectOsSandboxBinary()` executes `bwrap --version` and `nsjail --version`. When `ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED=1` and `bwrap --version` exits `0`, `probeCapabilities()` returns `available: true`, `verifiedIsolation: true`, `resourceLimitsEnforced: true`.
  - [`server/compiler/execution/isolation-provider.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution/isolation-provider.ts#L79-L96): `resolveDefaultCompilerIsolationProvider({})` strictly returns `DisabledCompilerIsolationProvider` unless **both** `ORIV_COMPILER_ISOLATION_MODE=local-isolated` and `ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED=1` are set.
  - [`workers/compile-worker/launcher.ts`](file:///data/data/com.termux/files/home/ori-v-studio/workers/compile-worker/launcher.ts#L118-L151): `bwrap` launch uses `--unshare-all`, `--die-with-parent`, `--ro-bind`, `--tmpfs /tmp`, `--proc /proc`, `--dev /dev`, but does **not** enforce memory/CPU/PID cgroup limits (`nsjail` passes `--rlimit_as 768 --rlimit_nproc 64`).
- **Root Cause Determination:**
  1. **Test-environment defect:** `compiler-phase09.test.ts:91-96` assumes `bwrap`/`nsjail` is absent on every test host. On `ubuntu-latest`, `bwrap` is pre-installed, so `bwrap --version` succeeds and fails the `assert.equal(localOptInCaps.available, false)` check.
  2. **Secondary capability-probe gap (frozen Phase 09 code):** `bwrap --version` checks binary presence, **not** actual isolation capability (`bwrap --unshare-all` can still fail under Ubuntu 24.04 AppArmor user-namespace restrictions, and `bwrap` lacks cgroup resource limits despite reporting `resourceLimitsEnforced: true`).
  3. **Fail-closed security intact:** `resolveDefaultCompilerIsolationProvider({})` remains strictly fail-closed (`DisabledCompilerIsolationProvider`, HTTP `503`).
- **Recommended Fix:**
  - *Primary (test-only, minimal blast radius):* Update [`features/compiler/compiler-phase09.test.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/compiler-phase09.test.ts#L91-L96) to test the missing-binary fail-closed path deterministically using an empty `PATH` in `env` (or an injected binary-probe mock/option) rather than assuming the host lacks `bwrap`.
  - *Secondary (requires explicit authorization to touch frozen Phase 09):* Update [`LocalIsolatedWorkerProvider`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution/local-isolated-worker.provider.ts#L37-L93) to probe `bwrap --unshare-all --ro-bind / / true` (verifying real namespace capability) and report `resourceLimitsEnforced: sandboxBinary === 'nsjail'` (plus verifying `paths.rootDir` exists).

---

### Investigation 2 — Android Production Build (`lightningcss.android-arm64.node`)

- **Classification:** `ENVIRONMENT BLOCKED` (Local Android Termux host) / `CONFIRMED`
- **Severity:** **Medium** (Local dev constraint only; CI `ubuntu-latest` is unaffected)
- **Evidence:**
  - `npm run build` exited `1` (`39s`) on `Linux aarch64 Android`: `Error: Cannot find module '../lightningcss.android-arm64.node'` from `node_modules/lightningcss/node/index.js:22`.
  - [`node_modules/lightningcss/package.json`](file:///data/data/com.termux/files/home/ori-v-studio/node_modules/lightningcss/package.json#L97-L108): `lightningcss@1.30.1` `optionalDependencies` lists 10 platforms (`darwin-*`, `linux-x64-gnu`, `linux-arm64-gnu`, `linux-arm-gnueabihf`, `linux-arm64-musl`, `linux-x64-musl`, `win32-*`, `freebsd-x64`) and **does not publish an `android-arm64` package**.
  - [`node_modules/lightningcss/package.json`](file:///data/data/com.termux/files/home/ori-v-studio/node_modules/lightningcss/package.json#L35-L40) & `ls node_modules/lightningcss/pkg` (`No such file`): the npm tarball does not ship `pkg/` WASM artifacts either, so `CSS_TRANSFORMER_WASM=1` cannot bypass the missing binary.
  - [`package-lock.json`](file:///data/data/com.termux/files/home/ori-v-studio/package-lock.json): contains `lightningcss-linux-x64-gnu@1.30.1` and `@tailwindcss/oxide-linux-x64-gnu@4.1.11` (`os: ['linux'], cpu: ['x64']`).
  - Note: `@tailwindcss/oxide-android-arm64@4.1.11` *was* installed by npm despite npm 12 blocking install scripts for 6 other packages (`@firebase/util`, `@google/genai`, `@tailwindcss/oxide`, `esbuild`, `protobufjs`, `re2`).
- **Root Cause Determination:** Upstream `lightningcss@1.30.1` does not support `android-arm64`. This is specific to Android/Termux and **cannot** be solved by `npm install` or lockfile tweaks. GitHub Actions `ubuntu-latest` (`linux-x64`) is fully supported and can produce reliable `next build` artifacts independently once Investigation 1 is resolved.
- **Recommended Fix:** Do **not** alter `package.json`/`package-lock.json` for Termux. Treat Android Termux as an unsupported host for `next build` (CSS bundling) and rely on GitHub Actions `ubuntu-latest` (or a Linux `x64`/`arm64` Docker/WSL/cloud runner) for production builds.

---

### Investigation 3 — ESP32 Compilation Failure (`esptool` `libz.so.1` under `noexec`)

- **Classification:** `CONFIRMED`
- **Severity:** **Critical** (Classic ESP32 target completely broken in hardened containers; silently masked in CI)
- **Evidence:**
  - GitHub Actions Run `49607300645` (`compiler-worker-build.yml`):
    - Step [`Smoke-test Classic ESP32 compilation inside isolated container`](file:///data/data/com.termux/files/home/ori-v-studio/.github/workflows/compiler-worker-build.yml#L55-L61) ran with `--tmpfs /tmp:rw,noexec,nosuid,size=192m`.
    - Worker output: `esptool: error while loading shared libraries: libz.so.1: failed to map segment from shared object` -> `Error during build: exit status 127` -> `{"type":"result","ok":false,"exitCode":1,...,"failureCode":"COMPILE_FAILED"}`.
    - Workflow still reported **Success** because `ls -la /tmp/ci-esp32-out` returned exit `0` and [`workers/compile-worker/worker.mjs`](file:///data/data/com.termux/files/home/ori-v-studio/workers/compile-worker/worker.mjs#L453-L465) exits `0` after emitting JSON failure.
  - Runtime provider [`server/compiler/execution/container-compiler.provider.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution/container-compiler.provider.ts#L59-L63,L140-L165) has the **identical** `--tmpfs /tmp:rw,noexec,nosuid,size=128m` flag (plus smaller `768m` RAM / `64` PIDs / `128m` tmpfs defaults compared to CI's `1024m` / `96` / `192m` for ESP32).
  - [`workers/compile-worker/worker.mjs`](file:///data/data/com.termux/files/home/ori-v-studio/workers/compile-worker/worker.mjs#L251,L307) sets `TMPDIR = tempRoot` (inside `/tmp`).
- **Root Cause Determination:** `esptool_py/4.9.dev3/esptool` bundled in `esp32:esp32@3.1.1` is a PyInstaller one-file binary that unpacks `libz.so.1` and Python shared objects into `TMPDIR` (`/tmp/oriv-build-*/_MEI*`) and maps them `PROT_EXEC`. Mounting `/tmp` with `noexec` causes the kernel to deny `PROT_EXEC` (`failed to map segment from shared object`).
- **Security Impact Analysis:** Simply removing `noexec` from `/tmp` **would weaken security**, allowing arbitrary compiler inputs or build hooks to execute dropped binaries from writable `/tmp`.
- **Secure Recommended Fix (Zero Security Weakening):**
  1. **In [`workers/compile-worker/Dockerfile`](file:///data/data/com.termux/files/home/ori-v-studio/workers/compile-worker/Dockerfile):** Keep `--tmpfs /tmp:rw,noexec,nosuid` intact. During `Dockerfile` build (`INSTALL_ESP32_CLASSIC=true`), replace the PyInstaller `esptool` binary in `/opt/oriv-toolchain/data/packages/esp32/tools/esptool_py/4.9.dev3/esptool` with a read-only wrapper invoking `python3` (already installed in the image at line 34) against pure-Python `esptool.py` (or extract the PyInstaller `--onedir` payload into the read-only `/opt/oriv-toolchain` image layer at build time so no runtime extraction to `/tmp` occurs). Verify `esptool` runs inside `--read-only --tmpfs /tmp:rw,noexec,nosuid`.
  2. **In [`.github/workflows/compiler-worker-build.yml`](file:///data/data/com.termux/files/home/ori-v-studio/.github/workflows/compiler-worker-build.yml#L55-L61):** Fail the step explicitly by asserting `test -s /tmp/ci-esp32-out/sketch.ino.bin` (and verifying JSON `"ok":true`).
  3. **In [`server/compiler/execution/container-compiler.provider.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/execution/container-compiler.provider.ts#L60-L62,L159) (frozen Phase 09 — requires approval):** Increase ESP32 container defaults/profile bounds (`tmpfs` `192m`, memory `1024m`, PIDs `96`) to match the verified CI ESP32 limits while retaining `noexec,nosuid`.

---

### Investigation 4 — Hardware Target Coverage (All 6 Boards)

- **Classification:** `CONFIRMED`
- **Severity:** **High**

| # | Board | FQBN / Processor ID | Core Required | Unit / Validation Tests | Local Host Compile | CI Docker Compile | Gaps Identified |
| :-: | :--- | :--- | :--- | :---: | :---: | :---: | :--- |
| 1 | Arduino Uno R3 | `arduino:avr:uno` (`atmega328p`) | `arduino:avr@1.8.8` | **PASS** (mocked/pure) | **BLOCKED** | **PASS** (Run `49607300645`) | CI checks `.hex` only (`test -s`); does not validate `.elf`/`.map`/SHA-256 via `artifact-manager` |
| 2 | Arduino Mega 2560 | `arduino:avr:mega` (`atmega2560`) | `arduino:avr@1.8.8` | **PASS** (mocked/pure) | **BLOCKED** | **PASS** (Run `49607300645`) | CI step only runs `ls -la` (no `test -s` assertion!) |
| 3 | Arduino Nano New | `arduino:avr:nano:cpu=atmega328` (`atmega328`) | `arduino:avr@1.8.8` | **PASS** (FQBN test only) | **BLOCKED** | **NOT VERIFIED** | Zero CI smoke test in `compiler-worker-build.yml` |
| 4 | Arduino Nano Old | `arduino:avr:nano:cpu=atmega328old` (`atmega328old`) | `arduino:avr@1.8.8` | **PASS** (FQBN test only) | **BLOCKED** | **NOT VERIFIED** | Zero CI smoke test in `compiler-worker-build.yml` |
| 5 | DOIT ESP32 DevKit V1 | `esp32:esp32:esp32doit-devkit-v1` | `esp32:esp32@3.1.1` (Xtensa LX6) | **PASS** (FQBN test only) | **BLOCKED** | **FAIL** (Run `49607300645`) | Failed `esptool` `libz.so.1`; CI lacked `test -s *.bin` |
| 6 | Classic ESP32 Dev Module | `esp32:esp32:esp32` | `esp32:esp32@3.1.1` (Xtensa LX6) | **PASS** (FQBN test only) | **BLOCKED** | **NOT VERIFIED** | Zero CI smoke test (especially menu options `CPUFreq`/`FlashSize`/`FlashMode`) |

- **Evidence:** [`features/compiler/types/compiler.types.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/types/compiler.types.ts#L187-L330), [`features/compiler/compiler-engine.test.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/compiler-engine.test.ts#L97-L238), [`.github/workflows/compiler-worker-build.yml`](file:///data/data/com.termux/files/home/ori-v-studio/.github/workflows/compiler-worker-build.yml#L41-L61).
- **Recommended Fix:** Expand `compiler-worker-build.yml` to compile all 6 FQBNs inside `--network=none --read-only --cap-drop=ALL`, assert non-empty primary + `.elf` + `firmware.map` outputs for each, and run `features/compiler/compiler-engine.test.ts` inside a CI job where `ORIV_COMPILER_ISOLATION_MODE=container` + `oriv-compile-worker:ci` is present (so the live AVR/ESP32 tests execute instead of skipping).

---

### Investigation 5 — Dependency Security (`20` `npm audit` Advisories)

- **Classification:** `CONFIRMED`
- **Severity:** **Medium** (3 High advisories — 1 runtime client, 2 build/dev; 17 Moderate — predominantly `firebase-tools` devDependency)
- **Complete Breakdown (`npm audit --json` + `npm explain`):**

| Package | Severity | Direct? | Installed Version(s) | Dependency Path | Patched / Fix Info | Breaking-Change Risk |
| :--- | :---: | :---: | :--- | :--- | :--- | :--- |
| `dompurify` | **High** | Transitive (runtime) | `3.4.17` | `dompurify@3.4.17` <- `monaco-editor@0.58.0` <- `@monaco-editor/react@4.7.0` | `<3.5.0` (`SAFE_FOR_TEMPLATES` bypass); `fix: true` | **Low–Medium:** Verify if newer `monaco-editor` (`<1.0`) bundles `dompurify >= 3.5.0`; test Monaco editor rendering & SSR/client hydration |
| `postcss` | **High** | Transitive (build-time) | `8.4.31` (nested in `next`) | `postcss@8.4.31` <- `next@15.5.29` (top-level `postcss@8.5.35` is clean) | `<=8.5.22`; `npm audit` suggests `next@16.5.2` (`isSemVerMajor: true`) | **High:** Upgrading Next 15 -> Next 16 is a major framework upgrade requiring full build + API + App Router regression testing |
| `tar` | **High** | Transitive (dev/build) | `7.5.24` (and `8.1.8` in `node-gyp`) | `tar@7.5.24` <- `firebase-tools@15.39.0` & `@tailwindcss/oxide@4.1.11` | `<8.0.2` (`8.1.8` is clean; `7.5.24` flagged) | **Medium:** `tar@8.x` is semver-major; only affects dev/build tools (`firebase-tools`, `@tailwindcss/oxide`), **not** runtime server/client bundles |
| `monaco-editor` | Moderate | Transitive (runtime) | `0.58.0` | `@monaco-editor/react@4.7.0` -> `monaco-editor@0.58.0` | Wrapper for `dompurify` | Tied to `dompurify` above |
| `next` | Moderate | **Direct** (runtime) | `15.5.29` | Root `package.json` | Wrapper for `postcss@8.4.31` (`next@16.5.2` major) | **High** (Next 15 -> 16) |
| `@tailwindcss/typography` + `postcss-selector-parser` | Moderate | **Direct** (build-time) | `0.5.20` -> `6.0.10` | Root `package.json` devDependencies | `postcss-selector-parser >= 6.1.5`; `npm audit` suggests **downgrading** `@tailwindcss/typography` to `0.5.4`! | **High if auto-fixed** (`0.5.20` -> `0.5.4` breaks Tailwind v4 CSS `@plugin`); safe fix is resolving `postcss-selector-parser >= 6.1.5` |
| `firebase-tools` + 11 transitive (`@google-cloud/pubsub`, `@opentelemetry/core`, `archiver`, `archiver-utils`, `exegesis`, `gaxios`, `glob`, `minimatch`, `rimraf`, `uuid`, `zip-stream`) | Moderate | **Direct** (dev-only) | `firebase-tools@15.39.0` | Root `package.json` `devDependencies` (CLI tool) | `npm audit` suggests **downgrading** `firebase-tools` to `14.23.0` (`isSemVerMajor: true`) | **High if auto-fixed** (breaks Firestore named-DB/rules tooling compatibility); zero runtime production exposure |
| `google-gax` | Moderate | Transitive (dev-only) | `5.0.8` (nested under `firebase-tools`) | `firebase-tools` -> `rimraf` -> `glob` | `fix: true` (`devDependency`) | Low (dev-only) |

- **Recommended Fix:** **Never** run `npm audit fix` / `npm audit fix --force`. Address `dompurify` (`monaco-editor`) first on a dedicated branch in Linux CI, evaluate `next` 15.x latest patch vs 16.x migration explicitly, and treat `firebase-tools` / `@tailwindcss/oxide` `tar` advisories as dev/build-only until upstream releases patched `tar@8` ranges.

---

### Investigation 6 — Firebase Static Audit vs Emulator Gap

- **Classification:** `CONFIRMED` (Static Pass) / `ENVIRONMENT BLOCKED` (Live Emulator)
- **Severity:** **High** (Pre-deploy verification gap; deployment remains **ON HOLD**)
- **Evidence:**
  - `lib/firebase/firebase-architecture.test.ts` (`8/8` pass) & `server/security/firebase-remediation-sprint01.test.ts` (`10/10` pass).
  - [`firestore.indexes.json`](file:///data/data/com.termux/files/home/ori-v-studio/firestore.indexes.json): `35` composite indexes, `0` field overrides.
  - [`firebase-blueprint.json`](file:///data/data/com.termux/files/home/ori-v-studio/firebase-blueprint.json): `31` collections matching `FIRESTORE_COLLECTIONS`.
  - [`storage.rules`](file:///data/data/com.termux/files/home/ori-v-studio/storage.rules#L105-L114): `0` errors, `1` warning (`no-open-reads`) on `match /community/{projectId}/thumbnails/{fileName} { allow read: if true; }` (intentional public community thumbnail read, but unverified against Firestore `communityProjects` existence).
  - Host check: `java: NOT FOUND`, `firebase: NOT FOUND` (`firebase-tools@15.39.0` is in `devDependencies`, usable via `npx firebase`, but Emulator Suite requires Java JDK 17+).
- **What Remains Unverified Without Java + Emulator:**
  1. Runtime execution of all `firestore.rules` `match` blocks (`get()` / `exists()` calls against named DB `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`, `isValidBuild`, `comments`, `projects`, `workspaces`, `roleAssignments`).
  2. Cross-service `storage.rules` `firestore.exists(...)` / `firestore.get(...)` calls pinned to the named Firestore database.
  3. Real composite index query compatibility (`where` + `orderBy` combinations) against Firestore Emulator.
  4. Real `firebase-admin` session cookie verification, token revocation, and Storage VFS upload/delete integration.
- **Recommended Fix:** Add a CI job in `.github/workflows/` with `actions/setup-java@v4` (Java 21) + `npx firebase emulators:exec --only auth,firestore,storage` running `@firebase/rules-unit-testing` specs before any Firebase deployment is ever authorized. Keep Firebase deployment **ON HOLD**.

---

### Investigation 7 — Release Pipeline (`.github/workflows/`)

- **Classification:** `CONFIRMED`
- **Severity:** **High**
- **Evidence:**
  - [`.github/workflows/ci-verification.yml`](file:///data/data/com.termux/files/home/ori-v-studio/.github/workflows/ci-verification.yml#L24-L91): single job `verify-and-build` runs steps sequentially (`tsc` -> `lint` -> `eslint rules` -> `tsx --test` -> `npm run build` -> `upload-artifact` with `if: always()`).
  - Because `Run Core, Auth, ... test suites` failed at `compiler-phase09.test.ts:95`, GitHub Actions skipped `Run Next.js production build` (`if: success()` default), and `Upload standalone build metadata artifact` found no `.next/*-manifest.json` files.
  - [`.github/workflows/compiler-worker-build.yml`](file:///data/data/com.termux/files/home/ori-v-studio/.github/workflows/compiler-worker-build.yml#L10-L61): only triggers on `push` to `workers/compile-worker/**`, `scripts/provision-esp32-classic.sh`, or itself (never on PRs or `server/compiler/**` changes), has no `pull_request` trigger, does not assert output files for Mega or ESP32, and masks worker JSON failures (`"ok":false`) with exit `0`.
  - Both workflows use `@v4` / `@v3` actions triggering Node 20 deprecation warnings on GitHub Actions.
  - Missing pipeline gates: Phase 08 `ContainerSandboxIsolationProvider` live Docker test, Firebase Emulator rules test, Playwright UI E2E test, and `npm audit` reporting.
- **Recommended Fix:**
  1. Separate `verify-and-build` into independent/fan-in jobs (`static-and-tests`, `next-build`, `firebase-emulator`, `isolation-e2e`) or ensure `next-build` still runs on PRs while failing the workflow status if tests fail.
  2. Add strict artifact & JSON `"ok":true` assertions in `compiler-worker-build.yml` across all 6 boards and trigger on `pull_request` for `server/compiler/**` + `workers/compile-worker/**`.
  3. Add a Phase 08 Docker terminal execution smoke test (`ORIV_TERMINAL_SANDBOX_MODE=container`).

---

## 3. Remediation Summary Matrix, Dependencies & Sequencing

| Order | Item | Target Files Requiring Changes | Frozen Ph 07–09 Touched? | Risk / Regression Impact | Required Post-Fix Tests |
| :-: | :--- | :--- | :---: | :--- | :--- |
| **1** | Fix CI test assumption (`compiler-phase09.test.ts:95`) | `features/compiler/compiler-phase09.test.ts` (optional: `server/compiler/execution/local-isolated-worker.provider.ts`) | **No** (if test-only) / **Yes** (if provider probe tightened) | Very Low (test-only); Low–Medium if touching provider | `npx tsx --test` (29 files) on `ubuntu-latest` + `npm run build` |
| **2** | Verify Next.js production build in CI | `.github/workflows/ci-verification.yml` (optional job split) | **No** | Low | `npm run build` + `test -f .next/standalone/server.js` in CI |
| **3** | Fix ESP32 `esptool` `noexec` in Docker & enforce CI assertions across all 6 boards | `workers/compile-worker/Dockerfile`, `.github/workflows/compiler-worker-build.yml` (optional: `server/compiler/execution/container-compiler.provider.ts`) | **No** (Dockerfile/CI) / **Yes** (if container limits updated in provider) | Medium — must re-verify `--network=none --read-only --cap-drop=ALL` + all 6 FQBNs | Live Docker compile tests for Uno, Mega 2560, Nano New, Nano Old, DOIT ESP32, Generic ESP32 + `compiler-engine.test.ts` |
| **4** | Add Phase 08 live container terminal verification in CI | `.github/workflows/ci-verification.yml` (or new workflow) | **No** | Low (CI-only smoke test) | Live `ContainerSandboxIsolationProvider` echo/resource-limit/network-deny test |
| **5** | Add Firebase Emulator rules & index verification in CI | `.github/workflows/ci-verification.yml` + new emulator test script | **No** | Low (CI-only; deployment remains ON HOLD) | `firebase emulators:exec` testing `firestore.rules`, `storage.rules`, `firestore.indexes.json` |
| **6** | Triage `dompurify`/`monaco-editor` & evaluate `next` 15->16 upgrade | `package.json`, `package-lock.json` | **No** | **High** for `next` major upgrade; Medium for `monaco-editor` | Full CI `tsc`, `lint`, 29 test files, `next build`, and browser Monaco check |

### Dependencies Between Fixes
- **Item 2 depends on Item 1:** `ci-verification.yml` cannot execute `npm run build` until `compiler-phase09.test.ts:95` stops failing on `ubuntu-latest`.
- **Item 3 (`container-compiler.provider.ts` limits) depends on Item 3 (`Dockerfile` `esptool` fix):** Updating runtime ESP32 container limits should follow verified green ESP32 compilation in `compiler-worker-build.yml`.
- **Item 6 (`next` / `monaco-editor` upgrades) depends on Items 1 & 2:** Dependency upgrades must not be merged until CI `next build` is green and gating PRs.

### Explicit Approval Requirements
Before any implementation begins, explicit user approval is required for:
1. Modifying `features/compiler/compiler-phase09.test.ts` and `.github/workflows/*` (CI & test fixes).
2. Modifying `workers/compile-worker/Dockerfile` for the `esptool` Python/non-PyInstaller fix.
3. Any modification to **frozen Phase 09** files (`server/compiler/execution/local-isolated-worker.provider.ts`, `server/compiler/execution/container-compiler.provider.ts`) — note Phase 07 and Phase 08 files require **zero** code modifications to resolve these blockers.
4. Any `package.json` / `package-lock.json` dependency updates (`monaco-editor`, `next`, etc.).
5. Any future Firebase deployment authorization (currently **STRICTLY ON HOLD**).
