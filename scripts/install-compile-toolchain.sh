#!/usr/bin/env bash
# ORI V STUDIO — Shared Pinned Firmware Toolchain Installer
# Used by dedicated compiler worker images (`deploy/Dockerfile.worker-agent`)
# to provision pinned Arduino CLI, AVR core, curated libraries, and immutable manifest.json.
set -euo pipefail

ARDUINO_CLI_VERSION="${ARDUINO_CLI_VERSION:-1.6.0}"
ARDUINO_AVR_VERSION="${ARDUINO_AVR_VERSION:-1.8.8}"
ARDUINO_ESP32_VERSION="${ARDUINO_ESP32_VERSION:-3.1.1}"
INSTALL_ESP32_CLASSIC="${INSTALL_ESP32_CLASSIC:-false}"
ORIV_TOOLCHAIN_ROOT="${ORIV_TOOLCHAIN_ROOT:-/opt/oriv-toolchain}"

export ARDUINO_DIRECTORIES_DATA="${ORIV_TOOLCHAIN_ROOT}/data"
export ARDUINO_DIRECTORIES_DOWNLOADS="${ORIV_TOOLCHAIN_ROOT}/downloads"
export ARDUINO_DIRECTORIES_USER="${ORIV_TOOLCHAIN_ROOT}/user"
export ARDUINO_METRICS_ENABLED=false
export ARDUINO_UPDATER_ENABLE_NOTIFICATION=false

mkdir -p \
  "${ORIV_TOOLCHAIN_ROOT}/bin" \
  "${ORIV_TOOLCHAIN_ROOT}/data" \
  "${ORIV_TOOLCHAIN_ROOT}/downloads" \
  "${ORIV_TOOLCHAIN_ROOT}/user"

curl -fsSL "https://downloads.arduino.cc/arduino-cli/arduino-cli_${ARDUINO_CLI_VERSION}_Linux_64bit.tar.gz" \
  | tar -xz -C "${ORIV_TOOLCHAIN_ROOT}/bin" arduino-cli
chmod +x "${ORIV_TOOLCHAIN_ROOT}/bin/arduino-cli"

"${ORIV_TOOLCHAIN_ROOT}/bin/arduino-cli" core update-index
"${ORIV_TOOLCHAIN_ROOT}/bin/arduino-cli" core install "arduino:avr@${ARDUINO_AVR_VERSION}"

"${ORIV_TOOLCHAIN_ROOT}/bin/arduino-cli" lib install \
  "Servo@1.3.0" \
  "ArduinoJson@7.4.3" \
  "PubSubClient@2.8.0" \
  "Adafruit BME280 Library@2.3.0" \
  "Adafruit Unified Sensor@1.2.0" \
  "Adafruit BusIO@1.17.4"

node -e '
  const fs = require("fs");
  const { execFileSync } = require("child_process");
  const root = process.env.ORIV_TOOLCHAIN_ROOT || "/opt/oriv-toolchain";
  const raw = execFileSync(`${root}/bin/arduino-cli`, ["lib", "list", "--format", "json"], { encoding: "utf8" });
  const parsed = JSON.parse(raw);
  const libs = (parsed.installed_libraries || [])
    .map(i => i.library)
    .filter(l => l && l.name && l.version)
    .map(l => ({ name: l.name, version: l.version }))
    .sort((a, b) => a.name.localeCompare(b.name));
  fs.writeFileSync(`${root}/manifest.json`, JSON.stringify({ schemaVersion: 1, libraries: libs }, null, 2));
'

if [ "${INSTALL_ESP32_CLASSIC}" = "true" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  ARDUINO_ESP32_VERSION="${ARDUINO_ESP32_VERSION}" \
  ORIV_SKIP_TMPFS_CHECK=1 \
  "${SCRIPT_DIR}/provision-esp32-classic.sh"

  python3 -m venv "${ORIV_TOOLCHAIN_ROOT}/esptool-venv"
  "${ORIV_TOOLCHAIN_ROOT}/esptool-venv/bin/pip" install --no-cache-dir esptool==4.8.1
  for bin in "${ORIV_TOOLCHAIN_ROOT}"/data/packages/esp32/tools/esptool_py/*/esptool; do
    if [ -e "${bin}" ]; then
      printf '#!/bin/sh\nexec %s/esptool-venv/bin/python3 -m esptool "$@"\n' "${ORIV_TOOLCHAIN_ROOT}" > "${bin}"
      chmod 0755 "${bin}"
    fi
  done
  "${ORIV_TOOLCHAIN_ROOT}/esptool-venv/bin/python3" -m esptool version
fi

rm -rf "${ORIV_TOOLCHAIN_ROOT}/downloads/"* \
  "${ORIV_TOOLCHAIN_ROOT}/data/packages/builtin/tools/dfu-discovery" \
  "${ORIV_TOOLCHAIN_ROOT}/data/packages/builtin/tools/mdns-discovery" \
  "${ORIV_TOOLCHAIN_ROOT}/data/packages/builtin/tools/serial-discovery" \
  "${ORIV_TOOLCHAIN_ROOT}/data/packages/builtin/tools/serial-monitor"
