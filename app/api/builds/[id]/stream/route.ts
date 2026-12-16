import { NextRequest, NextResponse } from 'next/server';
import type { BuildStreamEvent } from '@/features/compiler/types/compiler.types';
import { resolveBuildCallerStrict } from '@/server/compiler/build-auth';
import { getBuildJobById } from '@/server/compiler/build-queue';
import { getBuildEventBus } from '@/server/compiler/core/event-bus';
import { isTerminalLifecycleState } from '@/server/compiler/core/lifecycle';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SSE_HEARTBEAT_MS = 15_000;
const SSE_MAX_DURATION_MS = 95_000;

function formatSseFrame(event: BuildStreamEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function parseAfterSeq(req: NextRequest): number {
  const lastEventId = req.headers.get('last-event-id');
  const queryAfter = req.nextUrl.searchParams.get('afterSeq');
  const raw = queryAfter ?? lastEventId;
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * GET /api/builds/[id]/stream
 * Server-Sent Events (SSE) stream for live firmware build output, 11-state lifecycle updates,
 * real-time diagnostics, and artifact notifications.
 *
 * Supports:
 * - `afterSeq` query parameter and `Last-Event-ID` header for gap-free reconnection
 * - Monotonic sequence IDs from bounded BuildEventBus ring buffer
 * - Immediate snapshot replay + clean disconnect on terminal states
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await resolveBuildCallerStrict(req, { allowQueryDemoToken: true });
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error, code: auth.code },
      { status: auth.status, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  const { id } = await context.params;
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(id)) {
    return NextResponse.json(
      { error: 'Invalid build ID.', code: 'INVALID_BUILD_ID' },
      { status: 400, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  const job = await getBuildJobById(id);
  if (!job) {
    return NextResponse.json(
      { error: 'Build job not found.', code: 'NOT_FOUND' },
      { status: 404, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  if (job.userId !== auth.caller.uid) {
    return NextResponse.json(
      { error: 'Forbidden: you do not own this build job.', code: 'FORBIDDEN' },
      { status: 403, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  const afterSeq = parseAfterSeq(req);
  const encoder = new TextEncoder();
  const bus = getBuildEventBus();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let unsubscribe: (() => Promise<void>) | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let maxDurationTimer: ReturnType<typeof setTimeout> | null = null;

      const closeStream = () => {
        if (closed) return;
        closed = true;
        if (unsubscribe) {
          void unsubscribe().catch(() => {});
          unsubscribe = null;
        }
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (maxDurationTimer) {
          clearTimeout(maxDurationTimer);
          maxDurationTimer = null;
        }
        try {
          controller.close();
        } catch {
          // Stream already closed by client
        }
      };

      const sendFrame = (frame: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          closeStream();
        }
      };

      let lastSentSeq = afterSeq;

      // Subscribe before replaying buffered events so no events are missed between replay and live stream
      const queuedLive: BuildStreamEvent[] = [];
      let replaying = true;

      try {
        unsubscribe = await bus.subscribeAsync(id, (event) => {
          if (closed) return;
          if (replaying) {
            queuedLive.push(event);
            return;
          }
          if (event.seq <= lastSentSeq) return;
          lastSentSeq = event.seq;
          sendFrame(formatSseFrame(event));
          if (event.type === 'done') {
            closeStream();
          }
        });

        // Replay missed events strictly after `afterSeq`
        const historical = await bus.getEventsAfterAsync(id, afterSeq);
        let sawDone = false;
        for (const evt of historical) {
          if (evt.seq <= lastSentSeq) continue;
          lastSentSeq = evt.seq;
          sendFrame(formatSseFrame(evt));
          if (evt.type === 'done') {
            sawDone = true;
          }
        }

        // Flush any events emitted during replay
        replaying = false;
        for (const evt of queuedLive) {
          if (evt.seq <= lastSentSeq) continue;
          lastSentSeq = evt.seq;
          sendFrame(formatSseFrame(evt));
          if (evt.type === 'done') {
            sawDone = true;
          }
        }

        // If the build is already terminal and no `done` event remained in the ring buffer (e.g. restored from disk),
        // emit a synthetic terminal snapshot event and close cleanly.
        if (sawDone) {
          closeStream();
          return;
        }

        const latestJob = (await getBuildJobById(id)) ?? job;
        if (isTerminalLifecycleState(latestJob.lifecycleState)) {
          const terminalEvent: BuildStreamEvent = {
            seq: lastSentSeq + 1,
            buildId: latestJob.buildId,
            timestamp: latestJob.completedAt ?? new Date().toISOString(),
            type: 'done',
            lifecycleState: latestJob.lifecycleState,
            status: latestJob.status,
            build: latestJob,
          };
          sendFrame(formatSseFrame(terminalEvent));
          closeStream();
          return;
        }

        heartbeatTimer = setInterval(() => {
          sendFrame(`: heartbeat ${Date.now()}\n\n`);
        }, SSE_HEARTBEAT_MS);
        heartbeatTimer.unref?.();

        maxDurationTimer = setTimeout(() => {
          closeStream();
        }, SSE_MAX_DURATION_MS);
        maxDurationTimer.unref?.();

        if (req.signal.aborted) {
          closeStream();
        } else {
          req.signal.addEventListener('abort', closeStream, { once: true });
        }
      } catch {
        closeStream();
      }
    },
  });

  return new NextResponse(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-cache, no-store, must-revalidate',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
