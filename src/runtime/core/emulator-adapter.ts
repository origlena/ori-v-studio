import type {
  EmulatorDiagnosticsSnapshot,
  EmulatorInitConfig,
  EmulatorRuntimeState,
  FirmwareImage,
  FirmwareLoadResult,
  PeripheralAttachment,
  PinElectricalState,
} from './types';

export interface EmulatorCallbacks {
  onSerialByte?: (byte: number, uartIndex?: number) => void;
  onPinChange?: (pinState: PinElectricalState) => void;
  onRuntimeError?: (error: Error) => void;
  onDiagnostics?: (diag: EmulatorDiagnosticsSnapshot) => void;
}

/**
 * Unified contract implemented by every hardware architecture emulator adapter
 * (AVR, RP2040, and future/honestly-unsupported boundaries like ESP32/STM32).
 */
export interface EmulatorAdapter {
  readonly architecture: 'avr' | 'rp2040' | 'esp32' | 'stm32' | 'unsupported';
  readonly adapterId: string;

  initialize(config: EmulatorInitConfig, callbacks?: EmulatorCallbacks): Promise<void>;
  loadFirmware(firmware: FirmwareImage): Promise<FirmwareLoadResult>;
  start(): void;
  pause(): void;
  resume(): void;
  reset(): void;
  stop(): void;
  dispose(): void;

  getState(): EmulatorRuntimeState;
  getDiagnostics(): EmulatorDiagnosticsSnapshot;

  connectPeripheral(descriptor: PeripheralAttachment): void;
  disconnectPeripheral(instanceId: string): void;

  /**
   * Executes a bounded slice of CPU cycles/instructions so the Web Worker event loop
   * remains interruptible and responsive to pause/stop/reset/input commands.
   */
  stepSlice(maxCycles: number): {
    cyclesDelta: number;
    instructionsDelta: number;
    halted: boolean;
  };

  /** Drives an external digital signal onto an MCU pin (e.g. button press, sensor echo). */
  setDigitalInput(pinId: string, high: boolean): void;

  /** Drives an external analog voltage (0..Vref) onto an ADC-capable MCU pin. */
  setAnalogInput(pinId: string, voltage: number): void;

  /** Feeds bytes into the MCU UART RX buffer. */
  sendSerialBytes(bytes: Uint8Array, uartIndex?: number): void;

  /** Updates the callback hooks (useful after initialization or worker reattach). */
  setCallbacks?(callbacks: EmulatorCallbacks): void;
}
