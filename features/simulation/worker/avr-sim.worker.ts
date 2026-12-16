/// <reference lib="webworker" />

import { AvrSimulationRunner } from '../engine/avr-runner';
import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from '../types/simulation.types';

let runner: AvrSimulationRunner | null = null;
let tickHandle: ReturnType<typeof setInterval> | null = null;
let isRunning = false;
let speedMultiplier = 1;

function emit(msg: WorkerOutboundMessage) {
  self.postMessage(msg);
}

function stopLoop() {
  if (tickHandle !== null) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
}

function startLoop() {
  stopLoop();
  isRunning = true;
  tickHandle = setInterval(() => {
    if (!runner || !isRunning) return;
    try {
      // 33ms slice (~30 FPS). Scales cleanly up to 500k cycles per frame without starving worker.
      const sliceCycles = Math.max(10_000, Math.min(480_000, Math.round(160_000 * speedMultiplier)));
      runner.stepCycles(sliceCycles);
      emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
    } catch (err) {
      isRunning = false;
      stopLoop();
      const message = err instanceof Error ? err.message : 'AVR execution error';
      emit({ type: 'error', message });
      emit({
        type: 'event',
        event: {
          id: `evt-${Date.now()}`,
          cycle: 0,
          virtualTimeMs: 0,
          level: 'error',
          source: 'worker',
          message,
        },
      });
    }
  }, 33);
}

self.addEventListener('message', (ev: MessageEvent<WorkerInboundMessage>) => {
  const msg = ev.data;
  try {
    switch (msg.type) {
      case 'load-and-start': {
        stopLoop();
        const nodes = JSON.parse(msg.circuitNodesJson);
        const wires = JSON.parse(msg.circuitWiresJson);
        speedMultiplier = msg.speedMultiplier;

        runner = new AvrSimulationRunner({
          board: msg.board,
          hexText: msg.hex,
          firmwareLabel: msg.firmwareLabel,
          firmwareSource: msg.firmwareSource,
          circuitNodes: Array.isArray(nodes) ? nodes : [],
          circuitWires: Array.isArray(wires) ? wires : [],
          overrides: msg.overrides,
          onSerialRx: (text, virtualTimeMs) => {
            emit({ type: 'serial-rx', text, virtualTimeMs });
          },
        });
        runner.setSpeedMultiplier(speedMultiplier);
        runner.setStatus('running');
        // Execute an immediate boot slice (~25k cycles) so pins & boot serial banners populate right away
        runner.stepCycles(25_000);
        emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
        emit({
          type: 'event',
          event: {
            id: `evt-start-${Date.now()}`,
            cycle: 25_000,
            virtualTimeMs: Number(((25_000 / 16_000_000) * 1000).toFixed(2)),
            level: 'info',
            source: 'cpu',
            message: `Started ${msg.firmwareLabel} (${msg.board}) at ${speedMultiplier}x speed.`,
          },
        });
        startLoop();
        break;
      }

      case 'pause': {
        isRunning = false;
        stopLoop();
        if (runner) {
          runner.setStatus('paused');
          emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
        }
        break;
      }

      case 'resume': {
        if (runner) {
          runner.setStatus('running');
          isRunning = true;
          emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
          startLoop();
        }
        break;
      }

      case 'stop': {
        isRunning = false;
        stopLoop();
        if (runner) {
          runner.setStatus('stopped');
          emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
        }
        break;
      }

      case 'reset': {
        if (runner) {
          runner.reset();
          if (isRunning) {
            runner.stepCycles(25_000);
          }
          emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
        }
        break;
      }

      case 'set-speed': {
        speedMultiplier = Math.max(0.1, Math.min(4, msg.speedMultiplier));
        runner?.setSpeedMultiplier(speedMultiplier);
        if (runner) {
          emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
        }
        break;
      }

      case 'update-overrides': {
        if (runner) {
          runner.updateOverrides(msg.overrides);
          if (!isRunning) {
            emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
          }
        }
        break;
      }

      case 'update-circuit': {
        if (runner) {
          const nodes = JSON.parse(msg.circuitNodesJson);
          const wires = JSON.parse(msg.circuitWiresJson);
          runner.updateCircuit(
            Array.isArray(nodes) ? nodes : [],
            Array.isArray(wires) ? wires : []
          );
          if (!isRunning) {
            emit({ type: 'snapshot', snapshot: runner.getSnapshot() });
          }
        }
        break;
      }

      case 'serial-tx': {
        if (runner && msg.text) {
          runner.sendSerialInput(msg.text);
        }
        break;
      }
    }
  } catch (err) {
    isRunning = false;
    stopLoop();
    const message = err instanceof Error ? err.message : 'Simulation worker error';
    emit({ type: 'error', message });
    emit({
      type: 'event',
      event: {
        id: `evt-err-${Date.now()}`,
        cycle: 0,
        virtualTimeMs: 0,
        level: 'error',
        source: 'worker',
        message,
      },
    });
  }
});
