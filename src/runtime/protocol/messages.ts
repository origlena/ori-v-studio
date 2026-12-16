import type { CircuitComponentNode, CircuitWire, TargetBoard } from '@/types';
import type {
  EmulatorDiagnosticsSnapshot,
  EmulatorRuntimeState,
  FirmwareImage,
  FirmwareLoadResult,
  PeripheralAttachment,
  PinElectricalState,
} from '../core/types';
import type { CircuitEvaluationSnapshot } from '../circuit/circuit-runtime-bridge';

/**
 * Typed messages sent from Main UI Thread -> Runtime Web Worker
 */
export type WorkerCommandMessage =
  | {
      type: 'INIT';
      requestId: string;
      board: TargetBoard;
      processorId?: string;
      clockHz?: number;
      maxMemoryBytes?: number;
      watchdogCycleLimit?: number;
      throttleInstructionsPerSlice?: number;
    }
  | {
      type: 'LOAD_FIRMWARE';
      requestId: string;
      firmware: FirmwareImage;
    }
  | {
      type: 'SET_CIRCUIT';
      requestId: string;
      board: TargetBoard;
      nodes: CircuitComponentNode[];
      wires: CircuitWire[];
    }
  | {
      type: 'ATTACH_PERIPHERAL';
      requestId: string;
      peripheral: PeripheralAttachment;
    }
  | {
      type: 'DETACH_PERIPHERAL';
      requestId: string;
      instanceId: string;
    }
  | {
      type: 'START';
      requestId: string;
    }
  | {
      type: 'PAUSE';
      requestId: string;
    }
  | {
      type: 'RESUME';
      requestId: string;
    }
  | {
      type: 'RESET';
      requestId: string;
    }
  | {
      type: 'STOP';
      requestId: string;
    }
  | {
      type: 'DISPOSE';
      requestId: string;
    }
  | {
      type: 'SET_INPUT';
      instanceId: string;
      inputKey: string;
      value: number | boolean | string;
    }
  | {
      type: 'SERIAL_RX';
      bytes: Uint8Array;
      uartIndex?: number;
    }
  | {
      type: 'STEP_SLICE';
      requestId: string;
      maxCycles: number;
    }
  | {
      type: 'QUERY_STATE';
      requestId: string;
    };

/**
 * Typed messages sent from Runtime Web Worker -> Main UI Thread
 */
export type WorkerEventMessage =
  | {
      type: 'ACK';
      requestId: string;
      ok: boolean;
      error?: string;
      loadResult?: FirmwareLoadResult;
      state?: EmulatorRuntimeState;
      diagnostics?: EmulatorDiagnosticsSnapshot;
    }
  | {
      type: 'STATE_SNAPSHOT';
      state: EmulatorRuntimeState;
      diagnostics: EmulatorDiagnosticsSnapshot;
      circuit?: CircuitEvaluationSnapshot;
    }
  | {
      type: 'PIN_CHANGE';
      pin: PinElectricalState;
    }
  | {
      type: 'SERIAL_TX';
      bytes: Uint8Array;
      text: string;
      uartIndex: number;
    }
  | {
      type: 'ERROR';
      code: string;
      message: string;
      fatal: boolean;
    }
  | {
      type: 'WATCHDOG_TRIPPED';
      reason: string;
      cyclesExecuted: number;
    };
