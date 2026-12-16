# ORI V STUDIO — Verified Hardware Compatibility Matrix

**Audit Date:** `2026-12-16T07:25:31+05:30` (`2026-12-16T01:55Z UTC`)  
**Rule:** *No board is marked supported without actual verified compilation evidence. Mocked unit tests never count as compilation.*

---

## 1. Comprehensive Board Compatibility Matrix (13 Requested Targets)

| # | Family | Board Display Name | Exact FQBN | Platform Package & Index | Target Core Version | Required Compiler | Required Tools | Min Worker RAM / Disk (Build) | Supported Output Artifacts | Current Compile Status | Last Verified Toolchain |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :---: | :--- |
| 1 | AVR | **Arduino Uno R3** | `arduino:avr:uno` | `arduino:avr` (Built-in `package_index.json`) | `1.8.8` | `avr-gcc` (`7.3.0-atmel3.6.1-arduino7`) | `arduino-cli`, `avr-g++`, `avr-objcopy`, `avr-size` | `512 MiB` RAM / `~250 MiB` image layer | `.hex`, `.elf`, `.map`, `build-report.json` | **VERIFIED IN CI DOCKER** (`Run 49607300645`) | `arduino-cli@1.6.0` + `arduino:avr@1.8.8` |
| 2 | AVR | **Arduino Mega 2560** | `arduino:avr:mega` | `arduino:avr` (Built-in `package_index.json`) | `1.8.8` | `avr-gcc` (`7.3.0-atmel3.6.1-arduino7`) | `arduino-cli`, `avr-g++`, `avr-objcopy`, `avr-size` | `512 MiB` RAM / `~250 MiB` image layer | `.hex`, `.elf`, `.map`, `build-report.json` | **VERIFIED IN CI DOCKER** (`Run 49607300645`) | `arduino-cli@1.6.0` + `arduino:avr@1.8.8` |
| 3 | AVR | **Arduino Nano New** | `arduino:avr:nano:cpu=atmega328` | `arduino:avr` (Built-in `package_index.json`) | `1.8.8` | `avr-gcc` (`7.3.0-atmel3.6.1-arduino7`) | `arduino-cli`, `avr-g++`, `avr-objcopy`, `avr-size` | `512 MiB` RAM / `~250 MiB` image layer | `.hex`, `.elf`, `.map`, `build-report.json` | **NOT VERIFIED** *(FQBN configured; no CI smoke test)* | None (live compile not executed) |
| 4 | AVR | **Arduino Nano Old** | `arduino:avr:nano:cpu=atmega328old` | `arduino:avr` (Built-in `package_index.json`) | `1.8.8` | `avr-gcc` (`7.3.0-atmel3.6.1-arduino7`) | `arduino-cli`, `avr-g++`, `avr-objcopy`, `avr-size` | `512 MiB` RAM / `~250 MiB` image layer | `.hex`, `.elf`, `.map`, `build-report.json` | **NOT VERIFIED** *(FQBN configured; no CI smoke test)* | None (live compile not executed) |
| 5 | ESP32 | **ESP32 Dev Module** | `esp32:esp32:esp32` *(supports `:CPUFreq=...,FlashSize=...,FlashMode=...`)* | `esp32:esp32` (`espressif.github.io/arduino-esp32/package_esp32_index.json`) | `3.1.1` | `xtensa-esp32-elf-gcc` (`esp-13.2.0`) | `arduino-cli`, `esptool`, `mkspiffs`/`mklittlefs`, `python3` | `1024 MiB` RAM / `~1.5–2.5 GiB` disk | `.bin`, `.elf`, `.map`, `build-report.json` *(needs `.bootloader`/`.partitions`/`.merged`)* | **NOT VERIFIED** *(FQBN configured; no CI test; `esptool` `noexec` blocker)* | None |
| 6 | ESP32 | **DOIT ESP32 DevKit V1** | `esp32:esp32:esp32doit-devkit-v1` | `esp32:esp32` (`espressif.github.io/arduino-esp32/package_esp32_index.json`) | `3.1.1` | `xtensa-esp32-elf-gcc` (`esp-13.2.0`) | `arduino-cli`, `esptool`, `python3` | `1024 MiB` RAM / `~1.5–2.5 GiB` disk | `.bin`, `.elf`, `.map`, `build-report.json` | **FAIL IN CI** (`Run 49607300645`: `esptool` `libz.so.1` failed under `/tmp` `noexec`) | Failed on `esp32:esp32@3.1.1` |
| 7 | ESP32 | **ESP32-S2** | `esp32:esp32:esp32s2` *(e.g., `esp32s2` / `lolin_s2_mini`)* | `esp32:esp32` (`package_esp32_index.json`) | `3.1.1` (target) | `xtensa-esp32s2-elf-gcc` | `arduino-cli`, `esptool`, `python3` | `1024–1536 MiB` RAM / `+400 MiB` beyond classic | `.bin`, `.elf`, `.map`, `build-report.json` | **NOT SUPPORTED** *(Pruned by `provision-esp32-classic.sh`; not in FQBN/enum/rules)* | None |
| 8 | ESP32 | **ESP32-S3** | `esp32:esp32:esp32s3` *(e.g., `esp32s3`)* | `esp32:esp32` (`package_esp32_index.json`) | `3.1.1` (target) | `xtensa-esp32s3-elf-gcc` | `arduino-cli`, `esptool`, `python3` | `1024–1536 MiB` RAM / `+450 MiB` beyond classic | `.bin`, `.elf`, `.map`, `build-report.json` | **NOT SUPPORTED** *(Pruned by `provision-esp32-classic.sh`; not in FQBN/enum/rules)* | None |
| 9 | ESP32 | **ESP32-C3** | `esp32:esp32:esp32c3` *(e.g., `esp32c3`)* | `esp32:esp32` (`package_esp32_index.json`) | `3.1.1` (target) | `riscv32-esp-elf-gcc` | `arduino-cli`, `esptool`, `python3` | `1024–1536 MiB` RAM / `+450 MiB` beyond classic | `.bin`, `.elf`, `.map`, `build-report.json` | **NOT SUPPORTED** *(Pruned by `provision-esp32-classic.sh`; not in FQBN/enum/rules)* | None |
| 10 | ESP32 | **ESP32-C6** | `esp32:esp32:esp32c6` *(e.g., `esp32c6`)* | `esp32:esp32` (`package_esp32_index.json`) | `3.1.1` (target) | `riscv32-esp-elf-gcc` | `arduino-cli`, `esptool`, `python3` | `1024–1536 MiB` RAM / shared `riscv32-esp-elf` | `.bin`, `.elf`, `.map`, `build-report.json` | **NOT SUPPORTED** *(Pruned by `provision-esp32-classic.sh`; not in FQBN/enum/rules)* | None |
| 11 | ESP8266 | **NodeMCU 1.0 (ESP-12E)** | `esp8266:esp8266:nodemcuv2` | `esp8266:esp8266` (`arduino.esp8266.com/stable/package_esp8266com_index.json`) | `3.1.2` (recommended pin) | `xtensa-lx106-elf-gcc` | `arduino-cli`, `python3`, `mklittlefs`, `mkspiffs`, `esptool.py` | `768–1024 MiB` RAM / `~600 MiB` image layer | `.bin`, `.elf`, `.map`, `build-report.json` | **NOT SUPPORTED** *(No core, adapter, enum, FQBN, or designer model)* | None |
| 12 | ESP8266 | **Wemos D1 Mini** | `esp8266:esp8266:d1_mini` | `esp8266:esp8266` (`arduino.esp8266.com/stable/package_esp8266com_index.json`) | `3.1.2` (recommended pin) | `xtensa-lx106-elf-gcc` | `arduino-cli`, `python3`, `mklittlefs`, `mkspiffs`, `esptool.py` | `768–1024 MiB` RAM / shared with NodeMCU 1.0 | `.bin`, `.elf`, `.map`, `build-report.json` | **NOT SUPPORTED** *(No core, adapter, enum, FQBN, or designer model)* | None |
| 13 | RP2040 | **Raspberry Pi Pico** | `rp2040:rp2040:rpipico` *(Earle Philhower)* or `arduino:mbed_rp2040:pico` | `rp2040:rp2040` (`earlephilhower/arduino-pico` index) | `4.x` (Earle Philhower pinned) | `arm-none-eabi-gcc` | `arduino-cli`, `pqt-gcc`, `pqt-elf2uf2` / `picotool`, `python3` | `1024 MiB` RAM / `~900 MiB` image layer | `.uf2`, `.bin`, `.elf`, `.map`, `build-report.json` | **NOT SUPPORTED** *(In `TargetBoard` + Hardware Designer, **zero** compiler adapter/core)* | None |

---

## 2. Cross-Layer Consistency Gaps

| Target | `types/index.ts` (`TargetBoard`) | `firestore.rules` (`isValidBoard`) | `features/hardware/` (Designer) | `server/compiler/` (Adapter + FQBN) |
| :--- | :---: | :---: | :---: | :---: |
| Arduino Uno R3 | Yes | Yes (`arduino-uno`) | Yes | Yes (`arduino:avr:uno`) |
| Arduino Nano (New & Old) | Yes | Yes (`arduino-nano`) | Yes (Nano V3) | Yes (`atmega328`, `atmega328old`) |
| Arduino Mega 2560 | Yes (`arduino-mega`) | **No** (mapped to `custom-generic`) | **No** | Yes (`arduino:avr:mega`) |
| Classic ESP32 (DevKit V1 / Dev Module) | Yes (`esp32-devkit`) | Yes (`esp32-devkit`) | Yes (DevKit V1) | Yes (broken in Docker `esptool`) |
| ESP32-S2 / S3 / C3 / C6 | **No** | **No** | **No** | **No** (explicitly pruned) |
| ESP8266 (NodeMCU 1.0 / Wemos D1 Mini) | **No** | **No** | **No** | **No** |
| Raspberry Pi Pico (RP2040) | Yes (`rp2040-pico`) | Yes (`rp2040-pico`) | Yes | **No** |

**Key Architectural Observation:** Because `firestore.rules` deployment is currently **ON HOLD**, adding new board variants (like `ESP32-S2/S3/C3/C6`, `NodeMCU 1.0`, `Wemos D1 Mini`) before deploying updated `firestore.rules` requires either:
- Extending `boardId` mapping via `TargetBoard.CUSTOM_GENERIC` + `fqbn`/`processorId` in `lifecycle.ts` (preserving deployed rules, as done for `ARDUINO_MEGA`), **or**
- Updating `firestore.rules` (`isValidBoard` + `architecture` list) in the coordinated Firebase deployment release gate.
