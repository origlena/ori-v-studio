# ORI V STUDIO — Hardware & Runtime Test Matrix

**Last Updated:** December 16, 2026

| Test Case / Target | Test File | Verified Behavior | Status |
| :--- | :--- | :--- | :--- |
| **Arduino Uno R3 (ATmega328P)** | `src/runtime/tests/avr-hardware.test.ts` | Loads Intel HEX, drives `D13` HIGH/LOW from `D2` input, transmits `OK\n` on USART0, echoes UART RX byte + 1 | **UNIT + INTEGRATION TESTED** |
| **Arduino Uno Timer0 & ADC** | `src/runtime/tests/avr-hardware.test.ts` | Fires `TIMER0_OVF` ISR (`0x20`), completes 10-bit ADC read on `A0` (2.5V → `ADCH=2` → `D9` HIGH) | **UNIT + INTEGRATION TESTED** |
| **Arduino Nano New (`atmega328`)** | `src/runtime/tests/avr-hardware.test.ts` | Loads HEX, executes GPIO, UART TX/RX, pause/resume/reset/stop | **UNIT + INTEGRATION TESTED** |
| **Arduino Nano Old (`atmega328old`)** | `src/runtime/tests/avr-hardware.test.ts` | Loads HEX, executes GPIO, UART TX/RX, pause/resume/reset/stop | **UNIT + INTEGRATION TESTED** |
| **Arduino Mega 2560 (`atmega2560`)** | `src/runtime/tests/avr-hardware.test.ts` | Enables 22-bit PC mode, drives `D13` (`PB7`), extended `Port L` (`D49`/`PL0`), USART0, fires ATmega2560 `TIMER0_OVF` (`0x2E`) | **UNIT + INTEGRATION TESTED** |
| **Raspberry Pi Pico (RP2040)** | `src/runtime/tests/rp2040-hardware.test.ts` | Decodes UF2 (`0xE48BFF56`), executes Thumb-1 on `CortexM0Core`, drives `GP25` via `IO_BANK0`+`SIO`, transmits `RP\n` on `UART0`, rejects bad UF2 | **UNIT + INTEGRATION TESTED** |
| **ESP32 DevKit V1 / STM32** | `src/runtime/tests/runtime-engine.test.ts` | Honestly returns `unsupported_target` in browser; refuses fake simulation | **UNIT TESTED** |
| **Circuit-to-Runtime Bridge** | `src/runtime/tests/runtime-engine.test.ts` | Uno `D13` → `220Ω` → LED glow, Potentiometer → `A0` (`4.0V`), Pushbutton bridge, HC-SR04 `TRIG` → `ECHO` pulse, HD44780 4-bit LCD decoding | **INTEGRATION TESTED** |
| **Watchdog, Multi-Instance & Caps** | `src/runtime/tests/runtime-engine.test.ts` | Trips watchdog at 50k cycles, isolates 2 concurrent `RuntimeEngine` instances, rejects `> 4 MB` firmware and bad HEX checksums | **UNIT TESTED** |
| **E2E Compiler API → Browser AVR** | `src/runtime/tests/compiler-queue-storage.test.ts` | `POST /api/builds` → Queue → Mock Isolated Worker → SHA-256 Artifact Storage → `GET /api/builds/[id]/artifacts` → `AvrEmulatorAdapter` → Circuit LED ON | **INTEGRATION TESTED** |
| **Live Docker 6-Board Compile** | `.github/workflows/compiler-worker-build.yml` | Triggered in GitHub Actions Linux CI (`--network=none --read-only --cap-drop=ALL`) — Run [`49705285138`](https://github.com/origlena/ori-v-studio/actions/runs/49705285138) | **LIVE VERIFIED (CI)** |
