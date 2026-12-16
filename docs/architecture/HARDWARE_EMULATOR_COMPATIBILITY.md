# ORI V STUDIO — Hardware & Emulator Compatibility Matrix

**Last Updated:** December 16, 2026

---

## 1. Microcontroller Target Matrix

| Target Board | `TargetBoard` Enum | Cloud Compilation | Browser Runtime Adapter | Firmware Formats | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Arduino Uno R3** (ATmega328P) | `arduino-uno` | `arduino:avr:uno` (`arduino:avr@1.8.8`) | `AvrEmulatorAdapter` (`avr8js`) | `.hex` | **TIER_1_VERIFIED** |
| **Arduino Nano New** (ATmega328P Optiboot) | `arduino-nano` (`atmega328`) | `arduino:avr:nano:cpu=atmega328` | `AvrEmulatorAdapter` (`avr8js`) | `.hex` | **TIER_1_VERIFIED** |
| **Arduino Nano Old Bootloader** | `arduino-nano` (`atmega328old`) | `arduino:avr:nano:cpu=atmega328old` | `AvrEmulatorAdapter` (`avr8js`) | `.hex` | **TIER_1_VERIFIED** |
| **Arduino Mega 2560** (ATmega2560) | `arduino-mega` (`atmega2560`) | `arduino:avr:mega` | `AvrEmulatorAdapter` (`avr8js` 22-bit PC + Ports A–L + Timers 0–5 + USART0–3) | `.hex` | **TIER_1_VERIFIED** |
| **Raspberry Pi Pico** (RP2040) | `rp2040-pico` | **NOT_SUPPORTED** (cloud core not provisioned) | `Rp2040EmulatorAdapter` (`rp2040js`) | `.uf2`, `.bin` | **TIER_2_VERIFIED** (Bring-your-own UF2/BIN) |
| **ESP32 DevKit V1** (Xtensa LX6) | `esp32-devkit` | `esp32:esp32:esp32doit-devkit-v1` (`esp32:esp32@3.1.1`) | `Esp32EmulatorAdapter` (Honest boundary) | `.bin`, `.elf` | **UNSUPPORTED_IN_BROWSER** |
| **ESP32-S2 / S3 / C3 / C6 / H2** | N/A | **NOT_SUPPORTED** (pruned in Docker image) | **NOT_SUPPORTED** | N/A | **NOT_SUPPORTED** |
| **STM32 Nucleo** | `stm32-nucleo` | **NOT_SUPPORTED** | `UnsupportedArchitectureAdapter` (Tier 4 boundary) | `.bin`, `.elf` | **UNSUPPORTED_IN_BROWSER** |

---

## 2. ESP32 Browser Emulation Feasibility Report

We evaluated browser-compatible ESP32 emulation options:
- **QEMU Espressif fork (`qemu-system-xtensa -M esp32`)**: Requires native compilation to WebAssembly (Emscripten), multi-tens-of-MB WASM binary, ROM/eFuse/flash-MMU setup, and high heap overhead unsuitable for responsive execution on ordinary Android/laptop browsers; no production-ready MIT/Apache npm Web Worker package exists.
- **ESP32-S2 / S3 / C3 / C6**: Not provisioned in compiler worker and not emulated in browser.
- **Decision**: Classic ESP32 compilation stays real and supported in the Docker worker; browser execution fails honestly with `Unsupported target` and zero fake simulation.

---

## 3. Peripheral & Circuit Simulation Coverage

| Component | Catalog ID | Accuracy Classification | Supported Behavior |
| :--- | :--- | :--- | :--- |
| **5mm Indicator LED** | `passive-led-5mm` | `virtual-peripheral-behavior` | Forward voltage check, digital/PWM duty brightness glow |
| **RGB LED (Common Cathode)** | `passive-rgb-led` | `virtual-peripheral-behavior` | R/G/B channel mixing from digital/PWM pins |
| **Tactile Pushbutton** | `passive-pushbutton` | `virtual-peripheral-behavior` | Momentary hold bridges `1A–2A` into MCU input pins |
| **SPDT Toggle Switch** | `passive-toggle-switch` | `virtual-peripheral-behavior` | Latching switch bridging `COM–NO` or `COM–NC` |
| **10kΩ Potentiometer** | `passive-potentiometer` | `virtual-peripheral-behavior` | 0–100% slider driving analog voltage onto MCU ADC pins |
| **220Ω Resistor** | `passive-resistor-220` | `virtual-peripheral-behavior` | Series current limiter validation + net pass-through |
| **Breadboard (400-pt)** | `passive-breadboard` | `virtual-peripheral-behavior` | Authentic 400-point rails & split strips |
| **Piezo Buzzer** | `actuator-buzzer` | `approximate-simulation` | Frequency estimation (Hz) from pin transitions / PWM |
| **SG90 Micro Servo** | `actuator-sg90` | `approximate-simulation` | PWM duty mapped to 0–180° horn rotation |
| **DC Motor & L298N** | `actuator-dc-motor`, `actuator-l298n` | `approximate-simulation` | CW / CCW / BRAKE / COAST direction and duty speed % |
| **LCD 16×2 (Parallel)** | `display-lcd1602` | `virtual-peripheral-behavior` | Stateful 4-bit HD44780 RS/E/D4–D7 nibble decoder |
| **I2C LCD & SSD1306 OLED** | `display-lcd1602-i2c`, `display-ssd1306` | `virtual-peripheral-behavior` | Power & I2C bus readiness inspection (`0x27` / `0x3C`) |
| **HC-SR04 Ultrasonic** | `sensor-hcsr04` | `virtual-peripheral-behavior` | TRIG rising edge triggers `distanceCm * 58 µs` ECHO pulse |
| **PIR Motion / LDR Analog** | `sensor-pir-digital`, `sensor-ldr-analog` | `virtual-peripheral-behavior` | Interactive digital motion toggle & analog light slider |
| **Bench Power Rail** | `power-supply-rail` | `virtual-peripheral-behavior` | Configurable 1.8V–12V virtual DC supply + enable toggle |
