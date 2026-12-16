# ORI V Local Runtime Setup Guide

## Overview

`ORI V Local Runtime` (`runtime/ori-v-local-runtime/`) is an optional, user-owned localhost daemon that lets desktop browsers compile real `.ino`/`.cpp` Arduino sketches via the user's locally installed `arduino-cli`, then load compiled AVR `.hex` binaries straight into ORI V STUDIO's browser simulator.

> **Mobile & Sandbox Compatibility**: Mobile/touch devices do not run local daemons; on desktop browsers, pairing is strictly loopback-only (`127.0.0.1:41720`) and user-initiated.

## 1. Prerequisites

1. Node.js 20+
2. `arduino-cli` installed on your workstation and available in `PATH` (or configured via `ORI_V_ARDUINO_CLI_PATH`).
3. Board cores installed for your targets (e.g., `arduino:avr`, `esp32:esp32`, `esp8266:esp8266`, `rp2040:rp2040`).

## 2. Starting the Daemon

```bash
node runtime/ori-v-local-runtime/server.mjs
```

Optional environment configuration:
- `ORI_V_RUNTIME_PORT` (default `41720`)
- `ORI_V_ALLOWED_ORIGINS` (comma-separated browser origins, e.g. `http://localhost:3000,https://your-studio-domain.example`)
- `ORI_V_ARDUINO_CLI_PATH` (explicit `arduino-cli` executable path)

## 3. Pairing Flow in the Browser

1. Start the daemon and copy the 6-digit pairing code printed in your terminal (or trigger a new challenge from the Studio **Build Configuration** menu or **Dependency Center**).
2. Enter the 6-digit code in **ORI V Local Runtime Companion -> Pair**.
3. The browser exchanges the code via `POST http://127.0.0.1:41720/v1/pair/exchange` and stores the single-session Bearer token in `sessionStorage` only.
4. Click **Detect Toolchains** to verify installed `arduino-cli` version, cores, and libraries.
5. Click **Build** in Studio: builds automatically route locally and any resulting AVR `.hex` artifact loads into `useSimulationStore` for immediate simulation.

## 4. Security Properties

- Binds strictly to `127.0.0.1` (never `0.0.0.0`).
- Rejects requests without an exact allowlisted `Origin` header (`403 ORIGIN_FORBIDDEN`).
- Rate-limits failed 6-digit pairing attempts (`429`).
- Executes `arduino-cli` using `execFile` (`shell: false`), strict FQBN allowlisting, traversal-proof relative paths, bounded output sizes, and timeout cancellation.
- Supports immediate token revocation via `POST /v1/disconnect`.
