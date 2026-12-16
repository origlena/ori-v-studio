# ORI V STUDIO — Hardened Isolated Firmware Compile Worker Image
#
# Security & Resource Controls:
# - Pinned Arduino CLI (1.6.0), pinned arduino:avr@1.8.8, optional targeted classic esp32:esp32@3.1.1
# - Targeted classic ESP32 provisioning prunes unused S2/S3/C3/C6/H2 toolchains to minimize image size
# - Runs strictly as unprivileged `orivbuilder` user (zero application secrets in image)
# - Designed for container execution with: --network=none --read-only --cap-drop=ALL --pids-limit=64
#
# Build AVR-only worker (fast):
#   docker build -f workers/compile-worker/Dockerfile --build-arg INSTALL_ESP32_CLASSIC=false -t oriv-compile-worker:avr .
#
# Build AVR + Targeted Classic ESP32 worker (CI / dedicated build host >= 4 GiB RAM):
#   docker build -f workers/compile-worker/Dockerfile --build-arg INSTALL_ESP32_CLASSIC=true -t oriv-compile-worker:latest .

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

LABEL org.opencontainers.image.title="oriv-compile-worker" \
      org.opencontainers.image.description="ORI V STUDIO isolated firmware compiler worker (AVR + Classic ESP32)" \
      org.opencontainers.image.vendor="ORI V STUDIO"

ARG ARDUINO_CLI_VERSION=1.6.0
ARG ARDUINO_AVR_VERSION=1.8.8
ARG ARDUINO_ESP32_VERSION=3.1.1
ARG INSTALL_ESP32_CLASSIC=false

ENV ORIV_TOOLCHAIN_ROOT=/opt/oriv-toolchain
ENV ARDUINO_CLI_BIN=/opt/oriv-toolchain/bin/arduino-cli
ENV ARDUINO_DIRECTORIES_DATA=/opt/oriv-toolchain/data
ENV ARDUINO_DIRECTORIES_DOWNLOADS=/opt/oriv-toolchain/downloads
ENV ARDUINO_DIRECTORIES_USER=/opt/oriv-toolchain/user
ENV ARDUINO_METRICS_ENABLED=false
ENV ARDUINO_UPDATER_ENABLE_NOTIFICATION=false
ENV NODE_OPTIONS=--max-old-space-size=256

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      python3 \
      python3-venv \
      tar \
      xz-utils \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/oriv-toolchain/bin /opt/oriv-toolchain/data /opt/oriv-toolchain/downloads /opt/oriv-toolchain/user /work-out

# Install pinned Arduino CLI release
RUN curl -fsSL "https://downloads.arduino.cc/arduino-cli/arduino-cli_${ARDUINO_CLI_VERSION}_Linux_64bit.tar.gz" \
    | tar -xz -C /opt/oriv-toolchain/bin arduino-cli \
    && chmod +x /opt/oriv-toolchain/bin/arduino-cli

# Install pinned Arduino AVR core (Uno R3, Classic Nano New/Old, Mega 2560)
RUN /opt/oriv-toolchain/bin/arduino-cli core update-index \
    && /opt/oriv-toolchain/bin/arduino-cli core install "arduino:avr@${ARDUINO_AVR_VERSION}"

# Install pinned curated libraries (zero runtime network access needed)
RUN /opt/oriv-toolchain/bin/arduino-cli lib install \
      "Servo@1.3.0" \
      "ArduinoJson@7.4.3" \
      "PubSubClient@2.8.0" \
      "Adafruit BME280 Library@2.3.0" \
      "Adafruit Unified Sensor@1.2.0" \
      "Adafruit BusIO@1.17.4"

# Generate immutable trusted library manifest inside the compiler image
RUN node -e ' \
  const fs = require("fs"); \
  const { execFileSync } = require("child_process"); \
  const raw = execFileSync("/opt/oriv-toolchain/bin/arduino-cli", ["lib", "list", "--format", "json"], { encoding: "utf8" }); \
  const parsed = JSON.parse(raw); \
  const libs = (parsed.installed_libraries || []) \
    .map(i => i.library) \
    .filter(l => l && l.name && l.version) \
    .map(l => ({ name: l.name, version: l.version })) \
    .sort((a, b) => a.name.localeCompare(b.name)); \
  fs.writeFileSync("/opt/oriv-toolchain/manifest.json", JSON.stringify({ schemaVersion: 1, libraries: libs }, null, 2)); \
'

# Copy selective classic ESP32 provisioning script (checks RAM/disk & prunes non-classic targets)
COPY scripts/provision-esp32-classic.sh /opt/oriv-toolchain/provision-esp32-classic.sh
RUN chmod +x /opt/oriv-toolchain/provision-esp32-classic.sh

RUN if [ "$INSTALL_ESP32_CLASSIC" = "true" ]; then \
      ARDUINO_ESP32_VERSION="${ARDUINO_ESP32_VERSION}" \
      ORIV_SKIP_TMPFS_CHECK=1 \
      /opt/oriv-toolchain/provision-esp32-classic.sh && \
      python3 -m venv /opt/oriv-toolchain/esptool-venv && \
      /opt/oriv-toolchain/esptool-venv/bin/pip install --no-cache-dir esptool==4.8.1 && \
      for bin in /opt/oriv-toolchain/data/packages/esp32/tools/esptool_py/*/esptool; do \
        if [ -e "$bin" ]; then \
          printf '#!/bin/sh\nexec /opt/oriv-toolchain/esptool-venv/bin/python3 -m esptool "$@"\n' > "$bin" && \
          chmod 0755 "$bin"; \
        fi; \
      done && \
      /opt/oriv-toolchain/esptool-venv/bin/python3 -m esptool version; \
    fi

# Remove temporary download archives and unused USB/mDNS/serial discovery binaries (not used by offline compile)
RUN rm -rf /opt/oriv-toolchain/downloads/* \
    /opt/oriv-toolchain/data/packages/builtin/tools/dfu-discovery \
    /opt/oriv-toolchain/data/packages/builtin/tools/mdns-discovery \
    /opt/oriv-toolchain/data/packages/builtin/tools/serial-discovery \
    /opt/oriv-toolchain/data/packages/builtin/tools/serial-monitor \
    /usr/local/lib/node_modules/npm \
    /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm \
    /usr/local/bin/npx \
    /usr/local/bin/corepack

# Copy worker runner and create unprivileged user
WORKDIR /worker
COPY workers/compile-worker/worker.mjs /worker/worker.mjs

RUN useradd --create-home --shell /usr/sbin/nologin orivbuilder \
    && chown -R orivbuilder:orivbuilder /opt/oriv-toolchain /worker /work-out

USER orivbuilder

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "/worker/worker.mjs", "--healthcheck"]

ENTRYPOINT ["node", "/worker/worker.mjs"]
