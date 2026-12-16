# Firmware Compilation Architecture

## 1. Dual Execution Model

ORI V STUDIO separates **Cloud/Server Isolated Compilation** from **User-Managed Local Runtime Compilation**:

1. **Server-Side Compilation (`server/compiler/`)**
   - Uses a fail-closed `CompilerIsolationProvider` registry.
   - `DisabledCompilerIsolationProvider` is the default (`503 TOOLCHAIN_UNAVAILABLE`) so no untrusted compilation ever runs directly on the web application host.
   - When deployed with a verified Linux Docker/OCI worker (`ContainerCompilerIsolationProvider`) or an explicitly verified isolated worker (`LocalIsolatedWorkerProvider`), compiles `arduino:avr:uno`, `arduino:avr:nano`, `arduino:avr:mega`, and `esp32:esp32:esp32` inside resource-capped ephemeral sandboxes.
   - Generates verified SHA-256 checksummed firmware artifacts (`.hex`, `.bin`, `.elf`) with structured GCC/Clang diagnostics mapped back to Studio Monaco Editor lines.

2. **Local Workstation Compilation (`runtime/ori-v-local-runtime/`)**
   - Supports all 6 selectable hardware boards (`Arduino Uno`, `Arduino Mega 2560`, `Arduino Nano V3`, `ESP32 DevKit V1`, `ESP8266 NodeMCU`, `Raspberry Pi Pico`) via explicit FQBN mapping (`resolveLocalCompileFqbn`).
   - Returns structured build diagnostics, flash/SRAM memory utilization summaries, and inline AVR `.hex` payloads (`primaryHexText`) directly to `useCompiler` and `useSimulationStore`.

## 2. Safety & Validation Rules

- Source filenames are strictly validated via `isSafeSourcePath` (`.ino`, `.cpp`, `.c`, `.h`, `.hpp`, `.txt`, `.json` only; zero path traversal).
- Compiler flags and optimization levels are mapped via strict allowlists (`-Os`, `-O2`, `-O1`, `-O0`), preventing shell flag injection.
- `SUPPORTED_BOARD_TOOLCHAINS` preserves server build API contract invariants (`GET /api/compiler/targets`).
