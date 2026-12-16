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

export const ESP32_COMPATIBILITY_REPORT = {
  target: 'ESP32 DevKit V1 (ESP-WROOM-32 / Xtensa LX6)',
  cloudCompilation: 'SUPPORTED (esp32:esp32@3.1.1 inside hardened Docker worker)',
  browserEmulation: 'NOT_SUPPORTED',
  evaluatedImplementations: [
    {
      name: 'QEMU Espressif fork (qemu-system-xtensa -M esp32)',
      feasibility: 'Desktop/Server native binary only; compiling full QEMU Xtensa + ESP32 ROM/flash/Wi-Fi models to WebAssembly produces multi-tens-of-MB WASM + heavy JIT memory overhead unsuitable for Android/ordinary browser Web Workers.',
    },
    {
      name: 'Wokwi ESP32 / closed-source emulators',
      feasibility: 'Not open-source MIT/Apache npm packages usable offline/client-side without external service dependency.',
    },
    {
      name: 'ESP32-S2 / S3 / C3 / C6',
      feasibility: 'Explicitly NOT SUPPORTED in both compiler worker (pruned to classic Xtensa LX6) and browser runtime.',
    },
  ],
  honestStatusReason:
    'ESP32 firmware compilation produces real verified .bin/.elf artifacts in the cloud compiler worker, but accurate in-browser Xtensa LX6 + FreeRTOS + Wi-Fi/BLE hardware emulation is NOT SUPPORTED. Ori V Studio refuses to simulate fake ESP32 execution.',
} as const;

/**
 * Tier 3 ESP32 Adapter Boundary.
 * Honestly reports `unsupported_target` for in-browser execution while documenting
 * real cloud compilation support and verified compatibility boundaries.
 */
export class Esp32EmulatorAdapter implements EmulatorAdapter {
  readonly architecture = 'esp32' as const;
  readonly adapterId = 'esp32-honest-boundary';

  private status: EmulatorLifecycleStatus = 'unsupported_target';
  private board: TargetBoard = TargetBoard.ESP32_DEVKIT;
  private processorId = 'esp32doit-devkit-v1';

  async initialize(config: EmulatorInitConfig, _callbacks?: EmulatorCallbacks): Promise<void> {
    this.board = config.board;
    this.processorId = config.processorId ?? 'esp32doit-devkit-v1';
    this.status = 'unsupported_target';
  }

  async loadFirmware(firmware: FirmwareImage): Promise<FirmwareLoadResult> {
    this.status = 'unsupported_target';
    return {
      ok: false,
      format: firmware.format,
      programBytesLoaded: 0,
      flashCapacityBytes: 4 * 1024 * 1024,
      warnings: [],
      error: ESP32_COMPATIBILITY_REPORT.honestStatusReason,
    };
  }

  start(): void {
    this.status = 'unsupported_target';
  }
  pause(): void {}
  resume(): void {}
  reset(): void {
    this.status = 'unsupported_target';
  }
  stop(): void {}
  dispose(): void {}
  connectPeripheral(_descriptor: PeripheralAttachment): void {}
  disconnectPeripheral(_instanceId: string): void {}
  setDigitalInput(_pinId: string, _high: boolean): void {}
  setAnalogInput(_pinId: string, _voltage: number): void {}
  sendSerialBytes(_bytes: Uint8Array): void {}

  stepSlice(_maxCycles: number) {
    return { cyclesDelta: 0, instructionsDelta: 0, halted: true };
  }

  getState(): EmulatorRuntimeState {
    return {
      status: 'unsupported_target',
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
      error: ESP32_COMPATIBILITY_REPORT.honestStatusReason,
    };
  }

  getDiagnostics(): EmulatorDiagnosticsSnapshot {
    return {
      status: 'unsupported_target',
      board: this.board,
      architecture: 'esp32',
      processorId: this.processorId,
      clockHz: 240_000_000,
      cyclesExecuted: 0,
      instructionsExecuted: 0,
      simulatedTimeMs: 0,
      pc: 0,
      sp: 0,
      sramUsedBytes: 0,
      sramTotalBytes: 520 * 1024,
      flashUsedBytes: 0,
      flashTotalBytes: 4 * 1024 * 1024,
      workerHeapBytes: 0,
      slicesPerSecond: 0,
      realTimeRatio: 0,
      uartTxBytes: 0,
      uartRxBytes: 0,
      watchdogTripped: false,
      unsupportedReason: ESP32_COMPATIBILITY_REPORT.honestStatusReason,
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
