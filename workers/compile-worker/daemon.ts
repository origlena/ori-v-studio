#!/usr/bin/env node
/**
 * ORI V STUDIO — Production Compiler Worker Fleet Daemon Entrypoint
 *
 * Consumes build jobs from the distributed Redis queue, spawns ephemeral hardened
 * `--network=none --read-only` compiler containers (or verified OS sandboxes),
 * verifies and persists artifacts to durable cloud storage, and reports health/metrics.
 */

import { CompilerWorkerDaemon } from '@/server/compiler/worker/compiler-worker-daemon';
import { logStructured } from '@/server/observability/logger';

async function main() {
  const daemon = new CompilerWorkerDaemon();

  const onSignal = async (signal: NodeJS.Signals) => {
    logStructured('info', 'worker.signal', `Received ${signal}; shutting down gracefully`, {
      service: 'oriv-compile-worker',
      workerId: daemon.workerId,
    });
    await daemon.shutdown(5_000);
    process.exit(0);
  };

  process.on('SIGTERM', () => {
    void onSignal('SIGTERM');
  });
  process.on('SIGINT', () => {
    void onSignal('SIGINT');
  });

  try {
    await daemon.start();
  } catch (err) {
    logStructured('error', 'worker.startup_failed', 'Compiler worker daemon failed to start', {
      service: 'oriv-compile-worker',
      workerId: daemon.workerId,
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }
}

void main();
