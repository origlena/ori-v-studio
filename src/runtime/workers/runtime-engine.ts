import { TargetBoard, type CircuitComponentNode, type CircuitWire } from '@/types';
import { createEmulatorAdapterForBoard } from '../adapters';
import { CircuitRuntimeBridge, type CircuitEvaluationSnapshot } from '../circuit/circuit-runtime-bridge';
import type { EmulatorAdapter } from '../core/emulator-adapter';
import type { EmulatorDiagnosticsSnapshot, EmulatorRuntimeState } from '../core/types';
import type { WorkerCommandMessage, WorkerEventMessage } from '../protocol/messages';

const MAX_SERIAL_TX_BATCH = 512;

export interface RuntimeEngineOptions {
  emit: (event: WorkerEventMessage, transfer?: Transferable[]) => void;
  scheduleSlice?: (cb: () => void) => ReturnType<typeof setTimeout>;
  cancelSlice?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Self-contained runtime engine driving the active EmulatorAdapter, CircuitRuntimeBridge,
 * bounded execution slices, serial TX batching, and watchdog enforcement.
 * Runs inside the dedicated Web Worker in production and directly in Node tests.
 */
export class RuntimeEngine {
  private adapter: EmulatorAdapter | null = null;
  private circuitBridge = new CircuitRuntimeBridge();
  private emit: RuntimeEngineOptions['emit'];
  private scheduleSlice: NonNullable<RuntimeEngineOptions['scheduleSlice']>;
  private cancelSlice: NonNullable<RuntimeEngineOptions['cancelSlice']>;

  private sliceTimer: ReturnType<typeof setTimeout> | null = null;
  private isLoopActive = false;
  private sliceCyclesBudget = 64_000; // ~4ms @ 16MHz AVR per slice
  private lastSnapshotTime = 0;
  private serialTxBuffer: number[] = [];
  private currentBoard: TargetBoard = TargetBoard.CUSTOM_GENERIC;
  private lastCircuitSnapshot: CircuitEvaluationSnapshot | undefined;
  private sliceCount = 0;
  private sliceWindowStart = Date.now();
  private measuredSlicesPerSec = 0;

  constructor(options: RuntimeEngineOptions) {
    this.emit = options.emit;
    this.scheduleSlice = options.scheduleSlice ?? ((cb) => setTimeout(cb, 4));
    this.cancelSlice = options.cancelSlice ?? ((h) => clearTimeout(h));
  }

  private stopLoop(): void {
    this.isLoopActive = false;
    if (this.sliceTimer !== null) {
      this.cancelSlice(this.sliceTimer);
      this.sliceTimer = null;
    }
  }

  private flushSerialTx(): void {
    if (this.serialTxBuffer.length === 0) return;
    const batch = this.serialTxBuffer.splice(0, MAX_SERIAL_TX_BATCH);
    const bytes = new Uint8Array(batch);
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    this.emit(
      {
        type: 'SERIAL_TX',
        bytes,
        text,
        uartIndex: 0,
      },
      [bytes.buffer]
    );
  }

  private measureWorkerHeapBytes(): number {
    const perf = (globalThis as { performance?: { memory?: { usedJSHeapSize?: number } } }).performance;
    if (perf?.memory?.usedJSHeapSize) {
      return perf.memory.usedJSHeapSize;
    }
    if (typeof process !== 'undefined' && typeof process.memoryUsage === 'function') {
      return process.memoryUsage().heapUsed;
    }
    return 0;
  }

  private buildDiagnostics(): EmulatorDiagnosticsSnapshot {
    if (!this.adapter) {
      return {
        status: 'idle',
        board: this.currentBoard,
        architecture: 'unsupported',
        processorId: 'none',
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
        workerHeapBytes: this.measureWorkerHeapBytes(),
        slicesPerSecond: this.measuredSlicesPerSec,
        realTimeRatio: 0,
        uartTxBytes: 0,
        uartRxBytes: 0,
        watchdogTripped: false,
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
    const diag = this.adapter.getDiagnostics();
    diag.workerHeapBytes = this.measureWorkerHeapBytes();
    diag.slicesPerSecond = this.measuredSlicesPerSec;
    return diag;
  }

  private emitSnapshot(force = false): void {
    if (!this.adapter) return;
    const now = Date.now();
    if (!force && now - this.lastSnapshotTime < 50) return; // Cap UI updates at ~20 Hz
    this.lastSnapshotTime = now;

    this.lastCircuitSnapshot = this.circuitBridge.synchronize(this.adapter);
    const state = this.adapter.getState();
    const diag = this.buildDiagnostics();

    this.emit({
      type: 'STATE_SNAPSHOT',
      state,
      diagnostics: diag,
      circuit: this.lastCircuitSnapshot,
    });
  }

  private runNextSlice = (): void => {
    if (!this.isLoopActive || !this.adapter) return;

    const result = this.adapter.stepSlice(this.sliceCyclesBudget);
    this.sliceCount += 1;
    const now = Date.now();
    if (now - this.sliceWindowStart >= 1000) {
      this.measuredSlicesPerSec = Math.round(
        (this.sliceCount * 1000) / Math.max(1, now - this.sliceWindowStart)
      );
      this.sliceCount = 0;
      this.sliceWindowStart = now;
    }

    this.lastCircuitSnapshot = this.circuitBridge.synchronize(this.adapter);
    this.flushSerialTx();

    const diag = this.buildDiagnostics();
    if (diag.watchdogTripped) {
      this.stopLoop();
      this.emit({
        type: 'WATCHDOG_TRIPPED',
        reason: `Watchdog cycle limit (${diag.cyclesExecuted} cycles) reached.`,
        cyclesExecuted: diag.cyclesExecuted,
      });
      this.emitSnapshot(true);
      return;
    }

    if (result.halted) {
      this.stopLoop();
      this.emitSnapshot(true);
      return;
    }

    this.emitSnapshot(false);

    if (this.isLoopActive) {
      this.sliceTimer = this.scheduleSlice(this.runNextSlice);
    }
  };

  async handleCommand(cmd: WorkerCommandMessage): Promise<void> {
    try {
      switch (cmd.type) {
        case 'INIT': {
          this.stopLoop();
          this.adapter?.dispose();
          this.currentBoard = cmd.board;
          this.adapter = createEmulatorAdapterForBoard(cmd.board);
          this.sliceCyclesBudget =
            cmd.board === TargetBoard.RASPBERRY_PI_PICO
              ? cmd.throttleInstructionsPerSlice ?? 250_000
              : cmd.throttleInstructionsPerSlice ?? 64_000;

          await this.adapter.initialize(
            {
              board: cmd.board,
              processorId: cmd.processorId,
              clockHz: cmd.clockHz,
              maxMemoryBytes: cmd.maxMemoryBytes,
              watchdogCycleLimit: cmd.watchdogCycleLimit,
            },
            {
              onSerialByte: (byte) => {
                if (this.serialTxBuffer.length < 16_384) {
                  this.serialTxBuffer.push(byte);
                }
              },
              onPinChange: (pin) => {
                this.emit({ type: 'PIN_CHANGE', pin });
              },
              onRuntimeError: (err) => {
                this.emit({
                  type: 'ERROR',
                  code: 'EMULATOR_RUNTIME_ERROR',
                  message: err.message,
                  fatal: true,
                });
              },
            }
          );

          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: true,
            state: this.adapter.getState(),
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'LOAD_FIRMWARE': {
          if (!this.adapter) {
            this.emit({
              type: 'ACK',
              requestId: cmd.requestId,
              ok: false,
              error: 'Emulator not initialized.',
            });
            return;
          }
          this.stopLoop();
          this.serialTxBuffer.length = 0;
          this.circuitBridge.resetDynamicState();
          const loadResult = await this.adapter.loadFirmware(cmd.firmware);
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: loadResult.ok,
            error: loadResult.error,
            loadResult,
            state: this.adapter.getState(),
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'SET_CIRCUIT': {
          this.circuitBridge.setCircuit(cmd.board, cmd.nodes, cmd.wires);
          if (this.adapter) {
            this.lastCircuitSnapshot = this.circuitBridge.synchronize(this.adapter);
          }
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: true,
            state: this.adapter?.getState(),
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'ATTACH_PERIPHERAL': {
          this.adapter?.connectPeripheral(cmd.peripheral);
          this.emit({ type: 'ACK', requestId: cmd.requestId, ok: true });
          return;
        }

        case 'DETACH_PERIPHERAL': {
          this.adapter?.disconnectPeripheral(cmd.instanceId);
          this.emit({ type: 'ACK', requestId: cmd.requestId, ok: true });
          return;
        }

        case 'START': {
          if (!this.adapter) {
            this.emit({
              type: 'ACK',
              requestId: cmd.requestId,
              ok: false,
              error: 'Emulator not initialized.',
            });
            return;
          }
          this.adapter.start();
          const state = this.adapter.getState();
          if (state.status === 'running') {
            this.isLoopActive = true;
            this.sliceWindowStart = Date.now();
            this.sliceCount = 0;
            this.sliceTimer = this.scheduleSlice(this.runNextSlice);
          }
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: state.status === 'running',
            error: state.error,
            state,
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'PAUSE': {
          this.stopLoop();
          this.adapter?.pause();
          this.flushSerialTx();
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: true,
            state: this.adapter?.getState(),
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'RESUME': {
          if (!this.adapter) return;
          this.adapter.resume();
          const state = this.adapter.getState();
          if (state.status === 'running') {
            this.isLoopActive = true;
            this.sliceTimer = this.scheduleSlice(this.runNextSlice);
          }
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: state.status === 'running',
            state,
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'RESET': {
          const wasActive = this.isLoopActive;
          this.stopLoop();
          this.serialTxBuffer.length = 0;
          this.circuitBridge.resetDynamicState();
          this.adapter?.reset();
          if (this.adapter && wasActive && this.adapter.getState().status === 'running') {
            this.isLoopActive = true;
            this.sliceTimer = this.scheduleSlice(this.runNextSlice);
          }
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: true,
            state: this.adapter?.getState(),
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'STOP': {
          this.stopLoop();
          this.serialTxBuffer.length = 0;
          this.adapter?.stop();
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: true,
            state: this.adapter?.getState(),
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'DISPOSE': {
          this.stopLoop();
          this.serialTxBuffer.length = 0;
          this.adapter?.dispose();
          this.adapter = null;
          this.emit({ type: 'ACK', requestId: cmd.requestId, ok: true });
          return;
        }

        case 'SET_INPUT': {
          this.circuitBridge.setInput(cmd.instanceId, cmd.inputKey, cmd.value);
          if (this.adapter) {
            this.lastCircuitSnapshot = this.circuitBridge.synchronize(this.adapter);
            this.emitSnapshot(true);
          }
          return;
        }

        case 'SERIAL_RX': {
          this.adapter?.sendSerialBytes(cmd.bytes, cmd.uartIndex ?? 0);
          return;
        }

        case 'STEP_SLICE': {
          if (!this.adapter) {
            this.emit({
              type: 'ACK',
              requestId: cmd.requestId,
              ok: false,
              error: 'Emulator not initialized.',
            });
            return;
          }
          if (this.adapter.getState().status === 'ready') {
            this.adapter.start();
          }
          this.adapter.stepSlice(cmd.maxCycles);
          this.lastCircuitSnapshot = this.circuitBridge.synchronize(this.adapter);
          this.flushSerialTx();
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: true,
            state: this.adapter.getState(),
            diagnostics: this.buildDiagnostics(),
          });
          this.emitSnapshot(true);
          return;
        }

        case 'QUERY_STATE': {
          this.emit({
            type: 'ACK',
            requestId: cmd.requestId,
            ok: true,
            state: this.adapter?.getState(),
            diagnostics: this.buildDiagnostics(),
          });
          return;
        }
      }
    } catch (err) {
      this.stopLoop();
      const message = err instanceof Error ? err.message : 'Unexpected runtime worker error.';
      this.emit({
        type: 'ERROR',
        code: 'WORKER_COMMAND_ERROR',
        message,
        fatal: true,
      });
      if ('requestId' in cmd && typeof cmd.requestId === 'string') {
        this.emit({
          type: 'ACK',
          requestId: cmd.requestId,
          ok: false,
          error: message,
        });
      }
    }
  }

  getAdapterForTesting(): EmulatorAdapter | null {
    return this.adapter;
  }

  getLastCircuitSnapshot(): CircuitEvaluationSnapshot | undefined {
    return this.lastCircuitSnapshot;
  }
}
