import type { CircuitComponentNode, CircuitWire, TargetBoard } from '@/types';
import type { CircuitEvaluationSnapshot } from '../circuit/circuit-runtime-bridge';
import type {
  EmulatorDiagnosticsSnapshot,
  EmulatorRuntimeState,
  FirmwareImage,
  FirmwareLoadResult,
  PinElectricalState,
} from '../core/types';
import type { WorkerCommandMessage, WorkerEventMessage } from '../protocol/messages';

export interface RuntimeControllerListeners {
  onSnapshot?: (
    state: EmulatorRuntimeState,
    diagnostics: EmulatorDiagnosticsSnapshot,
    circuit?: CircuitEvaluationSnapshot
  ) => void;
  onPinChange?: (pin: PinElectricalState) => void;
  onSerialTx?: (text: string, bytes: Uint8Array, uartIndex: number) => void;
  onError?: (code: string, message: string, fatal: boolean) => void;
  onWatchdog?: (reason: string, cyclesExecuted: number) => void;
  onWorkerCrash?: (reason: string) => void;
}

interface PendingAck {
  resolve: (event: Extract<WorkerEventMessage, { type: 'ACK' }>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const COMMAND_TIMEOUT_MS = 10_000;

/**
 * Browser-side controller managing the dedicated hardware simulation Web Worker.
 * Enforces bounded command queues, timeouts, deterministic cleanup on tab close / project switch,
 * and automatic worker termination + crash recovery.
 */
export class BrowserRuntimeController {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingAck>();
  private listeners: RuntimeControllerListeners;
  private requestCounter = 0;
  private disposed = false;
  private unloadHandler: (() => void) | null = null;

  constructor(listeners: RuntimeControllerListeners = {}) {
    this.listeners = listeners;
    if (typeof window !== 'undefined') {
      this.unloadHandler = () => {
        this.terminateImmediately();
      };
      window.addEventListener('beforeunload', this.unloadHandler);
      window.addEventListener('pagehide', this.unloadHandler);
    }
  }

  setListeners(listeners: RuntimeControllerListeners): void {
    this.listeners = listeners;
  }

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error('BrowserRuntimeController has been disposed.');
    }
    if (this.worker) return this.worker;
    if (typeof Worker === 'undefined') {
      throw new Error('Web Workers are unavailable in this environment.');
    }

    const worker = new Worker(new URL('../workers/runtime.worker.ts', import.meta.url), {
      type: 'module',
      name: 'oriv-hardware-runtime',
    });

    worker.onmessage = (event: MessageEvent<WorkerEventMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'ACK') {
        const entry = this.pending.get(msg.requestId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(msg.requestId);
          entry.resolve(msg);
        }
        return;
      }

      if (msg.type === 'STATE_SNAPSHOT') {
        this.listeners.onSnapshot?.(msg.state, msg.diagnostics, msg.circuit);
        return;
      }

      if (msg.type === 'PIN_CHANGE') {
        this.listeners.onPinChange?.(msg.pin);
        return;
      }

      if (msg.type === 'SERIAL_TX') {
        this.listeners.onSerialTx?.(msg.text, msg.bytes, msg.uartIndex);
        return;
      }

      if (msg.type === 'WATCHDOG_TRIPPED') {
        this.listeners.onWatchdog?.(msg.reason, msg.cyclesExecuted);
        return;
      }

      if (msg.type === 'ERROR') {
        this.listeners.onError?.(msg.code, msg.message, msg.fatal);
      }
    };

    worker.onerror = (err) => {
      const message = err.message || 'Hardware runtime Web Worker crashed unexpectedly.';
      this.rejectAllPending(new Error(message));
      this.terminateWorkerInstance();
      this.listeners.onWorkerCrash?.(message);
    };

    this.worker = worker;
    return worker;
  }

  private nextRequestId(): string {
    this.requestCounter += 1;
    return `rt_${Date.now().toString(36)}_${this.requestCounter}`;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private sendCommand(
    cmd: WorkerCommandMessage,
    transfer?: Transferable[]
  ): Promise<Extract<WorkerEventMessage, { type: 'ACK' }>> {
    const worker = this.ensureWorker();
    const requestId = 'requestId' in cmd ? cmd.requestId : this.nextRequestId();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Runtime worker command "${cmd.type}" timed out after ${COMMAND_TIMEOUT_MS}ms.`));
      }, COMMAND_TIMEOUT_MS);

      this.pending.set(requestId, { resolve, reject, timer });
      if (transfer && transfer.length > 0) {
        worker.postMessage(cmd, transfer);
      } else {
        worker.postMessage(cmd);
      }
    });
  }

  async initializeBoard(params: {
    board: TargetBoard;
    processorId?: string;
    clockHz?: number;
    watchdogCycleLimit?: number;
  }): Promise<Extract<WorkerEventMessage, { type: 'ACK' }>> {
    return this.sendCommand({
      type: 'INIT',
      requestId: this.nextRequestId(),
      board: params.board,
      processorId: params.processorId,
      clockHz: params.clockHz,
      watchdogCycleLimit: params.watchdogCycleLimit,
    });
  }

  async loadFirmware(firmware: FirmwareImage): Promise<FirmwareLoadResult> {
    // Clone data so transferable ownership never detaches caller's cached copy
    const copy = new Uint8Array(firmware.data);
    const ack = await this.sendCommand(
      {
        type: 'LOAD_FIRMWARE',
        requestId: this.nextRequestId(),
        firmware: {
          ...firmware,
          data: copy,
        },
      },
      [copy.buffer]
    );

    if (ack.loadResult) return ack.loadResult;
    return {
      ok: ack.ok,
      format: firmware.format,
      programBytesLoaded: 0,
      flashCapacityBytes: 0,
      warnings: [],
      error: ack.error,
    };
  }

  async setCircuit(board: TargetBoard, nodes: CircuitComponentNode[], wires: CircuitWire[]): Promise<void> {
    await this.sendCommand({
      type: 'SET_CIRCUIT',
      requestId: this.nextRequestId(),
      board,
      nodes,
      wires,
    });
  }

  async start(): Promise<Extract<WorkerEventMessage, { type: 'ACK' }>> {
    return this.sendCommand({ type: 'START', requestId: this.nextRequestId() });
  }

  async pause(): Promise<Extract<WorkerEventMessage, { type: 'ACK' }>> {
    return this.sendCommand({ type: 'PAUSE', requestId: this.nextRequestId() });
  }

  async resume(): Promise<Extract<WorkerEventMessage, { type: 'ACK' }>> {
    return this.sendCommand({ type: 'RESUME', requestId: this.nextRequestId() });
  }

  async reset(): Promise<Extract<WorkerEventMessage, { type: 'ACK' }>> {
    return this.sendCommand({ type: 'RESET', requestId: this.nextRequestId() });
  }

  async stop(): Promise<Extract<WorkerEventMessage, { type: 'ACK' }>> {
    return this.sendCommand({ type: 'STOP', requestId: this.nextRequestId() });
  }

  setInput(instanceId: string, inputKey: string, value: boolean | number | string): void {
    if (!this.worker || this.disposed) return;
    this.worker.postMessage({
      type: 'SET_INPUT',
      instanceId,
      inputKey,
      value,
    } satisfies WorkerCommandMessage);
  }

  sendSerialText(text: string, uartIndex = 0): void {
    if (!this.worker || this.disposed) return;
    const bytes = new TextEncoder().encode(text);
    this.worker.postMessage(
      {
        type: 'SERIAL_RX',
        bytes,
        uartIndex,
      } satisfies WorkerCommandMessage,
      [bytes.buffer]
    );
  }

  private terminateWorkerInstance(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  terminateImmediately(): void {
    this.rejectAllPending(new Error('Runtime worker terminated.'));
    this.terminateWorkerInstance();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof window !== 'undefined' && this.unloadHandler) {
      window.removeEventListener('beforeunload', this.unloadHandler);
      window.removeEventListener('pagehide', this.unloadHandler);
    }
    try {
      if (this.worker) {
        await Promise.race([
          this.sendCommand({ type: 'DISPOSE', requestId: this.nextRequestId() }),
          new Promise((r) => setTimeout(r, 250)),
        ]);
      }
    } catch {
      // Ignore during teardown
    } finally {
      this.terminateImmediately();
    }
  }
}
