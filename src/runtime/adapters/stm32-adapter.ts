import { TargetBoard } from '@/types';
import type { EmulatorAdapter, EmulatorCallbacks } from '../core/emulator-adapter';
import type {
  EmulatorDiagnosticsSnapshot,
  EmulatorInitConfig,
  EmulatorLifecycleStatus,
  EmulatorRuntimeState,
  FirmwareImage,
  FirmwareLoadResult,
  PeripheralAttachment,
} from '../core/types';

/**
 * Tier 4 Future Adapter Boundary (STM32 & generic unsupported targets).
 */
export class UnsupportedArchitectureAdapter implements EmulatorAdapter {
  readonly architecture: 'stm32' | 'unsupported';
  readonly adapterId = 'unsupported-architecture-boundary';

  private status: EmulatorLifecycleStatus = 'unsupported_target';
  private board: TargetBoard = TargetBoard.CUSTOM_GENERIC;
  private processorId = 'generic';
  private reason: string;

  constructor(architecture: 'stm32' | 'unsupported', reason?: string) {
    this.architecture = architecture;
    this.reason =
      reason ??
      `In-browser hardware emulation for architecture "${architecture}" is not implemented yet.`;
  }

  async initialize(config: EmulatorInitConfig, _callbacks?: EmulatorCallbacks): Promise<void> {
    this.board = config.board;
    this.processorId = config.processorId ?? 'generic';
    this.status = 'unsupported_target';
  }

  async loadFirmware(firmware: FirmwareImage): Promise<FirmwareLoadResult> {
    return {
      ok: false,
      format: firmware.format,
      programBytesLoaded: 0,
      flashCapacityBytes: 0,
      warnings: [],
      error: this.reason,
    };
  }

  start(): void {
    this.status = 'unsupported_target';
  }
  pause(): void {}
  resume(): void {}
  reset(): void {}
  stop(): void {}
  dispose(): void {}
  connectPeripheral(_descriptor: PeripheralAttachment): void {}
  disconnectPeripheral(_instanceId: string): void {}
  setDigitalInput(_pinId: string, _high: boolean): void {}
  setAnalogInput(_pinId: string, _voltage: number): void {}
  sendSerialBytes(_bytes: Uint8Array): void {}
  stepSlice() {
    return { cyclesDelta: 0, instructionsDelta: 0, halted: true };
  }

  getState(): EmulatorRuntimeState {
    return {
      status: this.status,
      board: this.board,
      processorId: this.processorId,
      firmwareLoaded: false,
      cyclesExecuted: 0,
      simulatedTimeMs: 0,
      pins: {},
      peripherals: {},
      builtinLedHigh: false,
      serialTxActive: false,
      serialRxActive: false,
      error: this.reason,
    };
  }

  getDiagnostics(): EmulatorDiagnosticsSnapshot {
    return {
      status: this.status,
      board: this.board,
      architecture: this.architecture,
      processorId: this.processorId,
      clockHz: 0,
      cyclesExecuted: 0,
      instructionsExecuted: 0,
      simulatedTimeMs: 0,
      pc: 0,
      sp: 0,
      sramUsedBytes: 0,
      sramTotalBytes: 0,
      flashUsedBytes: 0,
      flashTotalBytes: 0,
      workerHeapBytes: 0,
      slicesPerSecond: 0,
      realTimeRatio: 0,
      uartTxBytes: 0,
      uartRxBytes: 0,
      watchdogTripped: false,
      unsupportedReason: this.reason,
      capabilities: {
        gpio: false,
        pwm: false,
        timers: false,
        interrupts: false,
        uart: false,
        adc: false,
        i2c: false,
        spi: false,
        eeprom: false,
        wifiBle: false,
      },
    };
  }
}
