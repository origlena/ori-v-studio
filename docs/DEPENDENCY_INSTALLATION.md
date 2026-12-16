# Dependency Installation & Version-Pinned Library Center

## 1. Overview

The **Dependency Center** (`/dashboard/dependencies` and `/dependencies`) provides transparent tooling detection and deterministic library version pinning for ORI V STUDIO firmware projects.

## 2. Features

- **Curated Embedded Library Catalog (`features/dependencies/library-catalog.ts`)**: Verified Arduino/IoT libraries (e.g., `Adafruit SSD1306`, `Adafruit GFX Library`, `Adafruit BME280 Library`, `LiquidCrystal I2C`, `Servo`, `PubSubClient`, `ArduinoJson`, `DHT sensor library`, `MPU6050`) with board compatibility metadata, header includes, and transitive dependency resolution.
- **Deterministic Dependency Resolver (`features/dependencies/dependency-resolver.ts`)**: Resolves exact pinned versions, detects transitive dependencies (for example, `Adafruit SSD1306` -> `Adafruit GFX Library` + `Adafruit BusIO`), and warns on board incompatibilities before compilation.
- **Direct Project Binding**: When a Studio workspace project is loaded, dependencies can be pinned/removed directly into `project.libraries` (`name@version`), persisted with the project, and forwarded as `--library` / `arduino-cli lib` references during builds.
- **Local Toolchain Verification**: Displays live detected `arduino-cli` path/version, installed board cores, and installed libraries whenever paired with ORI V Local Runtime, plus exact copyable `arduino-cli` install commands for missing cores or packages.

## 3. Security Notes

- The Dependency Center never scrapes untrusted package registries from the backend or executes unpinned `curl | sh` scripts.
- All CLI commands displayed are explicit, inspectable `arduino-cli core install` / `arduino-cli lib install` invocations executed by the workstation operator or vetted through Local Runtime allowlists.
