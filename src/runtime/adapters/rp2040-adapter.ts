import { ConsoleLogger, GPIOPinState, LogLevel, RP2040 } from 'rp2040js';
import { TargetBoard } from '@/types';
import type { EmulatorAdapter, EmulatorCallbacks } from '../core/emulator-adapter';
import { parseUf2Image, validateFirmwareImageBounds } from '../core/firmware-loader';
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

const FLASH_BASE = 0x10000000;
const RAM_BASE = 0x20000000;
const PICO_FLASH_BYTES = 2 * 1024 * 1024;
const PICO_SRAM_BYTES = 264 * 1024;

function isPlausibleArmVectorTable(view: DataView, byteOffset: number): boolean {
  if (byteOffset + 8 > view.byteLength) return false;
  const sp = view.getUint32(byteOffset, true);
  const reset = view.getUint32(byteOffset + 4, true);
  const validSp = sp >= RAM_BASE && sp <= RAM_BASE + PICO_SRAM_BYTES + 0x2000;
  const validPc =
    (reset >= FLASH_BASE && reset < FLASH_BASE + PICO_FLASH_BYTES) ||
    (reset >= RAM_BASE && reset < RAM_BASE + PICO_SRAM_BYTES);
  return validSp && validPc && (reset & 1) === 1;
}

interface SimulationClockLike {
  nanosToNextAlarm: number;
  tick(deltaNanos: number): void;
}

/**
 * Tier 2 Raspberry Pi Pico (RP2040) Emulator Adapter powered by `rp2040js`.
 * Supports ARM Cortex-M0+ Thumb-1 execution, XIP Flash/SRAM mapping, GPIO (GP0–GP29),
 * UART0/1, 64-bit Timer & Alarms, SysTick/NVIC interrupts, and 12-bit ADC (GP26–GP28).
 */
export class Rp2040EmulatorAdapter implements EmulatorAdapter {
  readonly architecture = 'rp2040' as const;
  readonly adapterId = 'rp2040js-adapter';

  private status: EmulatorLifecycleStatus = 'idle';
  private board: TargetBoard = TargetBoard.RASPBERRY_PI_PICO;
  private processorId = 'rp2040';
  private clockHz = 125_000_000;
  private watchdogCycleLimit = 0;

  private clock: SimulationClockLike | null = null;
  private rp2040: RP2040 | null = null;
  private loadedFlashCopy: Uint8Array | null = null;
  private loadedSramCopy: Uint8Array | null = null;
  private resolvedVtor = FLASH_BASE;
  private pinStates: Record<string, PinElectricalState> = {};
  private peripherals = new Map<string, PeripheralAttachment>();
  private callbacks: EmulatorCallbacks = {};

  private firmwareLoaded = false;
  private firmwareFileName?: string;
  private firmwareSha256?: string;
  private programBytesLoaded = 0;
  private instructionsExecuted = 0;
  private uartTxBytes = 0;
  private uartRxBytes = 0;
  private watchdogTripped = false;
  private lastError?: string;

  setCallbacks(callbacks: EmulatorCallbacks): void {
    this.callbacks = callbacks;
  }

  async initialize(config: EmulatorInitConfig, callbacks?: EmulatorCallbacks): Promise<void> {
    if (callbacks) {
      this.callbacks = callbacks;
    }

    this.board = config.board;
    this.processorId = config.processorId ?? 'rp2040';
    this.clockHz = config.clockHz ?? 125_000_000;
    this.watchdogCycleLimit = config.watchdogCycleLimit ?? 0;

    this.loadedFlashCopy = null;
    this.loadedSramCopy = null;
    this.firmwareLoaded = false;
    this.firmwareFileName = undefined;
    this.firmwareSha256 = undefined;
    this.programBytesLoaded = 0;
    this.instructionsExecuted = 0;
    this.uartTxBytes = 0;
    this.uartRxBytes = 0;
    this.watchdogTripped = false;
    this.lastError = undefined;

    this.createMachine();
    this.status = 'idle';
  }

  private createMachine(): void {
    const rp = new RP2040();
    this.clock = rp.clock as unknown as SimulationClockLike;
    rp.logger = new ConsoleLogger(LogLevel.Error, true);
    rp.onBreak = (code) => {
      this.status = 'paused';
      this.lastError = `RP2040 BKPT #${code} hit at PC=0x${rp.core.PC.toString(16)}`;
    };

    // Restore flashed memory image if already loaded
    if (this.loadedFlashCopy) {
      rp.flash.set(this.loadedFlashCopy);
    }
    if (this.loadedSramCopy) {
      rp.sram.set(this.loadedSramCopy);
    }

    // Configure boot vector & VTOR so CortexM0Core.reset() starts cleanly
    rp.core.VTOR = this.resolvedVtor;
    const sp = rp.readUint32(this.resolvedVtor);
    const pc = rp.readUint32(this.resolvedVtor + 4);
    rp.bootrom[0] = sp;
    rp.bootrom[1] = pc;
    rp.core.reset();

    // Wire UART0 & UART1 TX callbacks
    rp.uart.forEach((uart, idx) => {
      uart.onByte = (byte) => {
        this.uartTxBytes += 1;
        this.callbacks.onSerialByte?.(byte, idx);
      };
    });

    // Wire GPIO0..29 listeners and initialize pin states
    this.pinStates = {};
    for (let gpio = 0; gpio <= 28; gpio++) {
      const pinId = `GP${gpio}`;
      this.pinStates[pinId] = {
        pinId,
        gpio,
        mode: 'input',
        digitalHigh: false,
        dutyCycle: 0,
        voltage: 0,
        updatedAtCycle: 0,
      };
      rp.gpio[gpio]?.addListener((state) => {
        this.handleGpioChange(gpio, state);
      });
    }

    this.rp2040 = rp;
  }

  private handleGpioChange(gpio: number, state: GPIOPinState): void {
    const pinId = `GP${gpio}`;
    const entry = this.pinStates[pinId];
    if (!entry) return;

    let mode: PinElectricalState['mode'] = 'input';
    let high = false;
    if (state === GPIOPinState.High) {
      mode = 'output';
      high = true;
    } else if (state === GPIOPinState.Low) {
      mode = 'output';
      high = false;
    } else if (state === GPIOPinState.InputPullUp) {
      mode = 'input_pullup';
      high = true;
    } else if (state === GPIOPinState.InputPullDown) {
      mode = 'input_pulldown';
      high = false;
    }

    entry.mode = mode;
    entry.digitalHigh = high;
    entry.dutyCycle = high ? 1 : 0;
    entry.voltage = high ? 3.3 : 0;
    entry.updatedAtCycle = this.rp2040?.core.cycles ?? 0;

    this.callbacks.onPinChange?.({ ...entry });
  }

  async loadFirmware(firmware: FirmwareImage): Promise<FirmwareLoadResult> {
    const boundErr = validateFirmwareImageBounds(firmware);
    if (boundErr) {
      this.status = 'runtime_error';
      this.lastError = boundErr.error;
      return boundErr;
    }

    if (firmware.format !== 'uf2' && firmware.format !== 'bin') {
      const msg = `RP2040 runtime requires .uf2 or raw .bin firmware, received "${firmware.format}".`;
      this.status = 'runtime_error';
      this.lastError = msg;
      return {
        ok: false,
        format: firmware.format,
        programBytesLoaded: 0,
        flashCapacityBytes: PICO_FLASH_BYTES,
        warnings: [],
        error: msg,
      };
    }

    const flashCopy = new Uint8Array(PICO_FLASH_BYTES);
    flashCopy.fill(0xff);
    const sramCopy = new Uint8Array(PICO_SRAM_BYTES);
    let bytesLoaded = 0;
    const warnings: string[] = [];

    if (firmware.format === 'uf2') {
      const parsed = parseUf2Image(firmware.data);
      if (!parsed.ok) {
        this.status = 'runtime_error';
        this.lastError = parsed.error;
        return {
          ok: false,
          format: 'uf2',
          programBytesLoaded: 0,
          flashCapacityBytes: PICO_FLASH_BYTES,
          warnings: [],
          error: parsed.error,
        };
      }

      for (const block of parsed.blocks) {
        if (block.targetAddr >= FLASH_BASE && block.targetAddr + block.payload.length <= FLASH_BASE + PICO_FLASH_BYTES) {
          flashCopy.set(block.payload, block.targetAddr - FLASH_BASE);
          bytesLoaded += block.payload.length;
        } else if (
          block.targetAddr >= RAM_BASE &&
          block.targetAddr + block.payload.length <= RAM_BASE + PICO_SRAM_BYTES
        ) {
          sramCopy.set(block.payload, block.targetAddr - RAM_BASE);
          bytesLoaded += block.payload.length;
        } else {
          warnings.push(
            `Skipped UF2 block outside Pico 2MB Flash / 264KB SRAM bounds (0x${block.targetAddr.toString(16)}).`
          );
        }
      }
    } else {
      if (firmware.data.length > PICO_FLASH_BYTES) {
        const msg = `Binary exceeds RP2040 Pico 2 MB flash capacity (${firmware.data.length} bytes).`;
        this.status = 'runtime_error';
        this.lastError = msg;
        return {
          ok: false,
          format: 'bin',
          programBytesLoaded: 0,
          flashCapacityBytes: PICO_FLASH_BYTES,
          warnings: [],
          error: msg,
        };
      }
      flashCopy.set(firmware.data, 0);
      bytesLoaded = firmware.data.length;
    }

    const flashView = new DataView(flashCopy.buffer);
    const sramView = new DataView(sramCopy.buffer);
    let vtor = FLASH_BASE;
    if (isPlausibleArmVectorTable(flashView, 0x100)) {
      // Standard Pico SDK image: 256-byte boot2 followed by application vector table at 0x10000100
      vtor = FLASH_BASE + 0x100;
    } else if (isPlausibleArmVectorTable(flashView, 0)) {
      vtor = FLASH_BASE;
    } else if (isPlausibleArmVectorTable(sramView, 0)) {
      vtor = RAM_BASE;
    } else {
      const msg = 'No valid ARM Cortex-M0+ vector table (initial SP + Thumb Reset vector) found at 0x10000000, 0x10000100, or 0x20000000.';
      this.status = 'runtime_error';
      this.lastError = msg;
      return {
        ok: false,
        format: firmware.format,
        programBytesLoaded: 0,
        flashCapacityBytes: PICO_FLASH_BYTES,
        warnings,
        error: msg,
      };
    }

    this.loadedFlashCopy = flashCopy;
    this.loadedSramCopy = sramCopy;
    this.resolvedVtor = vtor;
    this.firmwareLoaded = true;
    this.firmwareFileName = firmware.fileName;
    this.firmwareSha256 = firmware.sha256;
    this.programBytesLoaded = bytesLoaded;

    this.createMachine();
    this.status = 'ready';
    this.lastError = undefined;

    return {
      ok: true,
      format: firmware.format,
      programBytesLoaded: bytesLoaded,
      entryPointAddress: this.rp2040?.core.PC,
      flashCapacityBytes: PICO_FLASH_BYTES,
      warnings,
    };
  }

  start(): void {
    if (!this.firmwareLoaded || !this.rp2040) {
      this.status = 'runtime_error';
      this.lastError = 'Cannot start RP2040 emulator before loading valid UF2 or BIN firmware.';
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
    if (!this.firmwareLoaded) return;
    const wasRunning = this.status === 'running';
    this.createMachine();
    this.instructionsExecuted = 0;
    this.uartTxBytes = 0;
    this.uartRxBytes = 0;
    this.watchdogTripped = false;
    this.lastError = undefined;
    this.status = wasRunning ? 'running' : 'ready';
  }

  stop(): void {
    if (this.status === 'running' || this.status === 'paused') {
      this.status = 'stopped';
    }
  }

  dispose(): void {
    this.status = 'stopped';
    this.rp2040 = null;
    this.clock = null;
    this.loadedFlashCopy = null;
    this.loadedSramCopy = null;
    this.peripherals.clear();
    this.pinStates = {};
  }

  connectPeripheral(descriptor: PeripheralAttachment): void {
    this.peripherals.set(descriptor.instanceId, descriptor);
  }

  disconnectPeripheral(instanceId: string): void {
    this.peripherals.delete(instanceId);
  }

  setDigitalInput(pinId: string, high: boolean): void {
    const match = /^GP(\d+)$/.exec(pinId);
    if (!match || !this.rp2040) return;
    const gpio = Number.parseInt(match[1], 10);
    this.rp2040.gpio[gpio]?.setInputValue(high);
  }

  setAnalogInput(pinId: string, voltage: number): void {
    const match = /^GP(26|27|28|29)$/.exec(pinId);
    if (!match || !this.rp2040) return;
    const channel = Number.parseInt(match[1], 10) - 26;
    const clamped = Math.max(0, Math.min(3.3, voltage));
    this.rp2040.adc.channelValues[channel] = clamped;
  }

  sendSerialBytes(bytes: Uint8Array, uartIndex = 0): void {
    const uart = this.rp2040?.uart[uartIndex];
    if (!uart) return;
    for (const b of bytes) {
      uart.feedByte(b & 0xff);
      this.uartRxBytes += 1;
    }
  }

  stepSlice(maxCycles: number): {
    cyclesDelta: number;
    instructionsDelta: number;
    halted: boolean;
  } {
    if (this.status !== 'running' || !this.rp2040 || !this.clock) {
      return { cyclesDelta: 0, instructionsDelta: 0, halted: true };
    }

    const rp = this.rp2040;
    const clock = this.clock;
    const cycleNanos = 1e9 / this.clockHz;
    const startCycles = rp.core.cycles;
    const targetCycles = startCycles + Math.max(1, maxCycles);
    let instructionsDelta = 0;

    try {
      while (rp.core.cycles < targetCycles && this.status === 'running') {
        if (this.watchdogCycleLimit > 0 && rp.core.cycles >= this.watchdogCycleLimit) {
          this.watchdogTripped = true;
          this.status = 'stopped';
          return {
            cyclesDelta: rp.core.cycles - startCycles,
            instructionsDelta,
            halted: true,
          };
        }

        if (rp.core.waiting) {
          const nextAlarm = clock.nanosToNextAlarm;
          if (!Number.isFinite(nextAlarm) || nextAlarm <= 0) {
            // Avoid infinite sleep if no timer alarm is armed
            const stepCycles = Math.min(256, targetCycles - rp.core.cycles);
            rp.core.cycles += stepCycles;
            clock.tick(stepCycles * cycleNanos);
          } else {
            const maxAdvanceNanos = (targetCycles - rp.core.cycles) * cycleNanos;
            const deltaNanos = Math.min(nextAlarm, maxAdvanceNanos);
            const advCycles = Math.max(1, Math.round(deltaNanos / cycleNanos));
            rp.core.cycles += advCycles;
            clock.tick(deltaNanos);
          }
        } else {
          const cycles = rp.core.executeInstruction();
          clock.tick(cycles * cycleNanos);
          instructionsDelta += 1;
          this.instructionsExecuted += 1;
        }
      }
    } catch (err) {
      this.status = 'runtime_error';
      this.lastError = err instanceof Error ? err.message : 'RP2040 execution fault.';
      this.callbacks.onRuntimeError?.(err instanceof Error ? err : new Error(this.lastError));
      return {
        cyclesDelta: rp.core.cycles - startCycles,
        instructionsDelta,
        halted: true,
      };
    }

    return {
      cyclesDelta: rp.core.cycles - startCycles,
      instructionsDelta,
      halted: this.status !== 'running',
    };
  }

  getState(): EmulatorRuntimeState {
    const gp25 = this.pinStates['GP25'];
    return {
      status: this.status,
      board: this.board,
      processorId: this.processorId,
      firmwareLoaded: this.firmwareLoaded,
      firmwareFileName: this.firmwareFileName,
      firmwareSha256: this.firmwareSha256,
      cyclesExecuted: this.rp2040?.core.cycles ?? 0,
      simulatedTimeMs: Number((((this.rp2040?.core.cycles ?? 0) / this.clockHz) * 1000).toFixed(3)),
      pins: { ...this.pinStates },
      peripherals: {},
      builtinLedHigh: Boolean(gp25?.digitalHigh),
      serialTxActive: this.uartTxBytes > 0,
      serialRxActive: this.uartRxBytes > 0,
      error: this.lastError,
    };
  }

  getDiagnostics(): EmulatorDiagnosticsSnapshot {
    const cycles = this.rp2040?.core.cycles ?? 0;
    return {
      status: this.status,
      board: this.board,
      architecture: 'rp2040',
      processorId: this.processorId,
      clockHz: this.clockHz,
      cyclesExecuted: cycles,
      instructionsExecuted: this.instructionsExecuted,
      simulatedTimeMs: Number(((cycles / this.clockHz) * 1000).toFixed(3)),
      pc: this.rp2040?.core.PC ?? 0,
      sp: this.rp2040?.core.SP ?? 0,
      sramUsedBytes: PICO_SRAM_BYTES,
      sramTotalBytes: PICO_SRAM_BYTES,
      flashUsedBytes: this.programBytesLoaded,
      flashTotalBytes: PICO_FLASH_BYTES,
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
        eeprom: false,
        wifiBle: false,
      },
    };
  }
}
