# Real AVR Simulation Engine (`avr8js`)

## 1. Architecture & Execution Pipeline

ORI V STUDIO executes real ATmega microcontroller machine code inside an isolated browser Web Worker (`features/simulation/worker/avr-sim.worker.ts`) using `avr8js`:

- **Intel HEX Parser (`features/simulation/engine/hex-parser.ts`)**: Strict record parsing (`00` data, `01` EOF, `02` extended segment, `04` extended linear), two's-complement checksum validation, missing-EOF rejection, and MCU flash capacity bounds enforcement (32 KB Uno/Nano, 256 KB Mega).
- **AVR Simulation Runner (`features/simulation/engine/avr-runner.ts`)**: Instantiates `CPU`, `AVRIOPort` (`B`, `C`, `D`, plus `E`, `G`, `H` on ATmega2560), `AVRTimer` (Timer0/1/2), `AVRADC`, `AVRUSART`, and `AVRTWI`.
- **Circuit Topology Bridge (`features/simulation/engine/peripheral-bridge.ts`)**: Uses Disjoint Set Union (`CircuitTopologyIndex`) across placed components, 400-point breadboard strips, series resistors, and tactile pushbuttons to map live MCU GPIO/PWM/ADC states directly to board LEDs, RGB LEDs, Servos, Buzzers, L298N H-bridges, HC-SR04 sonar modules, SSD1306 OLED (`0x3C`), LCD 1602 (`0x27`), and BME280 (`0x76`).

## 2. Interactive Controls & Debugger

- **Transport Bar**: Play, Pause, Resume, Stop, Reset CPU, speed multiplier (`0.25x`–`2x`), built-in ATmega328P sample HEX selector, `.hex` upload, and automatic loading of `.hex` images produced by Local Runtime builds.
- **Debugger Dock (`SimulationDebuggerPanel.tsx`)**:
  - **Serial Monitor**: Bidirectional USART0 TX/RX stream (`115200` baud) with input queue pacing (`rxBusy` aware).
  - **GPIO & PWM Pins**: Real-time `HIGH`/`LOW`, `INPUT_PULLUP`/`OUTPUT`/`PWM`/`ANALOG` modes, voltages, and duty cycles.
  - **ADC & I2C Bus**: 10-bit ADC readings, active I2C byte counters, Servo angles, and Ultrasonic distance targets.
- **Bench Inputs (`InteractiveComponentOverlay.tsx`)**: Live tactile Pushbutton press/hold, Potentiometer (0–100%), HC-SR04 distance slider (`2–400 cm`), and BME280 temperature slider (`-20–85 °C`).

## 3. Honest Capability Boundaries

Non-AVR targets (`ESP32 DevKit V1`, `ESP8266 NodeMCU`, `Raspberry Pi Pico`) execute Xtensa or ARM Cortex-M0+ instruction sets that `avr8js` does not emulate. Their capability mode is strictly enforced as `COMPILE_AND_VALIDATE_ONLY` in both UI notices and `AvrSimulationRunner` constructors.
