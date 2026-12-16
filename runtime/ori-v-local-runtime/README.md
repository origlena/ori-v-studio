# ORI V Local Runtime Companion

Lightweight local loopback bridge connecting ORI V STUDIO in your browser to microcontroller toolchains installed on your workstation (`arduino-cli`, `arduino:avr`, `esp32:esp32`, `esp8266:esp8266`, `rp2040:rp2040`).

## Security Design

- Binds strictly to `127.0.0.1` (default port `41720`).
- Rejects unapproved `Origin` headers.
- Requires one-time 6-digit pairing code exchange for a session bearer token.
- No generic shell execution API (`/v1/health`, `/v1/pair`, `/v1/disconnect`, `/v1/detect`, `/v1/compile` only).
- Compiles inside an ephemeral sandboxed temp directory with traversal protection and automatic cleanup.

## Quick Start

```bash
cd runtime/ori-v-local-runtime
node server.mjs
```

Copy the 6-digit pairing code shown in the terminal into **ORI V STUDIO -> Dependencies -> Pair Local Runtime**.
