import {
  AVRADC,
  AVRClock,
  AVREEPROM,
  AVRIOPort,
  AVRSPI,
  AVRTimer,
  AVRTWI,
  AVRUSART,
  AVRWatchdog,
  CPU,
  EEPROMMemoryBackend,
  PinState,
  avrInstruction,
  clockConfig,
  eepromConfig,
  spiConfig,
  twiConfig,
  watchdogConfig,
} from 'avr8js';
import { TargetBoard } from '@/types';
import type { EmulatorAdapter, EmulatorCallbacks } from '../core/emulator-adapter';
import { loadIntelHexIntoBuffer, validateFirmwareImageBounds } from '../core/firmware-loader';
import type {
  EmulatorDiagnosticsSnapshot,
  EmulatorInitConfig,
  EmulatorLifecycleStatus,
  EmulatorRuntimeState,
  FirmwareImage,
  FirmwareLoadResult,
  PeripheralAttachment,
  PinElectricalState,
} from '../core/types';
import {
  ATMEGA2560_ADC_CONFIG,
  ATMEGA2560_PIN_MAP,
  ATMEGA2560_TIMER_CONFIGS,
  ATMEGA2560_USART_CONFIGS,
  ATMEGA328P_ADC_CONFIG,
  ATMEGA328P_PIN_MAP,
  ATMEGA328P_TIMER_CONFIGS,
  ATMEGA328P_USART_CONFIGS,
  AVR_PORT_CONFIGS,
  type AvrPinHwMapping,
} from './avr-pin-maps';

interface PwmActivityTracker {
  highSamples: number;
  totalSamples: number;
  lastDuty: number;
}

/**
 * Tier 1 AVR Emulator Adapter powered by `avr8js`.
 * Supports:
 * - Arduino Uno R3 (ATmega328P, 32 KB Flash, 2 KB SRAM, 16 MHz)
 * - Arduino Nano New Bootloader (`atmega328`) & Old Bootloader (`atmega328old`)
 * - Arduino Mega 2560 (ATmega2560, 256 KB Flash, 8 KB SRAM, 22-bit PC, 16 MHz)
 */
export class AvrEmulatorAdapter implements EmulatorAdapter {
  readonly architecture = 'avr' as const;
  readonly adapterId = 'avr8js-adapter';

  private status: EmulatorLifecycleStatus = 'idle';
  private board: TargetBoard = TargetBoard.ARDUINO_UNO;
  private processorId = 'atmega328p';
  private clockHz = 16_000_000;
  private flashSizeBytes = 32 * 1024;
  private sramSizeBytes = 2 * 1024;
  private watchdogCycleLimit = 0;

  private progMem: Uint16Array | null = null;
  private cpu: CPU | null = null;
  private ports = new Map<AvrPinHwMapping['portKey'], AVRIOPort>();
  private timers: AVRTimer[] = [];
  private usarts: AVRUSART[] = [];
  private adc: AVRADC | null = null;
  private eepromBackend: EEPROMMemoryBackend | null = null;
  private eeprom: AVREEPROM | null = null;
  private spi: AVRSPI | null = null;
  private twi: AVRTWI | null = null;
  private avrClock: AVRClock | null = null;
  private watchdog: AVRWatchdog | null = null;

  private pinMappings: AvrPinHwMapping[] = ATMEGA328P_PIN_MAP;
  private pinById = new Map<string, AvrPinHwMapping>();
  private pinStates: Record<string, PinElectricalState> = {};
  private pwmTrackers = new Map<string, PwmActivityTracker>();
  private peripherals = new Map<string, PeripheralAttachment>();
  private callbacks: EmulatorCallbacks = {};

  private firmwareLoaded = false;
  private firmwareFileName?: string;
  private firmwareSha256?: string;
  private programBytesLoaded = 0;
  private instructionsExecuted = 0;
  private uartTxBytes = 0;
  private uartRxBytes = 0;
  private serialRxQueues: number[][] = [];
  private watchdogTripped = false;
  private lastError?: string;
  private lastSampleCycle = 0;

  setCallbacks(callbacks: EmulatorCallbacks): void {
    this.callbacks = callbacks;
  }

  async initialize(config: EmulatorInitConfig, callbacks?: EmulatorCallbacks): Promise<void> {
    if (callbacks) {
      this.callbacks = callbacks;
    }

    this.board = config.board;
    this.clockHz = config.clockHz ?? 16_000_000;
    this.watchdogCycleLimit = config.watchdogCycleLimit ?? 0;

    const isMega = config.board === TargetBoard.ARDUINO_MEGA;
    this.processorId =
      config.processorId ??
      (isMega ? 'atmega2560' : config.board === TargetBoard.ARDUINO_NANO ? 'atmega328' : 'atmega328p');

    this.flashSizeBytes = isMega ? 256 * 1024 : 32 * 1024;
    this.sramSizeBytes = isMega ? 8 * 1024 : 2 * 1024;
    this.pinMappings = isMega ? ATMEGA2560_PIN_MAP : ATMEGA328P_PIN_MAP;
    this.pinById = new Map(this.pinMappings.map((m) => [m.pinId, m]));

    this.progMem = new Uint16Array(this.flashSizeBytes / 2);
    this.createHardwareMachine();

    this.firmwareLoaded = false;
    this.firmwareFileName = undefined;
    this.firmwareSha256 = undefined;
    this.programBytesLoaded = 0;
    this.instructionsExecuted = 0;
    this.uartTxBytes = 0;
    this.uartRxBytes = 0;
    this.watchdogTripped = false;
    this.lastError = undefined;
    this.status = 'idle';
  }

  private createHardwareMachine(): void {
    if (!this.progMem) return;
    const isMega = this.board === TargetBoard.ARDUINO_MEGA;

    this.ports.clear();
    this.timers = [];
    this.usarts = [];
    this.pwmTrackers.clear();

    const cpu = new CPU(this.progMem, this.sramSizeBytes);
    this.cpu = cpu;

    // Instantiate GPIO Ports
    const portKeys: AvrPinHwMapping['portKey'][] = isMega
      ? ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'K', 'L']
      : ['B', 'C', 'D'];

    for (const key of portKeys) {
      const port = new AVRIOPort(cpu, AVR_PORT_CONFIGS[key]);
      this.ports.set(key, port);
      port.addListener(() => {
        this.syncPortPins(key);
      });
    }

    // Instantiate Timers
    const timerConfigs = isMega ? ATMEGA2560_TIMER_CONFIGS : ATMEGA328P_TIMER_CONFIGS;
    for (const tc of timerConfigs) {
      this.timers.push(new AVRTimer(cpu, tc));
    }

    // Instantiate USARTs
    const usartConfigs = isMega ? ATMEGA2560_USART_CONFIGS : ATMEGA328P_USART_CONFIGS;
    this.serialRxQueues = usartConfigs.map(() => []);
    usartConfigs.forEach((uc, idx) => {
      const usart = new AVRUSART(cpu, uc, this.clockHz);
      usart.onByteTransmit = (byte) => {
        this.uartTxBytes += 1;
        this.callbacks.onSerialByte?.(byte, idx);
      };
      usart.onRxComplete = () => {
        this.pumpSerialRxQueue(idx);
      };
      this.usarts.push(usart);
    });

    // Instantiate ADC
    this.adc = new AVRADC(cpu, isMega ? ATMEGA2560_ADC_CONFIG : ATMEGA328P_ADC_CONFIG);
    this.adc.avcc = 5.0;
    this.adc.aref = 5.0;
    for (let i = 0; i < this.adc.channelValues.length; i++) {
      this.adc.channelValues[i] = 0;
    }

    // Instantiate Clock, EEPROM, SPI, TWI, Watchdog (ATmega328P register layout shared for clock/spi/twi/eeprom)
    this.avrClock = new AVRClock(cpu, this.clockHz, clockConfig);
    this.eepromBackend = new EEPROMMemoryBackend(isMega ? 4096 : 1024);
    this.eeprom = new AVREEPROM(
      cpu,
      this.eepromBackend,
      isMega ? { ...eepromConfig, eepromReadyInterrupt: 0x3c } : eepromConfig
    );
    this.spi = new AVRSPI(
      cpu,
      isMega ? { ...spiConfig, spiInterrupt: 0x30 } : spiConfig,
      this.clockHz
    );
    this.twi = new AVRTWI(
      cpu,
      isMega ? { ...twiConfig, twiInterrupt: 0x4e } : twiConfig,
      this.clockHz
    );
    this.watchdog = new AVRWatchdog(
      cpu,
      isMega ? { ...watchdogConfig, watchdogInterrupt: 0x18 } : watchdogConfig,
      this.avrClock
    );

    // Initialize pin electrical states
    this.pinStates = {};
    for (const map of this.pinMappings) {
      this.pinStates[map.pinId] = {
        pinId: map.pinId,
        gpio: map.gpio,
        mode: 'input',
        digitalHigh: false,
        dutyCycle: 0,
        voltage: 0,
        updatedAtCycle: 0,
      };
      this.pwmTrackers.set(map.pinId, { highSamples: 0, totalSamples: 0, lastDuty: 0 });
    }
    this.lastSampleCycle = 0;
  }

  async loadFirmware(firmware: FirmwareImage): Promise<FirmwareLoadResult> {
    const boundErr = validateFirmwareImageBounds(firmware);
    if (boundErr) {
      this.status = 'runtime_error';
      this.lastError = boundErr.error;
      return boundErr;
    }

    if (firmware.format !== 'ihex') {
      const msg = `AVR runtime requires Intel HEX (.hex) firmware, received "${firmware.format}".`;
      this.status = 'runtime_error';
      this.lastError = msg;
      return {
        ok: false,
        format: firmware.format,
        programBytesLoaded: 0,
        flashCapacityBytes: this.flashSizeBytes,
        warnings: [],
        error: msg,
      };
    }

    if (!this.progMem) {
      await this.initialize({ board: firmware.board, processorId: firmware.processorId });
    }

    const flashBytes = new Uint8Array(this.progMem!.buffer);
    const loaded = loadIntelHexIntoBuffer(firmware.data, flashBytes);
    if (!loaded.ok) {
      this.status = 'runtime_error';
      this.lastError = loaded.error;
      return {
        ok: false,
        format: firmware.format,
        programBytesLoaded: 0,
        flashCapacityBytes: this.flashSizeBytes,
        warnings: [],
        error: loaded.error,
      };
    }

    this.firmwareLoaded = true;
    this.firmwareFileName = firmware.fileName;
    this.firmwareSha256 = firmware.sha256;
    this.programBytesLoaded = loaded.bytesLoaded;
    this.reset();
    this.status = 'ready';

    return {
      ok: true,
      format: 'ihex',
      programBytesLoaded: loaded.bytesLoaded,
      entryPointAddress: 0,
      flashCapacityBytes: this.flashSizeBytes,
      warnings: [],
    };
  }

  start(): void {
    if (!this.firmwareLoaded || !this.cpu) {
      this.status = 'runtime_error';
      this.lastError = 'Cannot start AVR emulator before loading valid Intel HEX firmware.';
      return;
    }
    this.status = 'running';
    this.lastError = undefined;
  }

  pause(): void {
    if (this.status === 'running') {
      this.status = 'paused';
    }
  }

  resume(): void {
    if (this.status === 'paused' && this.firmwareLoaded) {
      this.status = 'running';
    }
  }

  reset(): void {
    if (!this.progMem) return;
    const wasRunning = this.status === 'running';
    this.createHardwareMachine();
    this.instructionsExecuted = 0;
    this.uartTxBytes = 0;
    this.uartRxBytes = 0;
    this.watchdogTripped = false;
    this.lastError = undefined;
    this.status = this.firmwareLoaded ? (wasRunning ? 'running' : 'ready') : 'idle';
  }

  stop(): void {
    if (this.status === 'running' || this.status === 'paused') {
      this.status = 'stopped';
    }
  }

  dispose(): void {
    this.status = 'stopped';
    this.ports.clear();
    this.timers = [];
    this.usarts = [];
    this.adc = null;
    this.eeprom = null;
    this.eepromBackend = null;
    this.spi = null;
    this.twi = null;
    this.avrClock = null;
    this.watchdog = null;
    this.cpu = null;
    this.progMem = null;
    this.peripherals.clear();
    this.pinStates = {};
    this.pwmTrackers.clear();
  }

  connectPeripheral(descriptor: PeripheralAttachment): void {
    this.peripherals.set(descriptor.instanceId, descriptor);
  }

  disconnectPeripheral(instanceId: string): void {
    this.peripherals.delete(instanceId);
  }

  setDigitalInput(pinId: string, high: boolean): void {
    const map = this.pinById.get(pinId);
    if (!map) return;
    const port = this.ports.get(map.portKey);
    if (!port) return;
    port.setPin(map.bit, high);
    const cur = this.pinStates[pinId];
    if (cur && (cur.mode === 'input' || cur.mode === 'input_pullup')) {
      cur.digitalHigh = high;
      cur.dutyCycle = high ? 1 : 0;
      cur.voltage = high ? 5 : 0;
      cur.updatedAtCycle = this.cpu?.cycles ?? 0;
    }
  }

  setAnalogInput(pinId: string, voltage: number): void {
    const map = this.pinById.get(pinId);
    if (!map || map.adcChannel === undefined || !this.adc) return;
    const clamped = Math.max(0, Math.min(5.0, voltage));
    this.adc.channelValues[map.adcChannel] = clamped;
    const cur = this.pinStates[pinId];
    if (cur) {
      cur.voltage = clamped;
      cur.digitalHigh = clamped >= 2.5;
      cur.updatedAtCycle = this.cpu?.cycles ?? 0;
    }
  }

  sendSerialBytes(bytes: Uint8Array, uartIndex = 0): void {
    const queue = this.serialRxQueues[uartIndex];
    if (!queue) return;
    const MAX_SERIAL_RX_QUEUE = 4096;
    for (const b of bytes) {
      if (queue.length < MAX_SERIAL_RX_QUEUE) {
        queue.push(b & 0xff);
      }
    }
    this.pumpSerialRxQueue(uartIndex);
  }

  private pumpSerialRxQueue(uartIndex: number): void {
    const usart = this.usarts[uartIndex];
    const queue = this.serialRxQueues[uartIndex];
    if (!usart || !queue || queue.length === 0) return;
    if (!usart.rxBusy && usart.rxEnable) {
      const nextByte = queue.shift();
      if (nextByte !== undefined && usart.writeByte(nextByte)) {
        this.uartRxBytes += 1;
      }
    }
  }

  stepSlice(maxCycles: number): {
    cyclesDelta: number;
    instructionsDelta: number;
    halted: boolean;
  } {
    if (this.status !== 'running' || !this.cpu) {
      return { cyclesDelta: 0, instructionsDelta: 0, halted: true };
    }

    const cpu = this.cpu;
    const startCycles = cpu.cycles;
    const targetCycles = startCycles + Math.max(1, maxCycles);
    let instructionsDelta = 0;

    try {
      while (cpu.cycles < targetCycles) {
        if (this.watchdogCycleLimit > 0 && cpu.cycles >= this.watchdogCycleLimit) {
          this.watchdogTripped = true;
          this.status = 'stopped';
          return {
            cyclesDelta: cpu.cycles - startCycles,
            instructionsDelta,
            halted: true,
          };
        }

        avrInstruction(cpu);
        cpu.tick();
        instructionsDelta += 1;
        this.instructionsExecuted += 1;

        // Sample PWM-capable pins & drain serial RX queues every ~512 cycles
        if (cpu.cycles - this.lastSampleCycle >= 512) {
          this.samplePwmDuty();
          for (let i = 0; i < this.serialRxQueues.length; i++) {
            if (this.serialRxQueues[i].length > 0) {
              this.pumpSerialRxQueue(i);
            }
          }
          this.lastSampleCycle = cpu.cycles;
        }
      }
    } catch (err) {
      this.status = 'runtime_error';
      this.lastError = err instanceof Error ? err.message : 'AVR execution fault.';
      this.callbacks.onRuntimeError?.(err instanceof Error ? err : new Error(this.lastError));
      return {
        cyclesDelta: cpu.cycles - startCycles,
        instructionsDelta,
        halted: true,
      };
    }

    return {
      cyclesDelta: cpu.cycles - startCycles,
      instructionsDelta,
      halted: false,
    };
  }

  private samplePwmDuty(): void {
    const cycle = this.cpu?.cycles ?? 0;
    for (const map of this.pinMappings) {
      if (!map.pwmTimer) continue;
      const port = this.ports.get(map.portKey);
      if (!port) continue;
      const state = port.pinState(map.bit);
      if (state !== PinState.High && state !== PinState.Low) continue;

      const tracker = this.pwmTrackers.get(map.pinId);
      if (!tracker) continue;
      tracker.totalSamples += 1;
      if (state === PinState.High) tracker.highSamples += 1;

      if (tracker.totalSamples >= 32) {
        const duty = Number((tracker.highSamples / tracker.totalSamples).toFixed(3));
        tracker.lastDuty = duty;
        tracker.highSamples = 0;
        tracker.totalSamples = 0;

        const pin = this.pinStates[map.pinId];
        if (pin) {
          const isPwmActive = duty > 0.02 && duty < 0.98;
          pin.mode = isPwmActive ? 'pwm' : 'output';
          pin.dutyCycle = duty;
          pin.voltage = Number((duty * 5.0).toFixed(2));
          pin.digitalHigh = duty >= 0.5;
          pin.updatedAtCycle = cycle;
        }
      }
    }
  }

  private syncPortPins(portKey: AvrPinHwMapping['portKey']): void {
    const port = this.ports.get(portKey);
    if (!port || !this.cpu) return;
    const cycle = this.cpu.cycles;

    for (const map of this.pinMappings) {
      if (map.portKey !== portKey) continue;
      const hwState = port.pinState(map.bit);
      const prev = this.pinStates[map.pinId];
      if (!prev) continue;

      let mode: PinElectricalState['mode'] = 'input';
      let high = prev.digitalHigh;
      let duty = prev.dutyCycle;
      let voltage = prev.voltage;

      if (hwState === PinState.High) {
        mode = prev.mode === 'pwm' ? 'pwm' : 'output';
        high = true;
        if (mode === 'output') {
          duty = 1;
          voltage = 5;
        }
      } else if (hwState === PinState.Low) {
        mode = prev.mode === 'pwm' ? 'pwm' : 'output';
        high = false;
        if (mode === 'output') {
          duty = 0;
          voltage = 0;
        }
      } else if (hwState === PinState.InputPullUp) {
        mode = 'input_pullup';
        // Pull-up pulls pin HIGH unless an external device explicitly holds it LOW
        const externalLow = prev.mode === 'input' && prev.voltage === 0 && !prev.digitalHigh && this.isPinExternallyDrivenLow(map.pinId);
        high = !externalLow;
        duty = high ? 1 : 0;
        voltage = high ? 5 : 0;
      } else {
        mode = 'input';
      }

      const changed = prev.mode !== mode || prev.digitalHigh !== high;
      prev.mode = mode;
      prev.digitalHigh = high;
      prev.dutyCycle = duty;
      prev.voltage = voltage;
      prev.updatedAtCycle = cycle;

      if (changed) {
        this.callbacks.onPinChange?.({ ...prev });
      }
    }
  }

  private isPinExternallyDrivenLow(_pinId: string): boolean {
    return false;
  }

  getState(): EmulatorRuntimeState {
    const d13 = this.pinStates['D13'];
    return {
      status: this.status,
      board: this.board,
      processorId: this.processorId,
      firmwareLoaded: this.firmwareLoaded,
      firmwareFileName: this.firmwareFileName,
      firmwareSha256: this.firmwareSha256,
      cyclesExecuted: this.cpu?.cycles ?? 0,
      simulatedTimeMs: Number((((this.cpu?.cycles ?? 0) / this.clockHz) * 1000).toFixed(3)),
      pins: { ...this.pinStates },
      peripherals: {},
      builtinLedHigh: Boolean(d13?.digitalHigh),
      serialTxActive: this.uartTxBytes > 0,
      serialRxActive: this.uartRxBytes > 0,
      error: this.lastError,
    };
  }

  getDiagnostics(): EmulatorDiagnosticsSnapshot {
    const cycles = this.cpu?.cycles ?? 0;
    const simulatedTimeMs = Number(((cycles / this.clockHz) * 1000).toFixed(3));
    return {
      status: this.status,
      board: this.board,
      architecture: 'avr',
      processorId: this.processorId,
      clockHz: this.clockHz,
      cyclesExecuted: cycles,
      instructionsExecuted: this.instructionsExecuted,
      simulatedTimeMs,
      pc: this.cpu?.pc ?? 0,
      sp: this.cpu?.SP ?? 0,
      sramUsedBytes: this.sramSizeBytes,
      sramTotalBytes: this.sramSizeBytes,
      flashUsedBytes: this.programBytesLoaded,
      flashTotalBytes: this.flashSizeBytes,
      workerHeapBytes: 0,
      slicesPerSecond: 0,
      realTimeRatio: 1,
      uartTxBytes: this.uartTxBytes,
      uartRxBytes: this.uartRxBytes,
      watchdogTripped: this.watchdogTripped,
      lastError: this.lastError,
      capabilities: {
        gpio: true,
        pwm: true,
        timers: true,
        interrupts: true,
        uart: true,
        adc: true,
        i2c: true,
        spi: true,
        eeprom: true,
        wifiBle: false,
      },
    };
  }
}
