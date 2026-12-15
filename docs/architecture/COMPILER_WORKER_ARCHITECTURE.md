# ORI V STUDIO — Compiler Worker Architecture (Phase 09)

**Version:** 2.0.0 (Phase 09)  
**Date:** December 15, 2026

---

## 1. Compiler Isolation Provider Boundary

Aligned with Phase 08's `TerminalIsolationProvider` security model, all firmware compilation runs through `server/compiler/execution/isolation-provider.ts`:

| Provider | Activation | Isolation Controls | Default |
| :--- | :--- | :--- | :--- |
| `DisabledCompilerIsolationProvider` | Default when no verified runtime is configured | Fail-closed; throws `503 COMPILER_ISOLATION_UNAVAILABLE`; spawns zero processes | **YES (Default)** |
| `ContainerCompilerIsolationProvider` | `ORIV_COMPILER_ISOLATION_MODE=container` | Verifies Docker/Podman daemon + worker image (`oriv-compile-worker:latest`); enforces `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--memory=768m`, `--memory-swap=768m`, `--cpus=1.0`, `--pids-limit=64`, `--tmpfs /tmp:rw,noexec,nosuid,size=128m`; executes `docker rm -f` on cancel/timeout | No |
| `LocalIsolatedWorkerProvider` | `ORIV_COMPILER_ISOLATION_MODE=local-isolated` + `ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED=1` | Independently probes Linux `bwrap` or `nsjail`; fails closed if absent. **`shell: false` alone is explicitly rejected as NOT isolation.** | No |
| `MockCompilerIsolationProvider` | Automated tests only (`NODE_ENV=test` or `ORIV_ALLOW_TEST_PROVIDERS=1`) | Refuses instantiation outside test environments; never selectable via default factory | Test Only |

---

## 2. Hardened Compile Worker (`workers/compile-worker/`)

- **`worker.mjs`**:
  - Accepts a single stdin JSON payload (`<= 1 MiB`).
  - Validates `buildId`, strict FQBN allowlist (Uno, Nano New/Old, Mega 2560, Classic ESP32 with allowlisted menu options), safe relative paths (`SAFE_PATH_RE`), 25 files / 100 KB per-file / 512 KB total caps, allowlisted flags (`-Os`, `-O2`, `-Og`, `-Wall`, `-Wextra`, `-fno-exceptions`), and blocks filesystem `#include` escapes (`FORBIDDEN_INCLUDE_RE`).
  - Creates ephemeral `0o700` temp workspaces and checks parent directories via `lstat` to reject symlink escapes.
  - Passes `-Wl,-Map=/work-out/firmware.map` to generate GNU ld linker maps alongside `.hex`/`.elf`/`.bin`.
  - Runs `arduino-cli` inside a detached process group (`detached: true`) and forwards `SIGTERM` -> 700ms `SIGKILL` to `-pid` so child `avr-gcc`/`ld` processes never survive as orphans.
  - Bounds stdout/stderr output to 256 KB / 1,000 lines, terminating with `RESOURCE_LIMIT_EXCEEDED` on overflow.
  - Always deletes temporary source/cache directories in `finally`.
- **`launcher.ts`**:
  - Strictly requires verified `sandboxBinary: 'bwrap' | 'nsjail'` and mounts toolchain directories read-only (`--ro-bind` / `-R`) with network unshared (`--unshare-all`).

---

## 3. Targeted Classic ESP32 Provisioning Strategy

Installing the unpinned multi-architecture `esp32:esp32` bundle pulls Xtensa S2/S3 and RISC-V C3/C6/H2 toolchains (>1.5 GB), which causes immediate OOM crashes in RAM-backed 5 GiB development containers (0 B swap).

Phase 09 addresses this cleanly via three mechanisms:
1. **Runtime Guardrail (`evaluateEsp32ProvisioningPolicy` in `toolchain-config.ts`)**: Inspects `/proc/mounts`, total/free RAM, and disk space before allowing provisioning; blocks RAM-backed constrained containers (`totalRamMiB <= 6144`) and reports exact remediation.
2. **Resumable Selective Provisioning Script (`scripts/provision-esp32-classic.sh`)**:
   - Pins `esp32:esp32@3.1.1`.
   - Checks RAM (`>= 2048 MiB`), disk (`>= 2500 MiB`), and tmpfs backing before downloading.
   - Uses `ARDUINO_DIRECTORIES_DOWNLOADS` + stamp verification file (`.oriv-esp32-classic-3.1.1.verified`) for resumable cached provisioning.
   - Prunes unused `riscv32-esp-elf*`, `esp32s2-elf*`, `esp32s3-elf*`, `esp32c3-elf*`, `esp32c6-elf*`, `esp32h2-elf*`, and `openocd-esp32*` packages so only classic `xtensa-esp32-elf-gcc` remains.
3. **External Docker & CI Worker Build (`workers/compile-worker/Dockerfile` & `.github/workflows/compiler-worker-build.yml`)**:
   - Builds pinned `arduino-cli@1.6.0`, `arduino:avr@1.8.8`, pinned curated libraries (`Servo@1.3.0`, `ArduinoJson@7.4.3`, `PubSubClient@2.8.0`, `Adafruit BME280 Library@2.3.0`, `Adafruit Unified Sensor@1.2.0`, `Adafruit BusIO@1.17.4`), and optional targeted classic `esp32:esp32@3.1.1` in GitHub Actions or dedicated build hosts.
   - Runs as unprivileged `orivbuilder` user with zero application secrets baked into the image.
