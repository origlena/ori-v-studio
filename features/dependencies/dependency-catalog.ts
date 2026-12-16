import { TargetBoard } from '@/types';
import type {
  LocalRuntimeConnectionState,
  LocalToolchainDetectionResult,
} from '@/features/local-runtime/types';

export type DependencyStatus =
  | 'Not Installed'
  | 'Download Available'
  | 'Installation Required'
  | 'Detecting'
  | 'Installed'
  | 'Version Mismatch'
  | 'Update Available'
  | 'Unsupported'
  | 'Connection Required';

export type SupportedHostOS = 'windows' | 'macos' | 'linux';

export interface DependencyBoardProfile {
  board: TargetBoard;
  name: string;
  mcu: string;
  fqbn: string;
  platformId: string;
  corePackageId: string;
  supportsAvrSimulation: boolean;
  simulationLabel: string;
}

export interface DependencyPackageSpec {
  id: string;
  name: string;
  category: 'Runtime' | 'CLI' | 'Board Core' | 'Libraries';
  platformId: string;
  recommendedVersion: string;
  minVersion?: string;
  diskFootprintLabel: string;
  supportedOS: SupportedHostOS[];
  supportedBoards: TargetBoard[];
  officialWebsiteUrl: string;
  officialInstallDocsUrl: string;
  installSteps: string[];
  cliCommand?: string;
  verifyCommand: string;
  description: string;
}

export const DEPENDENCY_BOARD_PROFILES: readonly DependencyBoardProfile[] = [
  {
    board: TargetBoard.ARDUINO_UNO,
    name: 'Arduino Uno R3',
    mcu: 'ATmega328P @ 16 MHz',
    fqbn: 'arduino:avr:uno',
    platformId: 'arduino:avr',
    corePackageId: 'core-arduino-avr',
    supportsAvrSimulation: true,
    simulationLabel: 'Real AVR Instruction Simulation (avr8js)',
  },
  {
    board: TargetBoard.ARDUINO_MEGA,
    name: 'Arduino Mega 2560',
    mcu: 'ATmega2560 @ 16 MHz',
    fqbn: 'arduino:avr:mega',
    platformId: 'arduino:avr',
    corePackageId: 'core-arduino-avr',
    supportsAvrSimulation: true,
    simulationLabel: 'Real AVR Instruction Simulation (avr8js)',
  },
  {
    board: TargetBoard.ARDUINO_NANO,
    name: 'Arduino Nano V3 (New / Old Bootloader)',
    mcu: 'ATmega328P @ 16 MHz',
    fqbn: 'arduino:avr:nano:cpu=atmega328',
    platformId: 'arduino:avr',
    corePackageId: 'core-arduino-avr',
    supportsAvrSimulation: true,
    simulationLabel: 'Real AVR Instruction Simulation (avr8js)',
  },
  {
    board: TargetBoard.ESP32_DEVKIT,
    name: 'ESP32 DevKit V1 / Dev Module',
    mcu: 'ESP-WROOM-32 (Xtensa LX6 @ 240 MHz)',
    fqbn: 'esp32:esp32:esp32doit-devkit-v1',
    platformId: 'esp32:esp32',
    corePackageId: 'core-esp32',
    supportsAvrSimulation: false,
    simulationLabel: 'Pinout, DRC & Compile (CPU Emulation Unsupported)',
  },
  {
    board: TargetBoard.ESP8266_NODEMCU,
    name: 'ESP8266 NodeMCU / Wemos D1',
    mcu: 'ESP-12E (Tensilica L106 @ 80/160 MHz)',
    fqbn: 'esp8266:esp8266:nodemcuv2',
    platformId: 'esp8266:esp8266',
    corePackageId: 'core-esp8266',
    supportsAvrSimulation: false,
    simulationLabel: 'Pinout, DRC & Compile (CPU Emulation Unsupported)',
  },
  {
    board: TargetBoard.RASPBERRY_PI_PICO,
    name: 'Raspberry Pi Pico (RP2040)',
    mcu: 'Dual ARM Cortex-M0+ @ 133 MHz',
    fqbn: 'rp2040:rp2040:rpipico',
    platformId: 'rp2040:rp2040',
    corePackageId: 'core-rp2040',
    supportsAvrSimulation: false,
    simulationLabel: 'Pinout, DRC & Compile (CPU Emulation Unsupported)',
  },
];

export const VERIFIED_OFFICIAL_VENDOR_ORIGINS = new Set<string>([
  'https://www.arduino.cc',
  'https://arduino.github.io',
  'https://docs.espressif.com',
  'https://arduino-esp8266.readthedocs.io',
  'https://arduino-pico.readthedocs.io',
  'https://www.raspberrypi.com',
  'https://nodejs.org',
]);

export const DEPENDENCY_PACKAGES: readonly DependencyPackageSpec[] = [
  {
    id: 'ori-v-local-runtime',
    name: 'ORI V Local Runtime Companion',
    category: 'Runtime',
    platformId: 'ori-v:runtime',
    recommendedVersion: '1.0.0',
    minVersion: '1.0.0',
    diskFootprintLabel: '~2 MB (Node.js >= 20)',
    supportedOS: ['windows', 'macos', 'linux'],
    supportedBoards: [
      TargetBoard.ARDUINO_UNO,
      TargetBoard.ARDUINO_MEGA,
      TargetBoard.ARDUINO_NANO,
      TargetBoard.ESP32_DEVKIT,
      TargetBoard.ESP8266_NODEMCU,
      TargetBoard.RASPBERRY_PI_PICO,
    ],
    officialWebsiteUrl: 'https://nodejs.org/en/download',
    officialInstallDocsUrl: 'https://nodejs.org/en/download',
    installSteps: [
      'Ensure Node.js 20 LTS or newer is installed on your workstation.',
      'Open a terminal in your ORI V repository under runtime/ori-v-local-runtime.',
      'Run `node server.mjs` — it binds strictly to 127.0.0.1:41720 and prints a 6-digit pairing code.',
      'Enter the 6-digit pairing code in ORI V STUDIO to authorize local compilation.',
    ],
    cliCommand: 'node runtime/ori-v-local-runtime/server.mjs',
    verifyCommand: 'curl http://127.0.0.1:41720/v1/health',
    description:
      'Lightweight loopback bridge connecting your browser workspace directly to your workstation-installed compilers with origin checks and short-lived session pairing.',
  },
  {
    id: 'arduino-cli',
    name: 'Arduino CLI',
    category: 'CLI',
    platformId: 'arduino:cli',
    recommendedVersion: '1.1.1',
    minVersion: '1.0.0',
    diskFootprintLabel: '~45 MB',
    supportedOS: ['windows', 'macos', 'linux'],
    supportedBoards: [
      TargetBoard.ARDUINO_UNO,
      TargetBoard.ARDUINO_MEGA,
      TargetBoard.ARDUINO_NANO,
      TargetBoard.ESP32_DEVKIT,
      TargetBoard.ESP8266_NODEMCU,
      TargetBoard.RASPBERRY_PI_PICO,
    ],
    officialWebsiteUrl: 'https://www.arduino.cc/en/software',
    officialInstallDocsUrl: 'https://arduino.github.io/arduino-cli/latest/installation/',
    installSteps: [
      'Download or install Arduino CLI from the official Arduino documentation for Windows, macOS, or Linux.',
      'Ensure `arduino-cli` is available on your system PATH.',
      'Initialize configuration with `arduino-cli config init` and `arduino-cli core update-index`.',
    ],
    cliCommand: 'arduino-cli config init && arduino-cli core update-index',
    verifyCommand: 'arduino-cli version',
    description:
      'Official command-line compiler orchestrator managing board cores, library indexes, and deterministic firmware builds.',
  },
  {
    id: 'core-arduino-avr',
    name: 'Arduino AVR Boards Core (AVR-GCC)',
    category: 'Board Core',
    platformId: 'arduino:avr',
    recommendedVersion: '1.8.8',
    minVersion: '1.8.6',
    diskFootprintLabel: '~165 MB',
    supportedOS: ['windows', 'macos', 'linux'],
    supportedBoards: [
      TargetBoard.ARDUINO_UNO,
      TargetBoard.ARDUINO_MEGA,
      TargetBoard.ARDUINO_NANO,
    ],
    officialWebsiteUrl: 'https://www.arduino.cc/en/software',
    officialInstallDocsUrl: 'https://arduino.github.io/arduino-cli/latest/getting-started/',
    installSteps: [
      'Install Arduino CLI first.',
      'Run `arduino-cli core install arduino:avr` in your workstation terminal.',
      'Click "Re-detect Local Tools" in ORI V STUDIO to verify ATmega328P / ATmega2560 compilation.',
    ],
    cliCommand: 'arduino-cli core install arduino:avr',
    verifyCommand: 'arduino-cli core list',
    description:
      'Includes avr-gcc, avr-libc, and Arduino AVR core sources producing .hex binaries directly runnable in the ORI V AVR Simulator.',
  },
  {
    id: 'core-esp32',
    name: 'Espressif ESP32 Core (esp32:esp32)',
    category: 'Board Core',
    platformId: 'esp32:esp32',
    recommendedVersion: '3.1.1',
    minVersion: '3.0.0',
    diskFootprintLabel: '~1.6 GB',
    supportedOS: ['windows', 'macos', 'linux'],
    supportedBoards: [TargetBoard.ESP32_DEVKIT],
    officialWebsiteUrl: 'https://docs.espressif.com/projects/arduino-esp32/en/latest/installing.html',
    officialInstallDocsUrl: 'https://docs.espressif.com/projects/arduino-esp32/en/latest/installing.html',
    installSteps: [
      'Add Espressif board manager URL using Arduino CLI additional URLs.',
      'Run `arduino-cli core update-index` followed by `arduino-cli core install esp32:esp32`.',
      'Re-detect local tools inside ORI V STUDIO.',
    ],
    cliCommand:
      'arduino-cli core install esp32:esp32 --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json',
    verifyCommand: 'arduino-cli core list',
    description:
      'Official Espressif Xtensa/RISC-V ESP32 SDK & compiler suite supporting ESP32 Dev Module and DOIT DevKit V1.',
  },
  {
    id: 'core-esp8266',
    name: 'ESP8266 Community Core (esp8266:esp8266)',
    category: 'Board Core',
    platformId: 'esp8266:esp8266',
    recommendedVersion: '3.1.2',
    minVersion: '3.1.0',
    diskFootprintLabel: '~480 MB',
    supportedOS: ['windows', 'macos', 'linux'],
    supportedBoards: [TargetBoard.ESP8266_NODEMCU],
    officialWebsiteUrl: 'https://arduino-esp8266.readthedocs.io/en/latest/installing.html',
    officialInstallDocsUrl: 'https://arduino-esp8266.readthedocs.io/en/latest/installing.html',
    installSteps: [
      'Configure the official ESP8266 Arduino boards index URL.',
      'Run `arduino-cli core install esp8266:esp8266`.',
      'Verify NodeMCU v1.0 builds cleanly in ORI V STUDIO.',
    ],
    cliCommand:
      'arduino-cli core install esp8266:esp8266 --additional-urls https://arduino.esp8266.com/stable/package_esp8266com_index.json',
    verifyCommand: 'arduino-cli core list',
    description:
      'Community ESP8266 Arduino core + xtensa-lx106-elf compiler for NodeMCU v1.0 and Wemos D1 boards.',
  },
  {
    id: 'core-rp2040',
    name: 'Raspberry Pi Pico / RP2040 Core (rp2040:rp2040)',
    category: 'Board Core',
    platformId: 'rp2040:rp2040',
    recommendedVersion: '4.4.1',
    minVersion: '3.6.0',
    diskFootprintLabel: '~720 MB',
    supportedOS: ['windows', 'macos', 'linux'],
    supportedBoards: [TargetBoard.RASPBERRY_PI_PICO],
    officialWebsiteUrl: 'https://www.raspberrypi.com/documentation/microcontrollers/c_sdk.html',
    officialInstallDocsUrl: 'https://arduino-pico.readthedocs.io/en/latest/installing.html',
    installSteps: [
      'Refer to official Raspberry Pi RP2040 documentation and the Arduino-Pico installation guide.',
      'Run `arduino-cli core install rp2040:rp2040` with the official package index URL.',
    ],
    cliCommand:
      'arduino-cli core install rp2040:rp2040 --additional-urls https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json',
    verifyCommand: 'arduino-cli core list',
    description:
      'ARM Cortex-M0+ arm-none-eabi-gcc toolchain and Pico SDK board support for Raspberry Pi Pico.',
  },
  {
    id: 'user-libraries',
    name: 'Curated Arduino User Libraries',
    category: 'Libraries',
    platformId: 'arduino:libs',
    recommendedVersion: 'Curated Index',
    diskFootprintLabel: '~15 MB',
    supportedOS: ['windows', 'macos', 'linux'],
    supportedBoards: [
      TargetBoard.ARDUINO_UNO,
      TargetBoard.ARDUINO_MEGA,
      TargetBoard.ARDUINO_NANO,
      TargetBoard.ESP32_DEVKIT,
      TargetBoard.ESP8266_NODEMCU,
      TargetBoard.RASPBERRY_PI_PICO,
    ],
    officialWebsiteUrl: 'https://www.arduino.cc/reference/en/libraries/',
    officialInstallDocsUrl: 'https://arduino.github.io/arduino-cli/latest/commands/arduino-cli_lib_install/',
    installSteps: [
      'Install any curated project libraries locally using `arduino-cli lib install "<Library Name>"`.',
      'Core libraries (Wire, SPI, EEPROM) are bundled inside each board core.',
    ],
    cliCommand: 'arduino-cli lib install "Servo" "ArduinoJson" "Adafruit SSD1306"',
    verifyCommand: 'arduino-cli lib list',
    description:
      'Optional third-party libraries including Servo, ArduinoJson, PubSubClient, Adafruit BME280, and Adafruit SSD1306.',
  },
];

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isVerifiedOfficialUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && VERIFIED_OFFICIAL_VENDOR_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

export function resolveDependencyStatus(
  pkg: DependencyPackageSpec,
  connectionState: LocalRuntimeConnectionState,
  detection: LocalToolchainDetectionResult | null,
  currentHostOS?: SupportedHostOS
): { status: DependencyStatus; detectedVersion: string | null; detail: string } {
  if (connectionState === 'mobile-unsupported') {
    return {
      status: 'Unsupported',
      detectedVersion: null,
      detail: 'Desktop workstation required to run ORI V Local Runtime and native toolchains.',
    };
  }

  if (pkg.id === 'ori-v-local-runtime') {
    if (connectionState === 'detecting' || connectionState === 'pairing') {
      return {
        status: 'Detecting',
        detectedVersion: null,
        detail: 'Communicating with 127.0.0.1 loopback companion...',
      };
    }
    if (connectionState === 'connected') {
      return {
        status: 'Installed',
        detectedVersion: '1.0.0',
        detail: 'ORI V Local Runtime companion paired and active on 127.0.0.1.',
      };
    }
    return {
      status: 'Connection Required',
      detectedVersion: null,
      detail: 'Start `node server.mjs` in runtime/ori-v-local-runtime and pair your browser.',
    };
  }

  if (currentHostOS && !pkg.supportedOS.includes(currentHostOS)) {
    return {
      status: 'Unsupported',
      detectedVersion: null,
      detail: `Package is unavailable on ${currentHostOS}.`,
    };
  }

  if (connectionState === 'detecting') {
    return {
      status: 'Detecting',
      detectedVersion: null,
      detail: 'Probing local toolchain installation...',
    };
  }

  if (connectionState !== 'connected' || !detection) {
    return {
      status: 'Connection Required',
      detectedVersion: null,
      detail: 'Pair ORI V Local Runtime first so ORI V STUDIO can inspect locally installed tools.',
    };
  }

  if (pkg.id === 'arduino-cli') {
    if (!detection.arduinoCli.installed || !detection.arduinoCli.version) {
      return {
        status: 'Installation Required',
        detectedVersion: null,
        detail: 'Arduino CLI was not found on your system PATH. Install from official docs.',
      };
    }
    if (pkg.minVersion && compareSemver(detection.arduinoCli.version, pkg.minVersion) < 0) {
      return {
        status: 'Version Mismatch',
        detectedVersion: detection.arduinoCli.version,
        detail: `Detected v${detection.arduinoCli.version}, minimum recommended is v${pkg.minVersion}.`,
      };
    }
    if (compareSemver(detection.arduinoCli.version, pkg.recommendedVersion) < 0) {
      return {
        status: 'Update Available',
        detectedVersion: detection.arduinoCli.version,
        detail: `Installed v${detection.arduinoCli.version}; v${pkg.recommendedVersion} available.`,
      };
    }
    return {
      status: 'Installed',
      detectedVersion: detection.arduinoCli.version,
      detail: `Verified Arduino CLI v${detection.arduinoCli.version}.`,
    };
  }

  if (pkg.category === 'Libraries') {
    const count = detection.libraries.length;
    if (!detection.arduinoCli.installed) {
      return {
        status: 'Download Available',
        detectedVersion: null,
        detail: 'Requires Arduino CLI to query installed libraries.',
      };
    }
    if (count === 0) {
      return {
        status: 'Not Installed',
        detectedVersion: null,
        detail: 'No external user libraries detected yet (Wire/SPI/EEPROM remain built-in).',
      };
    }
    return {
      status: 'Installed',
      detectedVersion: `${count} installed`,
      detail: `${count} external Arduino library package(s) detected locally.`,
    };
  }

  // Board Cores
  const core = detection.cores.find((c) => c.id === pkg.platformId);
  if (!core) {
    return {
      status: detection.arduinoCli.installed ? 'Not Installed' : 'Download Available',
      detectedVersion: null,
      detail: `Core ${pkg.platformId} not detected locally. Follow official install guide.`,
    };
  }
  if (pkg.minVersion && compareSemver(core.installedVersion, pkg.minVersion) < 0) {
    return {
      status: 'Version Mismatch',
      detectedVersion: core.installedVersion,
      detail: `Installed v${core.installedVersion}; minimum required is v${pkg.minVersion}.`,
    };
  }
  if (compareSemver(core.installedVersion, pkg.recommendedVersion) < 0) {
    return {
      status: 'Update Available',
      detectedVersion: core.installedVersion,
      detail: `Installed v${core.installedVersion}; v${pkg.recommendedVersion} available.`,
    };
  }
  return {
    status: 'Installed',
    detectedVersion: core.installedVersion,
    detail: `Core ${pkg.platformId} v${core.installedVersion} ready for local compilation.`,
  };
}
