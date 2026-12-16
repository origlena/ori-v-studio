import { TargetBoard } from '@/types';

export type SimulationAccuracyTier =
  | 'real-firmware-execution'
  | 'virtual-peripheral-behavior'
  | 'approximate-simulation'
  | 'unsupported';

export type EmulatorLifecycleStatus =
  | 'idle'
  | 'initializing'
  | 'ready'
  | 'running'
  | 'paused'
  | 'stopped'
  | 'unsupported_target'
  | 'runtime_error';

export type BoardSupportLevel =
  | 'TIER_1_VERIFIED'
  | 'TIER_2_VERIFIED'
  | 'UNSUPPORTED_IN_BROWSER';

export type FirmwareFormat = 'ihex' | 'bin' | 'uf2' | 'elf';

export interface FirmwareImage {
  format: FirmwareFormat;
  board: TargetBoard;
  processorId?: string;
  fileName: string;
  /** Raw bytes of the firmware file (or UTF-8 bytes for Intel HEX). */
  data: Uint8Array;
  sha256?: string;
  buildId?: string;
}

export interface FirmwareLoadResult {
  ok: boolean;
  format: FirmwareFormat;
  programBytesLoaded: number;
  entryPointAddress?: number;
  flashCapacityBytes: number;
  warnings: string[];
  error?: string;
}

export interface EmulatorInitConfig {
  board: TargetBoard;
  processorId?: string;
  clockHz?: number;
  maxMemoryBytes?: number;
  watchdogCycleLimit?: number;
  throttleInstructionsPerSlice?: number;
}

export interface PinElectricalState {
  pinId: string;
  gpio?: number;
  mode: 'input' | 'input_pullup' | 'input_pulldown' | 'output' | 'analog' | 'pwm' | 'uart' | 'i2c' | 'power' | 'ground' | 'unknown';
  digitalHigh: boolean;
  /** Normalized 0..1 duty cycle for PWM or smoothed digital output */
  dutyCycle: number;
  /** Voltage in volts (0..5V or 0..3.3V) */
  voltage: number;
  updatedAtCycle: number;
}

export interface PeripheralAttachment {
  instanceId: string;
  componentId: string;
  label: string;
  kind: string;
  connectedPins: Record<string, string>; // componentPinId -> mcuPinId
  properties?: Record<string, unknown>;
}

export interface PeripheralRuntimeState {
  instanceId: string;
  componentId: string;
  label: string;
  accuracy: SimulationAccuracyTier;
  active: boolean;
  summary: string;
  metrics: Record<string, number | string | boolean>;
}

export interface EmulatorDiagnosticsSnapshot {
  status: EmulatorLifecycleStatus;
  board: TargetBoard;
  architecture: 'avr' | 'rp2040' | 'esp32' | 'stm32' | 'unsupported';
  processorId: string;
  clockHz: number;
  cyclesExecuted: number;
  instructionsExecuted: number;
  simulatedTimeMs: number;
  pc: number;
  sp: number;
  sramUsedBytes: number;
  sramTotalBytes: number;
  flashUsedBytes: number;
  flashTotalBytes: number;
  workerHeapBytes: number;
  slicesPerSecond: number;
  realTimeRatio: number;
  uartTxBytes: number;
  uartRxBytes: number;
  watchdogTripped: boolean;
  lastError?: string;
  unsupportedReason?: string;
  capabilities: {
    gpio: boolean;
    pwm: boolean;
    timers: boolean;
    interrupts: boolean;
    uart: boolean;
    adc: boolean;
    i2c: boolean;
    spi: boolean;
    eeprom: boolean;
    wifiBle: boolean;
  };
}

export interface EmulatorRuntimeState {
  status: EmulatorLifecycleStatus;
  board: TargetBoard;
  processorId: string;
  firmwareLoaded: boolean;
  firmwareFileName?: string;
  firmwareSha256?: string;
  cyclesExecuted: number;
  simulatedTimeMs: number;
  pins: Record<string, PinElectricalState>;
  peripherals: Record<string, PeripheralRuntimeState>;
  builtinLedHigh: boolean;
  serialTxActive: boolean;
  serialRxActive: boolean;
  error?: string;
}

export interface BoardRuntimeCapabilitySpec {
  board: TargetBoard;
  architecture: 'avr' | 'rp2040' | 'esp32' | 'stm32' | 'unsupported';
  supportLevel: BoardSupportLevel;
  displayName: string;
  defaultProcessorId: string;
  clockHz: number;
  flashBytes: number;
  sramBytes: number;
  supportedFormats: FirmwareFormat[];
  browserExecutionSupported: boolean;
  cloudCompilationSupported: boolean;
  supportedPeripherals: string[];
  unsupportedPeripherals: string[];
  notes: string;
}
