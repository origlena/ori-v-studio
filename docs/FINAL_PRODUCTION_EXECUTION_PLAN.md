# ORI V STUDIO — Final Production Execution Plan

**Product Identity:** ORI V STUDIO — *Design. Code. Simulate. Build.*  
**Status:** Production Transformation, Redesign & Release Execution  
**Scope:** User-Managed Toolchain Architecture, Dependency Center, ORI V Local Runtime Companion, Real Instruction-Level AVR Hardware Simulation Engine (`avr8js`), Complete Web UI Redesign & Mobile/PWA Polish, Documentation, and Release Verification.

---

## 1. Current Repository Architecture Audit

1. **Application Stack:** Next.js 15.4 App Router, React 19, TypeScript 5.9, Tailwind CSS v4, Zustand 5, Monaco Editor, Zod 4, Firebase Client + Admin SDK (`firebase` + `firebase-admin`), `avr8js` (installed).
2. **Persistence & Rules Invariant:**
   - Named Firestore database `ai-studio-orivstudio-4de9cc89-43f0-4cf7-a2d3-61629be980bf`.
   - 31 Firestore collections and 35 composite indexes.
   - `firestore.rules` enforces a strict board allowlist (`arduino-uno`, `arduino-nano`, `esp32-devkit`, `rp2040-pico`, `stm32-nucleo`, `custom-generic`). Newer boards (`arduino-mega`, `esp8266-nodemcu`) are persisted safely via `mapBoardForFirestorePersistence` -> `custom-generic` and restored deterministically via `restoreBoardFromFirestoreRecord`, preserving production rules untouched.
3. **Existing Subsystems:**
   - **Phases 01–07:** Studio workspace shell, Monaco multi-file code editor with revision locking & crash recovery, SVG Circuit Designer (`BoardCanvas`, `BoardScene`, `HardwareRenderer`, `PinRenderer`), netlist builder, and electrical DRC validator.
   - **Phase 08 & 09:** Hardened fail-closed server Terminal & Compiler isolation providers (`Disabled*` default; optional verified container/local-isolated providers).

---

## 2. Identified Production Gaps & Technical Debt

1. **Server Toolchain Coupling:** Browser users previously had no clean pathway to compile against locally installed `arduino-cli` / `avr-gcc` / `esp32` / `esp8266` / `rp2040` SDKs managed on their own workstation, leaving cloud deployments without heavy toolchains unable to compile real firmware.
2. **Missing Dependency & Toolchain Guidance:** No dedicated Dependency Center exists to explain supported hardware targets, exact disk footprints, verified official installation documentation, live detection status, or pairing controls.
3. **Simulation Engine Absent:** `SimulationShellStatus` only checked editor/shell state without instruction-level MCU simulation, live peripheral signal propagation, interactive hardware inputs (pushbuttons, potentiometers, distance sensors), or live I2C OLED / LCD / Serial TX-RX / PWM visualization.
4. **Incomplete Hardware Catalog & Placeholder Copy:** Missing `ESP8266 NodeMCU`, `Arduino Mega 2560` SVG/netlist completeness, `Potentiometer`, `RGB LED`, `Piezo Buzzer`, and `LCD 1602 I2C`; stale `"Sprint 01"` / `"Sprint 02"` / `"Sprint 04"` labels remain in multiple UI files and templates.

---

## 3. Target Production Architecture

### A. User-Managed Dependency Center (`/dashboard/dependencies` & `/dependencies`)
- Structured catalog covering Arduino Uno R3, Arduino Mega 2560, Arduino Nano V3, ESP32 DevKit V1 / Dev Module, ESP8266 NodeMCU, Raspberry Pi Pico (RP2040), plus Arduino CLI, AVR Core, ESP32 Core, ESP8266 Core, RP2040 Core, and User Libraries.
- Verified official vendor links only (`arduino.cc`, `arduino.github.io/arduino-cli`, `docs.espressif.com`, `arduino-esp8266.readthedocs.io`, `arduino-pico.readthedocs.io`, `raspberrypi.com`).
- Honest, deterministic state model: `Not Installed`, `Download Available`, `Installation Required`, `Detecting`, `Installed`, `Version Mismatch`, `Update Available`, `Unsupported`, `Connection Required`.

### B. ORI V Local Runtime Companion (`runtime/ori-v-local-runtime/`)
- Pure Node.js loopback service (`127.0.0.1:41720` default, configurable port/origins).
- **Zero generic shell endpoints**; strictly allowlisted operations:
  - `GET /v1/health`
  - `POST /v1/pair/challenge` & `POST /v1/pair` (short-lived 6-digit pairing code -> high-entropy bearer session token)
  - `POST /v1/disconnect`
  - `GET /v1/detect` (`arduino-cli version`, `core list`, `lib list`, explicit binary verification)
  - `POST /v1/compile` (allowlisted FQBNs, bounded source size & file count, traversal-proof temp build sandbox, timeout + output buffer limits, `.hex`/`.bin`/`.elf`/`.map` artifacts with SHA-256 checksums, path/secret scrubbing)
- Explicit `Origin` allowlist checks (rejecting missing or non-allowlisted origins on state-changing/sensitive endpoints).

### C. Instruction-Level AVR Firmware Simulation Engine (`features/simulation/`)
- Powered by **`avr8js`** executing inside a bounded Web Worker (`avr-sim.worker.ts`) with cycle budgets and watchdog termination.
- Strict Intel HEX parser (`hex-parser.ts`) validating record checksums, extended addresses, and program flash bounds.
- Peripheral & Circuit Bridge (`peripheral-bridge.ts`) mapping AVR `PORTB`/`PORTC`/`PORTD` (and ATmega2560 ports), PWM OCR timers (`OC0A/B`, `OC1A/B`, `OC2A/B`), `AVRADC`, `AVRUSART` (TX/RX), and `AVRTWI` (I2C) across the user's real circuit netlist (including series resistors, pushbuttons, breadboard rows).
- Live animated SVG visualization in `BoardComponents` (PWM-modulated LEDs, RGB LED color mixing, rotating SG90 servo horn, live SSD1306 128×64 OLED pixel canvas, 2×16 LCD1602 display, L298N speed/direction, active Buzzer indicator, interactive Pushbutton/Potentiometer/HC-SR04 controls).
- Built-in verified pre-assembled ATmega328P Intel HEX demos (explicitly labeled as pre-compiled binaries) + instant `.hex` import + direct handoff from Local Runtime / Compiler builds.
- Honest platform matrix: AVR targets (`arduino-uno`, `arduino-nano`, `arduino-mega`) run `REAL_INSTRUCTION_EMULATION`; non-AVR targets (`esp32-devkit`, `esp8266-nodemcu`, `rp2040-pico`, `stm32-nucleo`) surface `COMPILE_AND_VALIDATE_ONLY` notices rather than faked CPU execution.

### D. Complete UI Redesign & Mobile/PWA Support
- Unified dark (`#080E1A`, `#0B1221`, `#0D1526`) and light (`#F8FAFC`, `#FFFFFF`) engineering workspace styling across Landing, Dashboard, Dependency Center, Studio IDE, and Settings.
- All Sprint milestone placeholders removed; `lucide-react` icons only; `motion/react` transitions; 44px mobile touch targets; PWA `app/manifest.ts`.

---

## 4. Verification Matrix

1. **Static Verification:** `npx tsc --noEmit`, `npm run lint`, `npx eslint firestore.rules storage.rules`.
2. **Automated Suites:**
   - Existing Phase 07/08/09 unit, security, and Firebase 31-collection / 35-index invariant tests.
   - `features/dependencies/dependency-center.test.ts` (catalog completeness, official vendor URL allowlist, state mapping).
   - `features/local-runtime/local-runtime.test.ts` (live loopback server on ephemeral port: origin validation, pairing code exchange, token expiry/revocation, traversal & shell-injection rejection, log scrubbing, mocked `arduino-cli` detection & compile).
   - `features/simulation/simulation-engine.test.ts` (Intel HEX parser validation, invalid HEX rejection, real `avr8js` execution of GPIO Blink, Pushbutton->LED, PWM Timer duty cycle, USART0 Serial TX/RX, ADC0 Potentiometer read, TWI/I2C SSD1306 pixel write, and infinite-loop cycle-budget safety).
3. **Browser Visual & Interactive Verification (`playwright-cli`):**
   - Desktop (`1440×900`) and Mobile (`390×844`) sweeps across `/`, `/dashboard`, `/dashboard/dependencies`, and `/studio/demo-uno-heartbeat` (live Start/Pause/Reset AVR simulation verifying DOM/SVG pin states and Serial Monitor output with zero console/page errors).
4. **Build Gate:** Check `npm run build` / `compile_applet` under host memory limits and document exact verified artifacts.
