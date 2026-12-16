# ORI V STUDIO — Hardware Compilation Matrix (Actual Evidence Only)

**Timestamp:** `2026-12-16T07:35+05:30` (`2026-12-16T02:05Z UTC`)  
**Rule:** *Mocked compilation is NEVER counted as real compilation. Every board status reflects actual observed compiler execution only.*

| # | Family | Board | Exact FQBN | Core Package & Version | Compiler | Primary Artifact | Local Compile | CI Docker Compile | Verified Toolchain / Evidence |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| 1 | AVR | **Arduino Uno R3** | `arduino:avr:uno` | `arduino:avr@1.8.8` | `avr-gcc` | `.hex` | **BLOCKED** | **PASS** (`Run 49698274503`) | `arduino-cli@1.6.0` + `arduino:avr@1.8.8`; `724 B`; `.hex` `1923c082...` |
| 2 | AVR | **Arduino Mega 2560** | `arduino:avr:mega` | `arduino:avr@1.8.8` | `avr-gcc` | `.hex` | **BLOCKED** | **PASS** (`Run 49698274503`) | `arduino-cli@1.6.0` + `arduino:avr@1.8.8`; `1334 B`; `.hex` `fe9d7c1a...` |
| 3 | AVR | **Arduino Nano New** | `arduino:avr:nano:cpu=atmega328` | `arduino:avr@1.8.8` | `avr-gcc` | `.hex` | **BLOCKED** | **PASS** (`Run 49698274503`) | `arduino-cli@1.6.0` + `arduino:avr@1.8.8`; `724 B`; `.hex` `1923c082...` |
| 4 | AVR | **Arduino Nano Old** | `arduino:avr:nano:cpu=atmega328old` | `arduino:avr@1.8.8` | `avr-gcc` | `.hex` | **BLOCKED** | **PASS** (`Run 49698274503`) | `arduino-cli@1.6.0` + `arduino:avr@1.8.8`; `724 B`; `.hex` `1923c082...` |
| 5 | ESP32 | **ESP32 Dev Module** | `esp32:esp32:esp32` | `esp32:esp32@3.1.1` | `xtensa-esp32-elf-gcc` | `.bin` | **BLOCKED** | **PASS** (`Run 49698274503`) | `esp32:esp32@3.1.1` + `esptool==4.8.1`; `294124 B`; `.bin` `c71dcf12...` |
| 6 | ESP32 | **DOIT ESP32 DevKit V1** | `esp32:esp32:esp32doit-devkit-v1` | `esp32:esp32@3.1.1` | `xtensa-esp32-elf-gcc` | `.bin` | **BLOCKED** | **PASS** (`Run 49698274503`) | `esp32:esp32@3.1.1` + `esptool==4.8.1`; `294156 B`; `.bin` `3bebfcf3...` |
| 7 | ESP32 | **ESP32-S2** | `esp32:esp32:esp32s2` | `esp32:esp32@3.1.1` *(pruned)* | `xtensa-esp32s2-elf-gcc` | `.bin` | **BLOCKED** | **NOT VERIFIED** | Stopped: requires frozen Phase 09 + `provision-esp32-classic.sh` approval |
| 8 | ESP32 | **ESP32-S3** | `esp32:esp32:esp32s3` | `esp32:esp32@3.1.1` *(pruned)* | `xtensa-esp32s3-elf-gcc` | `.bin` | **BLOCKED** | **NOT VERIFIED** | Stopped: requires frozen Phase 09 approval |
| 9 | ESP32 | **ESP32-C3** | `esp32:esp32:esp32c3` | `esp32:esp32@3.1.1` *(pruned)* | `riscv32-esp-elf-gcc` | `.bin` | **BLOCKED** | **NOT VERIFIED** | Stopped: requires frozen Phase 09 approval |
| 10 | ESP32 | **ESP32-C6** | `esp32:esp32:esp32c6` | `esp32:esp32@3.1.1` *(pruned)* | `riscv32-esp-elf-gcc` | `.bin` | **BLOCKED** | **NOT VERIFIED** | Stopped: requires frozen Phase 09 approval |
| 11 | ESP8266 | **NodeMCU 1.0** | `esp8266:esp8266:nodemcuv2` | `esp8266:esp8266` *(absent)* | `xtensa-lx106-elf-gcc` | `.bin` | **BLOCKED** | **NOT VERIFIED** | Stopped: requires frozen Phase 09 adapter/enum/rules approval |
| 12 | ESP8266 | **Wemos D1 Mini** | `esp8266:esp8266:d1_mini` | `esp8266:esp8266` *(absent)* | `xtensa-lx106-elf-gcc` | `.bin` | **BLOCKED** | **NOT VERIFIED** | Stopped: requires frozen Phase 09 adapter/enum/rules approval |
| 13 | RP2040 | **Raspberry Pi Pico** | `rp2040:rp2040:rpipico` | `rp2040:rp2040` *(absent)* | `arm-none-eabi-gcc` | `.uf2` | **BLOCKED** | **NOT VERIFIED** | Stopped: requires frozen Phase 09 adapter/artifact approval |

### Sample Library Real Compilation Matrix (10 Required Libraries)
- **`Wire`, `SPI`, `EEPROM`, `Servo`, `ArduinoJson`, `PubSubClient`:** Unit/allowlist verified for `avr`/`esp32` (`PASS`), live compiler integration **`NOT VERIFIED`** (host toolchain absent; awaits CI).
- **`Adafruit GFX Library`, `Adafruit SSD1306`, `FastLED`, `DHT sensor library`:** **`NOT VERIFIED` / MISSING FROM ALLOWLIST** (adding to `CURATED_ARDUINO_LIBRARIES` requires frozen Phase 09 approval in `features/compiler/types/compiler.types.ts` + `Dockerfile`).
