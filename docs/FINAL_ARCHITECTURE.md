# ORI V STUDIO — Final System Architecture

## 1. Platform Overview

ORI V STUDIO is a browser-based Electronics, Robotics, and IoT engineering platform built with Next.js 15 App Router, React 19, TypeScript, Tailwind CSS v4, Zustand 5, Monaco Editor, Firebase (Auth, Firestore, Storage), `avr8js`, and a user-managed Local Runtime companion daemon.

## 2. Subsystems

### 2.1 Studio IDE & Hardware Design Layer
- **Board & Component Registry (`features/hardware/`)**: Physical millimeter pin geometry (`5 SVG px/mm`), canonical alias resolution, 6 target microcontroller boards, 400-point breadboard strip conductivity modeling, deterministic Electrical Rule Check (DRC) validation, and netlist generation.
- **SVG Hardware Viewport (`components/hardware/`)**: Pan/zoom canvas with orthogonal rounded-corner wire routing, marquee selection, undo/redo snapshots, pin tooltips, and real-time `SimulationNodeVisual` updates (LED brightness, PWM/RGB output, servo needle angle, piezo oscillation, OLED GDDRAM pixels, LCD 1602 text).

### 2.2 Firmware Editor & Persistence
- **Multi-file Workspace (`features/editor/`, `features/filesystem/`)**: Monaco Editor integration, document revision locking, dirty-buffer crash recovery, and VFS reconciliation.
- **Persistence Architecture (`lib/firebase/`, `features/persistence/`)**: Cloud Firestore (31 collections, 35 composite indexes) + Firebase Authentication + Cloud Storage, paired with local browser Demo Mode fallback.

### 2.3 Firmware Compilation Layer
- **Server-Side Isolated Compiler (`server/compiler/`)**: Fail-closed `CompilerIsolationProvider` architecture (`DisabledCompilerIsolationProvider` default, Docker/OCI `ContainerCompilerIsolationProvider`, and gated `LocalIsolatedWorkerProvider`).
- **ORI V Local Runtime (`runtime/ori-v-local-runtime/`, `features/local-runtime/`)**: Standalone Node.js loopback companion (`127.0.0.1:41720`) paired via 6-digit single-use workstation challenge, enabling real `arduino-cli` builds on desktop browsers without relaxing server isolation defaults.

### 2.4 Real Instruction-Level AVR Simulation (`features/simulation/`)
- Runs ATmega328P / ATmega2560 machine code in a dedicated Web Worker (`avr-sim.worker.ts`) using `avr8js` (`CPU`, `AVRIOPort`, `AVRTimer`, `AVRADC`, `AVRUSART`, `AVRTWI`).
- Bridges electrical circuit topology (`CircuitTopologyIndex`) to live peripheral models: Pushbuttons, Potentiometers (ADC), Timer0/1/2 PWM, Servo angles, Buzzer frequency, HC-SR04 Ultrasonic TRIG/ECHO timing, SSD1306 I2C OLED (`0x3C`), LCD 1602 PCF8574 (`0x27`), and BME280 (`0x76`).
- Enforces honest capability boundaries: ESP32, ESP8266, and RP2040 are explicitly labeled `COMPILE_AND_VALIDATE_ONLY`.
