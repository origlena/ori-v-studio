import { z } from 'zod';
import { TargetBoard } from '@/types';

/**
 * Legacy 7-state build status preserved for backward compatibility with
 * deployed Firestore security rules (`firestore.rules` -> `isValidBuild`).
 */
export type BuildJobStatus =
  | 'queued'
  | 'preparing'
  | 'compiling'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled';

/**
 * Phase 09 canonical 11-state firmware build lifecycle.
 */
export type BuildLifecycleState =
  | 'QUEUED'
  | 'PREPARING'
  | 'INSTALLING_DEPENDENCIES'
  | 'COMPILING'
  | 'LINKING'
  | 'PACKAGING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMED_OUT'
  | 'RESOURCE_LIMIT_EXCEEDED';

export const TERMINAL_LIFECYCLE_STATES = new Set<BuildLifecycleState>([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'RESOURCE_LIMIT_EXCEEDED',
]);

export const ACTIVE_LIFECYCLE_STATES = new Set<BuildLifecycleState>([
  'QUEUED',
  'PREPARING',
  'INSTALLING_DEPENDENCIES',
  'COMPILING',
  'LINKING',
  'PACKAGING',
]);

export function isTerminalLifecycleState(state: BuildLifecycleState): boolean {
  return TERMINAL_LIFECYCLE_STATES.has(state);
}

export function lifecycleStateToLegacyStatus(state: BuildLifecycleState): BuildJobStatus {
  switch (state) {
    case 'QUEUED':
      return 'queued';
    case 'PREPARING':
    case 'INSTALLING_DEPENDENCIES':
      return 'preparing';
    case 'COMPILING':
    case 'LINKING':
    case 'PACKAGING':
      return 'compiling';
    case 'COMPLETED':
      return 'succeeded';
    case 'CANCELLED':
      return 'cancelled';
    case 'TIMED_OUT':
      return 'timed_out';
    case 'FAILED':
    case 'RESOURCE_LIMIT_EXCEEDED':
      return 'failed';
  }
}

export function legacyStatusToLifecycleState(
  status: BuildJobStatus,
  failureCode?: string
): BuildLifecycleState {
  switch (status) {
    case 'queued':
      return 'QUEUED';
    case 'preparing':
      return 'PREPARING';
    case 'compiling':
      return 'COMPILING';
    case 'succeeded':
      return 'COMPLETED';
    case 'cancelled':
      return 'CANCELLED';
    case 'timed_out':
      return 'TIMED_OUT';
    case 'failed':
      return failureCode === 'RESOURCE_LIMIT_EXCEEDED' ? 'RESOURCE_LIMIT_EXCEEDED' : 'FAILED';
  }
}

export function formatLifecycleStageLabel(state: BuildLifecycleState): string {
  switch (state) {
    case 'QUEUED':
      return 'Queued';
    case 'PREPARING':
      return 'Preparing';
    case 'INSTALLING_DEPENDENCIES':
      return 'Verifying Libraries';
    case 'COMPILING':
      return 'Compiling';
    case 'LINKING':
      return 'Linking';
    case 'PACKAGING':
      return 'Packaging';
    case 'COMPLETED':
      return 'Completed';
    case 'FAILED':
      return 'Failed';
    case 'CANCELLED':
      return 'Cancelled';
    case 'TIMED_OUT':
      return 'Timed Out';
    case 'RESOURCE_LIMIT_EXCEEDED':
      return 'Resource Limit Exceeded';
  }
}

export type CompilerArchitecture = 'avr' | 'esp32' | 'unsupported';

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export type OptimizationLevel = 'Os' | 'O2' | 'Og';

export type AllowedBuildFlag = '-Wall' | '-Wextra' | '-fno-exceptions';

export const ALLOWED_BUILD_FLAGS: readonly AllowedBuildFlag[] = [
  '-Wall',
  '-Wextra',
  '-fno-exceptions',
] as const;

export type FirmwareArtifactExtension = '.hex' | '.elf' | '.bin' | '.map' | '.json';

export interface BoardProcessorOption {
  id: string;
  label: string;
  fqbn: string;
  mcu: string;
  clockMHz: number;
  description: string;
}

export interface BoardConfigOption {
  id: string;
  label: string;
  fqbnMenuKey?: string;
  fqbnMenuValue?: string;
}

export interface SupportedBoardToolchain {
  board: TargetBoard;
  displayName: string;
  architecture: CompilerArchitecture;
  platformId: string;
  pinnedCoreVersion: string;
  defaultFqbn: string;
  defaultProcessorId: string;
  mcu: string;
  defaultClockFrequency: string;
  clockOptions: readonly BoardConfigOption[];
  defaultFlashSize: string;
  flashSizeOptions: readonly BoardConfigOption[];
  defaultFlashMode?: string;
  flashModeOptions?: readonly BoardConfigOption[];
  processors: BoardProcessorOption[];
  expectedPrimaryExtension: '.hex' | '.bin';
  expectedArtifactExtensions: readonly FirmwareArtifactExtension[];
  flashMaxBytes: number;
  ramMaxBytes: number;
  notes: string;
}

export type SupportedCompilerBoard =
  | TargetBoard.ARDUINO_UNO
  | TargetBoard.ARDUINO_NANO
  | TargetBoard.ARDUINO_MEGA
  | TargetBoard.ESP32_DEVKIT;

export const SUPPORTED_BOARD_TOOLCHAINS: Record<SupportedCompilerBoard, SupportedBoardToolchain> = {
  [TargetBoard.ARDUINO_UNO]: {
    board: TargetBoard.ARDUINO_UNO,
    displayName: 'Arduino Uno R3 (ATmega328P)',
    architecture: 'avr',
    platformId: 'arduino:avr',
    pinnedCoreVersion: '1.8.8',
    defaultFqbn: 'arduino:avr:uno',
    defaultProcessorId: 'atmega328p',
    mcu: 'ATmega328P',
    defaultClockFrequency: '16MHz',
    clockOptions: [{ id: '16MHz', label: '16 MHz (External Crystal)' }],
    defaultFlashSize: '32KB',
    flashSizeOptions: [{ id: '32KB', label: '32 KB Flash (0.5 KB Bootloader)' }],
    processors: [
      {
        id: 'atmega328p',
        label: 'ATmega328P (16 MHz)',
        fqbn: 'arduino:avr:uno',
        mcu: 'ATmega328P',
        clockMHz: 16,
        description: 'Standard Arduino Uno R3 AVR microcontroller (32 KB Flash, 2 KB SRAM)',
      },
    ],
    expectedPrimaryExtension: '.hex',
    expectedArtifactExtensions: ['.hex', '.elf', '.map', '.json'],
    flashMaxBytes: 32256,
    ramMaxBytes: 2048,
    notes: 'Compiled via Arduino CLI + avr-gcc (arduino:avr@1.8.8). Produces Intel HEX, ELF, MAP, and build report.',
  },
  [TargetBoard.ARDUINO_NANO]: {
    board: TargetBoard.ARDUINO_NANO,
    displayName: 'Arduino Nano Classic (ATmega328P)',
    architecture: 'avr',
    platformId: 'arduino:avr',
    pinnedCoreVersion: '1.8.8',
    defaultFqbn: 'arduino:avr:nano:cpu=atmega328',
    defaultProcessorId: 'atmega328',
    mcu: 'ATmega328P',
    defaultClockFrequency: '16MHz',
    clockOptions: [{ id: '16MHz', label: '16 MHz (External Resonator)' }],
    defaultFlashSize: '32KB',
    flashSizeOptions: [{ id: '32KB', label: '32 KB Flash (2 KB Bootloader)' }],
    processors: [
      {
        id: 'atmega328',
        label: 'ATmega328P (New Bootloader)',
        fqbn: 'arduino:avr:nano:cpu=atmega328',
        mcu: 'ATmega328P',
        clockMHz: 16,
        description: 'Classic Arduino Nano V3 with Optiboot 115200 baud bootloader',
      },
      {
        id: 'atmega328old',
        label: 'ATmega328P (Old Bootloader)',
        fqbn: 'arduino:avr:nano:cpu=atmega328old',
        mcu: 'ATmega328P',
        clockMHz: 16,
        description: 'Classic Arduino Nano V3 clones & pre-2018 units with 57600 baud bootloader',
      },
    ],
    expectedPrimaryExtension: '.hex',
    expectedArtifactExtensions: ['.hex', '.elf', '.map', '.json'],
    flashMaxBytes: 30720,
    ramMaxBytes: 2048,
    notes: 'Classic AVR ATmega328P Nano (distinct from Nano Every / Nano 33 IoT / ESP32).',
  },
  [TargetBoard.ARDUINO_MEGA]: {
    board: TargetBoard.ARDUINO_MEGA,
    displayName: 'Arduino Mega 2560 (ATmega2560)',
    architecture: 'avr',
    platformId: 'arduino:avr',
    pinnedCoreVersion: '1.8.8',
    defaultFqbn: 'arduino:avr:mega',
    defaultProcessorId: 'atmega2560',
    mcu: 'ATmega2560',
    defaultClockFrequency: '16MHz',
    clockOptions: [{ id: '16MHz', label: '16 MHz (External Crystal)' }],
    defaultFlashSize: '256KB',
    flashSizeOptions: [{ id: '256KB', label: '256 KB Flash (8 KB Bootloader)' }],
    processors: [
      {
        id: 'atmega2560',
        label: 'ATmega2560 (16 MHz)',
        fqbn: 'arduino:avr:mega',
        mcu: 'ATmega2560',
        clockMHz: 16,
        description: 'Arduino Mega 2560 AVR microcontroller (256 KB Flash, 8 KB SRAM, 54 digital I/O)',
      },
    ],
    expectedPrimaryExtension: '.hex',
    expectedArtifactExtensions: ['.hex', '.elf', '.map', '.json'],
    flashMaxBytes: 253952,
    ramMaxBytes: 8192,
    notes: 'Compiled via Arduino CLI + avr-gcc (arduino:avr@1.8.8). Produces Intel HEX, ELF, MAP, and build report.',
  },
  [TargetBoard.ESP32_DEVKIT]: {
    board: TargetBoard.ESP32_DEVKIT,
    displayName: 'ESP32 DevKit V1 (ESP-WROOM-32)',
    architecture: 'esp32',
    platformId: 'esp32:esp32',
    pinnedCoreVersion: '3.1.1',
    defaultFqbn: 'esp32:esp32:esp32doit-devkit-v1',
    defaultProcessorId: 'esp32doit-devkit-v1',
    mcu: 'ESP32-D0WDQ6 (Xtensa LX6)',
    defaultClockFrequency: '240MHz',
    clockOptions: [
      { id: '240MHz', label: '240 MHz (WiFi/BT)', fqbnMenuKey: 'CPUFreq', fqbnMenuValue: '240' },
      { id: '160MHz', label: '160 MHz (Balanced)', fqbnMenuKey: 'CPUFreq', fqbnMenuValue: '160' },
      { id: '80MHz', label: '80 MHz (Low Power)', fqbnMenuKey: 'CPUFreq', fqbnMenuValue: '80' },
    ],
    defaultFlashSize: '4MB',
    flashSizeOptions: [
      { id: '4MB', label: '4 MB (32 Mb)', fqbnMenuKey: 'FlashSize', fqbnMenuValue: '4M' },
      { id: '8MB', label: '8 MB (64 Mb)', fqbnMenuKey: 'FlashSize', fqbnMenuValue: '8M' },
      { id: '16MB', label: '16 MB (128 Mb)', fqbnMenuKey: 'FlashSize', fqbnMenuValue: '16M' },
    ],
    defaultFlashMode: 'qio',
    flashModeOptions: [
      { id: 'qio', label: 'QIO (Quad I/O)', fqbnMenuKey: 'FlashMode', fqbnMenuValue: 'qio' },
      { id: 'dio', label: 'DIO (Dual I/O)', fqbnMenuKey: 'FlashMode', fqbnMenuValue: 'dio' },
    ],
    processors: [
      {
        id: 'esp32doit-devkit-v1',
        label: 'DOIT ESP32 DEVKIT V1 (Xtensa LX6)',
        fqbn: 'esp32:esp32:esp32doit-devkit-v1',
        mcu: 'ESP32-D0WDQ6',
        clockMHz: 240,
        description: 'Dual-core 240 MHz ESP-WROOM-32 module (4 MB Flash)',
      },
      {
        id: 'esp32',
        label: 'ESP32 Dev Module (Generic WROOM-32)',
        fqbn: 'esp32:esp32:esp32',
        mcu: 'ESP32-D0WDQ6',
        clockMHz: 240,
        description: 'Generic Espressif ESP32 Dev Module target (classic Xtensa LX6 only)',
      },
    ],
    expectedPrimaryExtension: '.bin',
    expectedArtifactExtensions: ['.bin', '.elf', '.map', '.json'],
    flashMaxBytes: 1310720,
    ramMaxBytes: 327680,
    notes: 'Requires isolated container worker provisioned with targeted classic esp32:esp32@3.1.1 (xtensa-esp32-elf-gcc).',
  },
};

export interface CuratedArduinoLibrary {
  name: string;
  version: string;
  header: string;
  category: 'Actuators' | 'Sensors' | 'Communication' | 'Data' | 'Core';
  architectures: ('avr' | 'esp32')[];
  builtIn?: boolean;
  provenance: string;
  description: string;
}

export const CURATED_ARDUINO_LIBRARIES: readonly CuratedArduinoLibrary[] = [
  {
    name: 'Wire',
    version: '1.0.0',
    header: 'Wire.h',
    category: 'Core',
    architectures: ['avr', 'esp32'],
    builtIn: true,
    provenance: 'arduino-core-builtin',
    description: 'Hardware I2C / TWI two-wire serial interface (built into core).',
  },
  {
    name: 'SPI',
    version: '1.0.0',
    header: 'SPI.h',
    category: 'Core',
    architectures: ['avr', 'esp32'],
    builtIn: true,
    provenance: 'arduino-core-builtin',
    description: 'High-speed Serial Peripheral Interface master bus (built into core).',
  },
  {
    name: 'EEPROM',
    version: '2.0.0',
    header: 'EEPROM.h',
    category: 'Core',
    architectures: ['avr', 'esp32'],
    builtIn: true,
    provenance: 'arduino-core-builtin',
    description: 'Non-volatile internal EEPROM read/write storage.',
  },
  {
    name: 'Servo',
    version: '1.3.0',
    header: 'Servo.h',
    category: 'Actuators',
    architectures: ['avr'],
    provenance: 'arduino-library-index:Servo@1.3.0',
    description: 'Hardware timer PWM driver for SG90 and standard RC servos.',
  },
  {
    name: 'ArduinoJson',
    version: '7.4.3',
    header: 'ArduinoJson.h',
    category: 'Data',
    architectures: ['avr', 'esp32'],
    provenance: 'arduino-library-index:ArduinoJson@7.4.3',
    description: 'Zero-copy JSON serialization and parsing for embedded telemetry.',
  },
  {
    name: 'PubSubClient',
    version: '2.8.0',
    header: 'PubSubClient.h',
    category: 'Communication',
    architectures: ['avr', 'esp32'],
    provenance: 'arduino-library-index:PubSubClient@2.8.0',
    description: 'Lightweight MQTT 3.1.1 publish/subscribe client.',
  },
  {
    name: 'Adafruit BME280 Library',
    version: '2.3.0',
    header: 'Adafruit_BME280.h',
    category: 'Sensors',
    architectures: ['avr', 'esp32'],
    provenance: 'arduino-library-index:Adafruit BME280 Library@2.3.0',
    description: 'Bosch BME280 temperature, humidity, and barometric pressure driver.',
  },
  {
    name: 'Adafruit Unified Sensor',
    version: '1.2.0',
    header: 'Adafruit_Sensor.h',
    category: 'Sensors',
    architectures: ['avr', 'esp32'],
    provenance: 'arduino-library-index:Adafruit Unified Sensor@1.2.0',
    description: 'Unified sensor event abstraction required by Adafruit sensor drivers.',
  },
  {
    name: 'Adafruit BusIO',
    version: '1.17.4',
    header: 'Adafruit_I2CDevice.h',
    category: 'Core',
    architectures: ['avr', 'esp32'],
    provenance: 'arduino-library-index:Adafruit BusIO@1.17.4',
    description: 'Shared I2C/SPI register abstraction layer for Adafruit peripherals.',
  },
] as const;

export const ALLOWED_LIBRARY_NAMES = new Set(CURATED_ARDUINO_LIBRARIES.map((l) => l.name));

export interface ProjectLibraryDependency {
  name: string;
  version: string;
}

export interface ResolvedLibraryRecord extends ProjectLibraryDependency {
  resolvedVersion: string;
  builtIn: boolean;
  installed: boolean;
  compatible: boolean;
  provenance: string;
  status: 'resolved' | 'missing_in_worker' | 'incompatible_architecture' | 'unlisted';
}

export interface CompilerDiagnostic {
  id: string;
  severity: DiagnosticSeverity;
  file: string;
  line: number;
  column: number;
  message: string;
  code?: string;
  rawLine?: string;
}

export interface FirmwareArtifactMetadata {
  fileName: string;
  extension: FirmwareArtifactExtension;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  isPrimary: boolean;
  validated: boolean;
  expiresAt: string;
}

export interface MemoryUsageReport {
  flashBytes: number;
  flashMaxBytes: number;
  flashPercent: number;
  ramBytes: number;
  ramMaxBytes: number;
  ramPercent: number;
}

export interface BuildConfigurationOptions {
  board: TargetBoard;
  processorId?: string;
  clockFrequency?: string;
  flashSize?: string;
  flashMode?: string;
  optimization: OptimizationLevel;
  buildFlags?: AllowedBuildFlag[];
  verbose: boolean;
}

export interface BuildJobRecord {
  buildId: string;
  projectId: string;
  userId: string;
  board: TargetBoard;
  fqbn: string;
  processorId: string;
  mcu?: string;
  clockFrequency?: string;
  flashSize?: string;
  flashMode?: string;
  architecture: CompilerArchitecture;
  toolchainVersion: string;
  status: BuildJobStatus;
  lifecycleState: BuildLifecycleState;
  durationMs: number;
  errorCount: number;
  warningCount: number;
  diagnostics: CompilerDiagnostic[];
  artifacts: FirmwareArtifactMetadata[];
  memoryUsage?: MemoryUsageReport;
  libraries: ProjectLibraryDependency[];
  resolvedLibraries?: ResolvedLibraryRecord[];
  logs: string[];
  failureReason?: string;
  failureCode?: string;
  idempotencyKey?: string;
  isolationProvider?: string;
  reportAvailable?: boolean;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface CompilerIsolationCapabilities {
  available: boolean;
  providerId: string;
  mode: 'disabled' | 'container' | 'local-isolated' | 'mock';
  runtimeBinary: string | null;
  verifiedIsolation: boolean;
  networkIsolated: boolean;
  filesystemIsolated: boolean;
  resourceLimitsEnforced: boolean;
  reason: string;
}

export interface Esp32ProvisioningPolicySummary {
  pinnedCoreVersion: string;
  targetArchitecture: 'xtensa-esp32';
  excludedArchitectures: readonly string[];
  minAvailableRamMiB: number;
  minAvailableDiskMiB: number;
  provisioningEligibleInCurrentHost: boolean;
  blockerReason: string | null;
}

export interface BoardToolchainAvailability {
  board: TargetBoard;
  displayName: string;
  architecture: CompilerArchitecture;
  platformId: string;
  pinnedCoreVersion: string;
  mcu: string;
  installed: boolean;
  installedVersion: string | null;
  compilerVersion: string | null;
  isolationReady: boolean;
  statusMessage: string;
  processors: BoardProcessorOption[];
  clockOptions: readonly BoardConfigOption[];
  flashSizeOptions: readonly BoardConfigOption[];
  flashModeOptions?: readonly BoardConfigOption[];
}

export interface CompilerEnvironmentStatus {
  arduinoCliInstalled: boolean;
  arduinoCliVersion: string | null;
  workerIsolationMode: 'disabled' | 'container-worker' | 'local-isolated-worker' | 'mock-test';
  isolation: CompilerIsolationCapabilities;
  esp32Provisioning: Esp32ProvisioningPolicySummary;
  installedLibraries: ProjectLibraryDependency[];
  boards: BoardToolchainAvailability[];
  activeJobs: number;
  queuedJobs: number;
}

export interface BuildStreamEvent {
  seq: number;
  buildId: string;
  timestamp: string;
  type: 'status' | 'log' | 'diagnostic' | 'artifact' | 'done' | 'heartbeat';
  lifecycleState?: BuildLifecycleState;
  status?: BuildJobStatus;
  line?: string;
  stream?: 'stdout' | 'stderr' | 'system';
  diagnostic?: CompilerDiagnostic;
  artifacts?: FirmwareArtifactMetadata[];
  build?: BuildJobRecord;
}

export interface ArtifactManifestResponse {
  buildId: string;
  projectId: string;
  fqbn: string;
  lifecycleState: BuildLifecycleState;
  generatedAt: string;
  artifacts: FirmwareArtifactMetadata[];
}

/**
 * Strict safe source path validation:
 * - Relative paths only (no leading /, no .., no backslashes, no null bytes)
 * - Allowed extensions for Arduino C++ multi-file projects + config files
 */
export const SAFE_SOURCE_PATH_REGEX =
  /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+){0,3}\.(?:ino|cpp|c|h|hpp|txt|json)$/;

export function isSafeSourcePath(filePath: string): boolean {
  if (!filePath || filePath.length > 96) return false;
  if (filePath.includes('..') || filePath.includes('\\') || filePath.includes('\0')) {
    return false;
  }
  return SAFE_SOURCE_PATH_REGEX.test(filePath);
}

export function getSupportedBoardToolchain(board: TargetBoard): SupportedBoardToolchain | null {
  if (
    board === TargetBoard.ARDUINO_UNO ||
    board === TargetBoard.ARDUINO_NANO ||
    board === TargetBoard.ARDUINO_MEGA ||
    board === TargetBoard.ESP32_DEVKIT
  ) {
    return SUPPORTED_BOARD_TOOLCHAINS[board];
  }
  return null;
}

export function resolveBoardFqbn(
  board: TargetBoard,
  processorId?: string,
  options?: { clockFrequency?: string; flashSize?: string; flashMode?: string }
): {
  fqbn: string;
  processorId: string;
  mcu: string;
  clockFrequency: string;
  flashSize: string;
  flashMode?: string;
  toolchain: SupportedBoardToolchain;
} | null {
  const toolchain = getSupportedBoardToolchain(board);
  if (!toolchain) return null;

  const matched = processorId
    ? toolchain.processors.find((p) => p.id === processorId)
    : toolchain.processors.find((p) => p.id === toolchain.defaultProcessorId) ?? toolchain.processors[0];

  if (!matched) return null;

  const clockOpt = options?.clockFrequency
    ? toolchain.clockOptions.find((c) => c.id === options.clockFrequency)
    : toolchain.clockOptions.find((c) => c.id === toolchain.defaultClockFrequency) ?? toolchain.clockOptions[0];
  if (options?.clockFrequency && !clockOpt) return null;

  const flashOpt = options?.flashSize
    ? toolchain.flashSizeOptions.find((f) => f.id === options.flashSize)
    : toolchain.flashSizeOptions.find((f) => f.id === toolchain.defaultFlashSize) ?? toolchain.flashSizeOptions[0];
  if (options?.flashSize && !flashOpt) return null;

  let flashModeOpt: BoardConfigOption | undefined;
  if (toolchain.flashModeOptions && toolchain.flashModeOptions.length > 0) {
    flashModeOpt = options?.flashMode
      ? toolchain.flashModeOptions.find((m) => m.id === options.flashMode)
      : toolchain.flashModeOptions.find((m) => m.id === toolchain.defaultFlashMode) ?? toolchain.flashModeOptions[0];
    if (options?.flashMode && !flashModeOpt) return null;
  } else if (options?.flashMode) {
    return null;
  }

  let fqbn = matched.fqbn;
  // Append allowlisted ESP32 menu options ONLY when targeting generic `esp32:esp32:esp32`
  if (matched.fqbn === 'esp32:esp32:esp32') {
    const menuPairs: string[] = [];
    if (clockOpt?.fqbnMenuKey && clockOpt.fqbnMenuValue) {
      menuPairs.push(`${clockOpt.fqbnMenuKey}=${clockOpt.fqbnMenuValue}`);
    }
    if (flashOpt?.fqbnMenuKey && flashOpt.fqbnMenuValue) {
      menuPairs.push(`${flashOpt.fqbnMenuKey}=${flashOpt.fqbnMenuValue}`);
    }
    if (flashModeOpt?.fqbnMenuKey && flashModeOpt.fqbnMenuValue) {
      menuPairs.push(`${flashModeOpt.fqbnMenuKey}=${flashModeOpt.fqbnMenuValue}`);
    }
    if (menuPairs.length > 0) {
      fqbn = `${matched.fqbn}:${menuPairs.join(',')}`;
    }
  }

  return {
    fqbn,
    processorId: matched.id,
    mcu: matched.mcu,
    clockFrequency: clockOpt?.id ?? toolchain.defaultClockFrequency,
    flashSize: flashOpt?.id ?? toolchain.defaultFlashSize,
    flashMode: flashModeOpt?.id,
    toolchain,
  };
}

/**
 * Scans C/C++ files for #include <Header.h> directives and flags libraries not yet added
 * to the project's dependency list.
 */
export function detectMissingLibraries(
  files: Array<{ name: string; content: string }>,
  configuredLibraries: ProjectLibraryDependency[]
): CuratedArduinoLibrary[] {
  const configuredNames = new Set(configuredLibraries.map((l) => l.name.toLowerCase()));
  const foundHeaders = new Set<string>();
  const includeRegex = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/gm;

  for (const file of files) {
    let match: RegExpExecArray | null;
    while ((match = includeRegex.exec(file.content)) !== null) {
      foundHeaders.add(match[1].trim());
    }
  }

  return CURATED_ARDUINO_LIBRARIES.filter(
    (lib) =>
      !lib.builtIn &&
      foundHeaders.has(lib.header) &&
      !configuredNames.has(lib.name.toLowerCase())
  );
}

/**
 * Maps extended Phase 09 board IDs safely into the deployed Firestore `isValidBoard`
 * allowlist (`firestore.rules` line 109) without modifying or deploying production rules.
 */
export function mapBoardForFirestorePersistence(board: TargetBoard): TargetBoard {
  if (board === TargetBoard.ARDUINO_MEGA || board === TargetBoard.ESP8266_NODEMCU) {
    return TargetBoard.CUSTOM_GENERIC;
  }
  return board;
}

/**
 * Restores the canonical TargetBoard (including ARDUINO_MEGA & ESP8266_NODEMCU) from persisted Firestore metadata.
 */
export function restoreBoardFromFirestoreRecord(
  boardId: string,
  fqbn?: string,
  processorId?: string
): TargetBoard {
  if (
    boardId === TargetBoard.ARDUINO_MEGA ||
    fqbn?.startsWith('arduino:avr:mega') ||
    processorId === 'atmega2560'
  ) {
    return TargetBoard.ARDUINO_MEGA;
  }
  if (
    boardId === TargetBoard.ESP8266_NODEMCU ||
    fqbn?.startsWith('esp8266:') ||
    processorId === 'nodemcuv2' ||
    processorId === 'esp8266'
  ) {
    return TargetBoard.ESP8266_NODEMCU;
  }
  if (Object.values(TargetBoard).includes(boardId as TargetBoard)) {
    return boardId as TargetBoard;
  }
  return TargetBoard.ARDUINO_UNO;
}

export const buildFileSchema = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .max(96)
    .refine(isSafeSourcePath, {
      message:
        'Invalid source file path. Use relative paths with .ino, .cpp, .c, .h, .hpp, .txt, or .json extensions only.',
    }),
  content: z.string().max(100_000, 'Single source file exceeds 100 KB limit.'),
});

export const buildLibrarySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((name) => ALLOWED_LIBRARY_NAMES.has(name), {
      message: 'Library is not in the verified ORI V STUDIO allowlist. Arbitrary URLs are blocked.',
    }),
  version: z
    .string()
    .trim()
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+$/, 'Library version must use exact semantic versioning (x.y.z).'),
});

export const createBuildRequestSchema = z
  .object({
    projectId: z
      .string()
      .trim()
      .min(2)
      .max(128)
      .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid projectId format.'),
    board: z.nativeEnum(TargetBoard),
    processorId: z
      .string()
      .trim()
      .max(48)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    clockFrequency: z
      .string()
      .trim()
      .max(16)
      .regex(/^[0-9]+MHz$/)
      .optional(),
    flashSize: z
      .string()
      .trim()
      .max(16)
      .regex(/^[0-9]+(?:KB|MB)$/)
      .optional(),
    flashMode: z.enum(['qio', 'dio']).optional(),
    buildFlags: z
      .array(z.enum(['-Wall', '-Wextra', '-fno-exceptions']))
      .max(3)
      .optional()
      .default([]),
    mainFile: z
      .string()
      .trim()
      .max(96)
      .refine((v) => !v || isSafeSourcePath(v), {
        message: 'Invalid mainFile path.',
      })
      .optional(),
    files: z
      .array(buildFileSchema)
      .min(1, 'At least one source file is required to compile.')
      .max(25, 'Project cannot exceed 25 source files.'),
    libraries: z.array(buildLibrarySchema).max(20).optional().default([]),
    optimization: z.enum(['Os', 'O2', 'Og']).optional().default('Os'),
    verbose: z.boolean().optional().default(false),
    idempotencyKey: z
      .string()
      .trim()
      .min(8)
      .max(96)
      .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid idempotencyKey format.')
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const totalBytes = data.files.reduce(
      (sum, f) => sum + Buffer.byteLength(f.content, 'utf8'),
      0
    );
    if (totalBytes > 512 * 1024) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Total firmware source payload exceeds the 512 KB compilation limit.',
        path: ['files'],
      });
    }
    const seen = new Set<string>();
    for (const file of data.files) {
      const lower = file.path.toLowerCase();
      if (seen.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate source file path: ${file.path}`,
          path: ['files'],
        });
      }
      seen.add(lower);
    }
    const seenLibs = new Set<string>();
    for (const lib of data.libraries ?? []) {
      const lower = lib.name.toLowerCase();
      if (seenLibs.has(lower)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate library dependency: ${lib.name}`,
          path: ['libraries'],
        });
      }
      seenLibs.add(lower);
    }
    const hasCompilable = data.files.some((f) => /\.(ino|cpp|c)$/i.test(f.path));
    if (!hasCompilable) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide at least one .ino, .cpp, or .c firmware source file.',
        path: ['files'],
      });
    }
  });

export type CreateBuildRequestInput = z.infer<typeof createBuildRequestSchema>;
