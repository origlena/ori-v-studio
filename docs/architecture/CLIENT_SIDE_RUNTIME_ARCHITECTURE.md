# ORI V STUDIO — Client-Side Virtual Hardware Runtime Architecture

**Last Updated:** December 16, 2026  
**Architectural Invariant:** Zero continuous simulation CPU/RAM on backend servers. All microcontroller emulation, peripheral evaluation, and circuit signal propagation execute inside dedicated browser Web Workers.

---

## 1. High-Level Architecture

```mermaid
flowchart LR
  UI["Next.js Studio UI (Monaco + BoardCanvas + Serial Monitor + Peripherals)"]
  Store["Zustand useRuntimeStore"]
  Ctrl["BrowserRuntimeController (Main Thread)"]
  Worker["Dedicated Web Worker (runtime.worker.ts)"]
  Engine["RuntimeEngine (Bounded Slice Loop + Watchdog)"]
  Adapter["EmulatorAdapter (AVR / RP2040 / Honest Boundary)"]
  Bridge["CircuitRuntimeBridge (Netlist + Peripheral Models)"]

  UI --> Store
  Store --> Ctrl
  Ctrl -- "Typed WorkerCommandMessage (Transferable)" --> Worker
  Worker --> Engine
  Engine --> Adapter
  Engine --> Bridge
  Bridge -- "Digital / Analog Inputs" --> Adapter
  Adapter -- "GPIO / PWM / UART TX" --> Engine
  Engine -- "Throttled ~20 Hz STATE_SNAPSHOT / SERIAL_TX" --> Ctrl
  Ctrl --> Store
  Store --> UI
```

---

## 2. Module Responsibilities (`src/runtime/`)

| Module | Path | Responsibility |
| :--- | :--- | :--- |
| **Core Contracts & Types** | `src/runtime/core/types.ts`, `emulator-adapter.ts` | Unified `EmulatorAdapter` interface (`initialize`, `loadFirmware`, `start`, `pause`, `resume`, `reset`, `stop`, `dispose`, `getState`, `getDiagnostics`, `connectPeripheral`, `disconnectPeripheral`). |
| **Board Capabilities** | `src/runtime/core/board-support.ts` | Canonical capability matrix (`TIER_1_VERIFIED`, `TIER_2_VERIFIED`, `UNSUPPORTED_IN_BROWSER`). |
| **Firmware Loader** | `src/runtime/core/firmware-loader.ts` | Intel HEX parser (`00`/`01`/`02`/`04` + checksum verification), UF2 512-byte container parser (`0xE48BFF56` RP2040 family ID), format detection, 4 MB browser safety cap. |
| **Runtime Controller** | `src/runtime/core/runtime-controller.ts` | Manages Web Worker lifecycle, 10s command timeout, worker crash recovery, `beforeunload`/`pagehide` termination, and project-switch teardown. |
| **Worker Protocol** | `src/runtime/protocol/messages.ts` | Strongly typed `WorkerCommandMessage` and `WorkerEventMessage` union contracts. |
| **Runtime Engine** | `src/runtime/workers/runtime-engine.ts` | Bounded execution slices (64k cycles AVR / 250k cycles RP2040), UART TX batching (512 B chunks with transferable `ArrayBuffer`), ~20 Hz UI snapshot throttling, cycle watchdog, heap reporting. |
| **Web Worker Entrypoint** | `src/runtime/workers/runtime.worker.ts` | Dedicated module Web Worker with bounded command queue (`MAX_PENDING_MESSAGES = 128`). |
| **Adapters** | `src/runtime/adapters/` | `AvrEmulatorAdapter` (`avr8js`), `Rp2040EmulatorAdapter` (`rp2040js`), `Esp32EmulatorAdapter` (honest boundary), `UnsupportedArchitectureAdapter` (STM32 Tier 4 boundary). |
| **Peripheral Models** | `src/runtime/peripherals/` | Interactive input definitions (`Pushbutton`, `Toggle Switch`, `Potentiometer`, `HC-SR04`, `PIR`, `LDR`, `BME280`, `Bench Power`), stateful 4-bit `Hd44780LcdModel`. |
| **Circuit Bridge** | `src/runtime/circuit/circuit-runtime-bridge.ts` | Union-Find netlist solver bridging MCU GPIO/PWM/ADC pins, passive resistors, breadboard rails, switches, sensors, displays, and live contention detection. |
| **Debugger & Cache** | `src/runtime/debugger/runtime-debugger.ts`, `src/runtime/storage/local-runtime-cache.ts` | PC/SP/flash/pin inspection helper and bounded 12 MB / 8-entry LRU firmware cache. |

---

## 3. Simulation Accuracy Tiers

Every runtime diagnostic and peripheral readout explicitly classifies its fidelity:

1. **`real-firmware-execution`**: Actual machine instructions decoded and executed on the emulated CPU core (`avr8js` / `rp2040js`), including Flash/SRAM, GPIO port registers, timers, interrupts, UART TX/RX, and ADC registers.
2. **`virtual-peripheral-behavior`**: Deterministic circuit-level device models reacting to real MCU pin signals and user inputs (5mm LED, RGB LED, Pushbutton, Toggle Switch, Potentiometer, HD44780 16×2 LCD, HC-SR04 TRIG/ECHO timing, PIR, LDR, Bench Power Supply).
3. **`approximate-simulation`**: Simplified behavioral estimates where full electromechanical physics or acoustic synthesis is out of scope (DC motor CW/CCW + duty speed %, piezo buzzer frequency estimation from pin transitions, SG90 PWM-duty-to-angle mapping).
4. **`unsupported`**: Explicitly flagged `Unsupported target` (ESP32 Xtensa LX6, STM32 Cortex-M4, Wi-Fi/BLE radios).

---

## 4. Runtime Lifecycle & Safety Controls

- **Honest UI States**: `Idle`, `Build queued`, `Compiling`, `Compilation failed`, `Firmware ready`, `Initializing emulator`, `Running`, `Paused`, `Stopped`, `Unsupported target`, `Runtime error`.
- **Main-Thread Protection**: Execution slices yield via `setTimeout(..., 4)` inside the dedicated worker; heavy loops never run on the React main thread.
- **Cleanup Guarantees**:
  - `StudioWorkspace` calls `useRuntimeStore.getState().disposeRuntime()` on unmount.
  - Switching projects or boards in `syncProjectCircuit` terminates any previous worker immediately.
  - `BrowserRuntimeController` registers `beforeunload` and `pagehide` handlers to terminate the worker on tab close.
