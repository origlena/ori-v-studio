# ORI V STUDIO — Library Ecosystem Audit & Compatibility Matrix

**Audit Date:** `2026-12-16T07:25:31+05:30` (`2026-12-16T01:55Z UTC`)  
**Rule:** *Do not promise every library supports every board. Distinguish static allowlist rules from live compiler verification.*

---

## 1. Current Library Subsystem Audit

- **Registry ([`features/compiler/types/compiler.types.ts`](file:///data/data/com.termux/files/home/ori-v-studio/features/compiler/types/compiler.types.ts#L346-L433)):** Static array `CURATED_ARDUINO_LIBRARIES` containing **9** entries (`3` built-in + `6` external). `buildLibrarySchema` rejects any library name not in `ALLOWED_LIBRARY_NAMES`.
- **Resolver ([`server/compiler/libraries/library-manager.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/libraries/library-manager.ts#L30-L175)):**
  - Blocks URLs, `git+`, `ssh://`, `.git`, and `..` traversal.
  - Detects duplicate entries and checks `curated.architectures.includes(input.architecture)` (currently only `'avr' | 'esp32'`).
  - Scans `.ino`/`.cpp`/`.c` `#include` directives for undeclared curated headers (`detectMissingLibraries`).
- **Docker Provisioning ([`workers/compile-worker/Dockerfile`](file:///data/data/com.termux/files/home/ori-v-studio/workers/compile-worker/Dockerfile#L51-L57)):** Pre-installs 6 pinned external libraries (`Servo@1.3.0`, `ArduinoJson@7.4.3`, `PubSubClient@2.8.0`, `Adafruit BME280 Library@2.3.0`, `Adafruit Unified Sensor@1.2.0`, `Adafruit BusIO@1.17.4`) so offline `--network=none` builds need zero runtime network access.

### Confirmed Gaps & Defects
1. **Container Library Verification Bypass ([`base-arduino.adapter.ts`](file:///data/data/com.termux/files/home/ori-v-studio/server/compiler/targets/base-arduino.adapter.ts#L166-L169)):** When `isolationCaps.mode === 'container'` and the host lacks `/opt/oriv-toolchain` (`listInstalledLibraries()` returns `[]`), the adapter substitutes `request.libraries` as `installedLibraries` — falsely reporting requested libraries as installed in the container without querying the worker image manifest!
2. **Missing Transitive Dependency Resolution:** `library-manager.ts` does not parse `library.properties` `depends=` fields (e.g., `Adafruit BME280 Library` requires `Adafruit Unified Sensor` + `Adafruit BusIO`; `Adafruit SSD1306` requires `Adafruit GFX Library` -> `Adafruit BusIO`; `DHT sensor library` requires `Adafruit Unified Sensor`).
3. **No Dynamic Search / Version Selection / Conflict Detection:** Users cannot search Arduino Library Index (`arduino-cli lib search`), pick multiple pinned versions, or detect conflicting headers across installed libraries.
4. **No `esp8266` or `rp2040` Architecture Modeling:** `CuratedArduinoLibrary.architectures` supports only `'avr' | 'esp32'`.
5. **No Project Dependency Manifest (`libraries.json` / `sketch.yaml`):** `arduino-cli` profile manifests (`sketch.yaml`) are not yet generated or persisted as canonical VFS files.
6. **4 of 10 Representative Sample Libraries Missing:** `Adafruit GFX Library`, `Adafruit SSD1306`, `FastLED`, and `DHT sensor library` are absent from both `CURATED_ARDUINO_LIBRARIES` and `Dockerfile`.

---

## 2. Representative Library Compatibility Matrix (Stage 4 & Stage 9 Targets)

*(Live compilation of these sample libraries against real boards is **NOT YET VERIFIED** in CI; compatibility notes reflect upstream library architecture support and current ORI V STUDIO allowlist status.)*

| Library | Header | In Current Allowlist / Dockerfile? | Transitive Dependencies | AVR (`avr`) | ESP32 (`esp32`) | ESP8266 (`esp8266`) | RP2040 (`rp2040`) | Live Compile Status |
| :--- | :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: |
| **Wire** | `Wire.h` | Yes (`builtIn`, `1.0.0`) | None (core built-in) | Supported (Core) | Supported (Core) | Supported (Core) | Supported (Core) | **NOT VERIFIED** |
| **SPI** | `SPI.h` | Yes (`builtIn`, `1.0.0`) | None (core built-in) | Supported (Core) | Supported (Core) | Supported (Core) | Supported (Core) | **NOT VERIFIED** |
| **EEPROM** | `EEPROM.h` | Yes (`builtIn`, `2.0.0`) | None (core built-in) | Supported (Hardware EEPROM) | Supported (Flash/NVS emulation) | Supported (`EEPROM.begin`) | Supported (`EEPROM.begin`) | **NOT VERIFIED** |
| **Servo** | `Servo.h` | Yes (`1.3.0`, AVR only) | None | Supported (`Servo@1.3.0`) | **Incompatible** *(use `ESP32Servo`)* | Core built-in `Servo` *(different API/pkg)* | Core built-in `Servo` *(different pkg)* | **NOT VERIFIED** |
| **ArduinoJson** | `ArduinoJson.h` | Yes (`7.4.3`) | None (header-only) | Supported *(tight 2 KB SRAM on Uno/Nano)* | Supported | Supported | Supported | **NOT VERIFIED** |
| **PubSubClient** | `PubSubClient.h` | Yes (`2.8.0`) | Requires `Client` (`WiFiClient` / `EthernetClient`) | Supported *(with Ethernet shield)* | Supported (`WiFi.h`) | Supported (`ESP8266WiFi.h`) | Supported *(Pico W `WiFi.h`)* | **NOT VERIFIED** |
| **Adafruit GFX Library** | `Adafruit_GFX.h` | **No (Missing)** | `Adafruit BusIO` | Supported *(watch Flash/SRAM)* | Supported | Supported | Supported | **NOT VERIFIED** |
| **Adafruit SSD1306** | `Adafruit_SSD1306.h` | **No (Missing)** | `Adafruit GFX Library` -> `Adafruit BusIO`, `Wire`, `SPI` | Tight *(1024 B framebuffer = 50% Uno SRAM)* | Supported | Supported | Supported | **NOT VERIFIED** |
| **FastLED** | `FastLED.h` | **No (Missing)** | None | Supported | Version-sensitive *(`esp32@3.1.1` / C3/C6 require `>= 3.9.x`)* | Supported | Supported (PIO) | **NOT VERIFIED** |
| **DHT sensor library** | `DHT.h` | **No (Missing)** | `Adafruit Unified Sensor` | Supported | Supported | Supported | Supported | **NOT VERIFIED** |
| **Adafruit BME280 Library** | `Adafruit_BME280.h` | Yes (`2.3.0`) | `Adafruit Unified Sensor`, `Adafruit BusIO`, `Wire`, `SPI` | Supported | Supported | Supported | Supported | **NOT VERIFIED** |
| **Adafruit Unified Sensor** | `Adafruit_Sensor.h` | Yes (`1.2.0`) | None | Supported | Supported | Supported | Supported | **NOT VERIFIED** |
| **Adafruit BusIO** | `Adafruit_I2CDevice.h` | Yes (`1.17.4`) | `Wire`, `SPI` | Supported | Supported | Supported | Supported | **NOT VERIFIED** |

---

## 3. Security & Reproducibility Policy for Future Universal Library Manager

1. **Offline Compilation Invariant:** User build containers (`--network=none`) MUST **never** fetch libraries from the internet at compile time.
2. **Two-Tier Acquisition Model:**
   - **Tier A (Curated Image Cache):** Pre-baked verified library bundles inside the worker image + version manifest baked into `/opt/oriv-toolchain/manifest.json` (eliminating `base-arduino.adapter.ts`'s blind fallback!).
   - **Tier B (Online Core/Library Provisioner Service):** Isolated admin/worker preparation pipeline running `arduino-cli lib search` / `arduino-cli lib install` into a content-addressed, SHA-256-verified read-only cache volume, resolving `library.properties` `depends=` trees and enforcing `--no-deps` or curated index rules.
   - **Git Dependencies:** Allowed **only** if explicitly enabled via pinned commit SHA + allowlisted host + pre-compile fetch into the offline cache (`git` disabled inside compile containers).
