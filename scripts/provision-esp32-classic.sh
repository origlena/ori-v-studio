#!/usr/bin/env bash
# ORI V STUDIO — Targeted Classic ESP32 Provisioning Script
#
# Installs pinned `esp32:esp32@3.1.1` for classic ESP32 (ESP-WROOM-32 / Xtensa LX6) ONLY,
# enforces RAM and disk pre-flight checks to prevent RAM-backed container OOM,
# supports resumable package caching, and prunes unused S2/S3/C3/C6/H2 toolchains.

set -euo pipefail

ARDUINO_ESP32_VERSION="${ARDUINO_ESP32_VERSION:-3.1.1}"
ORIV_TOOLCHAIN_ROOT="${ORIV_TOOLCHAIN_ROOT:-/opt/oriv-toolchain}"
ARDUINO_CLI_BIN="${ARDUINO_CLI_BIN:-${ORIV_TOOLCHAIN_ROOT}/bin/arduino-cli}"
ARDUINO_DIRECTORIES_DATA="${ARDUINO_DIRECTORIES_DATA:-${ORIV_TOOLCHAIN_ROOT}/data}"
ARDUINO_DIRECTORIES_DOWNLOADS="${ARDUINO_DIRECTORIES_DOWNLOADS:-${ORIV_TOOLCHAIN_ROOT}/downloads}"
ARDUINO_DIRECTORIES_USER="${ARDUINO_DIRECTORIES_USER:-${ORIV_TOOLCHAIN_ROOT}/user}"
ESP32_INDEX_URL="https://espressif.github.io/arduino-esp32/package_esp32_index.json"
MIN_RAM_MIB="${MIN_RAM_MIB:-2048}"
MIN_DISK_MIB="${MIN_DISK_MIB:-2500}"
STAMP_FILE="${ARDUINO_DIRECTORIES_DATA}/.oriv-esp32-classic-${ARDUINO_ESP32_VERSION}.verified"

export ARDUINO_DIRECTORIES_DATA
export ARDUINO_DIRECTORIES_DOWNLOADS
export ARDUINO_DIRECTORIES_USER
export ARDUINO_METRICS_ENABLED=false
export ARDUINO_UPDATER_ENABLE_NOTIFICATION=false

echo "[oriv-esp32] Target: classic ESP32 (Xtensa LX6) — pinned esp32:esp32@${ARDUINO_ESP32_VERSION}"

if [ -f "${STAMP_FILE}" ]; then
  echo "[oriv-esp32] Verified classic ESP32@${ARDUINO_ESP32_VERSION} already cached. Skipping reinstall."
  exit 0
fi

if [ ! -x "${ARDUINO_CLI_BIN}" ]; then
  echo "[oriv-esp32] ERROR: arduino-cli binary not found at ${ARDUINO_CLI_BIN}" >&2
  exit 1
fi

# 1. Pre-flight RAM & RAM-backed tmpfs safety check (prevents dev container OOM)
if [ "${ORIV_SKIP_TMPFS_CHECK:-0}" != "1" ] && [ -r /proc/mounts ]; then
  if awk '$2 == "/" && ($1 == "none" || $3 == "tmpfs" || $3 == "ramfs") { found=1 } END { exit !found }' /proc/mounts; then
    TOTAL_RAM_MIB="$(awk '/MemTotal:/ { printf "%d", $2/1024 }' /proc/meminfo 2>/dev/null || echo 0)"
    if [ "${TOTAL_RAM_MIB}" -le 6144 ]; then
      echo "[oriv-esp32] BLOCKED: Root filesystem is RAM-backed (${TOTAL_RAM_MIB} MiB total RAM, no swap)." >&2
      echo "[oriv-esp32] Refusing to unpack ESP32 core in constrained dev container. Run inside Docker/CI worker." >&2
      exit 2
    fi
  fi
fi

AVAIL_RAM_MIB="$(awk '/MemAvailable:/ { printf "%d", $2/1024 }' /proc/meminfo 2>/dev/null || echo 0)"
if [ "${AVAIL_RAM_MIB}" -lt "${MIN_RAM_MIB}" ]; then
  echo "[oriv-esp32] BLOCKED: Available RAM (${AVAIL_RAM_MIB} MiB) < required ${MIN_RAM_MIB} MiB." >&2
  exit 2
fi

mkdir -p "${ARDUINO_DIRECTORIES_DATA}" "${ARDUINO_DIRECTORIES_DOWNLOADS}" "${ARDUINO_DIRECTORIES_USER}"
AVAIL_DISK_MIB="$(df -Pm "${ARDUINO_DIRECTORIES_DATA}" | awk 'NR==2 { print $4 }')"
if [ "${AVAIL_DISK_MIB}" -lt "${MIN_DISK_MIB}" ]; then
  echo "[oriv-esp32] BLOCKED: Available disk (${AVAIL_DISK_MIB} MiB) < required ${MIN_DISK_MIB} MiB." >&2
  exit 2
fi

echo "[oriv-esp32] Pre-flight passed (RAM: ${AVAIL_RAM_MIB} MiB, Disk: ${AVAIL_DISK_MIB} MiB)."

# 2. Update ESP32 index and install pinned core (resumable via ARDUINO_DIRECTORIES_DOWNLOADS cache)
"${ARDUINO_CLI_BIN}" core update-index --additional-urls "${ESP32_INDEX_URL}"
"${ARDUINO_CLI_BIN}" core install "esp32:esp32@${ARDUINO_ESP32_VERSION}" \
  --additional-urls "${ESP32_INDEX_URL}" \
  --skip-post-install

# 3. Prune non-classic ESP32 architectures (S2, S3, C2, C3, C6, H2, P4) to keep classic ESP32 only
ESP_TOOLS_DIR="${ARDUINO_DIRECTORIES_DATA}/packages/esp32/tools"
if [ -d "${ESP_TOOLS_DIR}" ]; then
  for dir in \
    "${ESP_TOOLS_DIR}"/riscv32-esp-elf* \
    "${ESP_TOOLS_DIR}"/esp32s2-elf* \
    "${ESP_TOOLS_DIR}"/esp32s3-elf* \
    "${ESP_TOOLS_DIR}"/esp32c3-elf* \
    "${ESP_TOOLS_DIR}"/esp32c6-elf* \
    "${ESP_TOOLS_DIR}"/esp32h2-elf* \
    "${ESP_TOOLS_DIR}"/openocd-esp32*; do
    if [ -e "${dir}" ]; then
      echo "[oriv-esp32] Pruning non-classic package: $(basename "${dir}")"
      rm -rf "${dir}"
    fi
  done
fi

# 4. Verify classic Xtensa LX6 compiler binary exists and is executable
XTENSA_BIN="$(find "${ESP_TOOLS_DIR}" -maxdepth 4 -type f -name 'xtensa-esp32-elf-gcc' 2>/dev/null | head -n 1 || true)"
if [ -z "${XTENSA_BIN}" ] || [ ! -x "${XTENSA_BIN}" ]; then
  echo "[oriv-esp32] ERROR: xtensa-esp32-elf-gcc not found after provisioning." >&2
  exit 1
fi

echo "[oriv-esp32] Verified compiler: $("${XTENSA_BIN}" --version | head -n 1)"
date -u +"%Y-%m-%dT%H:%M:%SZ" > "${STAMP_FILE}"
echo "[oriv-esp32] Classic ESP32@${ARDUINO_ESP32_VERSION} provisioning complete."
