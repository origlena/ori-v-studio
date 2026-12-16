/// <reference lib="webworker" />
import { RuntimeEngine } from './runtime-engine';
import type { WorkerCommandMessage, WorkerEventMessage } from '../protocol/messages';

const MAX_PENDING_MESSAGES = 128;
const commandQueue: WorkerCommandMessage[] = [];
let processing = false;

const engine = new RuntimeEngine({
  emit: (event: WorkerEventMessage, transfer?: Transferable[]) => {
    if (transfer && transfer.length > 0) {
      self.postMessage(event, transfer);
    } else {
      self.postMessage(event);
    }
  },
});

async function drainCommands(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    while (commandQueue.length > 0) {
      const next = commandQueue.shift();
      if (next) {
        await engine.handleCommand(next);
      }
    }
  } finally {
    processing = false;
  }
}

self.onmessage = (event: MessageEvent<WorkerCommandMessage>) => {
  const cmd = event.data;
  if (!cmd || typeof cmd.type !== 'string') return;

  // Bounded queue protection against UI message flooding
  if (commandQueue.length >= MAX_PENDING_MESSAGES) {
    if (cmd.type === 'SET_INPUT') {
      // Drop stale input events when saturated
      return;
    }
    commandQueue.shift();
  }

  commandQueue.push(cmd);
  void drainCommands();
};
