import type { BuildStreamEvent } from '@/features/compiler/types/compiler.types';
import { getSharedRedisQueueEngine } from '@/server/compiler/queue/redis-queue-engine';

const MAX_EVENTS_PER_BUILD = 500;
const MAX_TRACKED_BUILDS = 64;

type StreamSubscriber = (event: BuildStreamEvent) => void;

interface BuildStreamChannel {
  nextSeq: number;
  events: BuildStreamEvent[];
  subscribers: Set<StreamSubscriber>;
  updatedAt: number;
}

function isRedisQueueMode(env: Record<string, string | undefined> = process.env): boolean {
  const mode = env.ORIV_QUEUE_BACKEND?.trim().toLowerCase();
  return mode === 'redis' || mode === 'bullmq';
}

class BuildEventBus {
  private readonly channels = new Map<string, BuildStreamChannel>();

  private getOrCreateChannel(buildId: string): BuildStreamChannel {
    let channel = this.channels.get(buildId);
    if (!channel) {
      channel = {
        nextSeq: 1,
        events: [],
        subscribers: new Set(),
        updatedAt: Date.now(),
      };
      this.channels.set(buildId, channel);
      this.evictOldestIfNeeded();
    }
    return channel;
  }

  private evictOldestIfNeeded(): void {
    if (this.channels.size <= MAX_TRACKED_BUILDS) return;
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [id, ch] of this.channels.entries()) {
      if (ch.subscribers.size === 0 && ch.updatedAt < oldestTime) {
        oldestTime = ch.updatedAt;
        oldestKey = id;
      }
    }
    if (oldestKey) {
      this.channels.delete(oldestKey);
    }
  }

  publish(
    buildId: string,
    payload: Omit<BuildStreamEvent, 'seq' | 'buildId' | 'timestamp'>
  ): BuildStreamEvent {
    const channel = this.getOrCreateChannel(buildId);
    const event: BuildStreamEvent = {
      ...payload,
      seq: channel.nextSeq++,
      buildId,
      timestamp: new Date().toISOString(),
    };
    channel.updatedAt = Date.now();
    channel.events.push(event);
    if (channel.events.length > MAX_EVENTS_PER_BUILD) {
      channel.events.splice(0, channel.events.length - MAX_EVENTS_PER_BUILD);
    }

    for (const subscriber of channel.subscribers) {
      try {
        subscriber(event);
      } catch {
        // Isolate failing subscriber from other listeners
      }
    }
    return event;
  }

  async publishAsync(
    buildId: string,
    payload: Omit<BuildStreamEvent, 'seq' | 'buildId' | 'timestamp'>
  ): Promise<BuildStreamEvent> {
    if (isRedisQueueMode()) {
      return getSharedRedisQueueEngine().publishEvent(buildId, payload);
    }
    return this.publish(buildId, payload);
  }

  getEventsAfter(buildId: string, afterSeq = 0): BuildStreamEvent[] {
    const channel = this.channels.get(buildId);
    if (!channel) return [];
    if (afterSeq <= 0) return [...channel.events];
    return channel.events.filter((e) => e.seq > afterSeq);
  }

  async getEventsAfterAsync(buildId: string, afterSeq = 0): Promise<BuildStreamEvent[]> {
    if (isRedisQueueMode()) {
      return getSharedRedisQueueEngine().getEventsAfter(buildId, afterSeq);
    }
    return this.getEventsAfter(buildId, afterSeq);
  }

  subscribe(buildId: string, subscriber: StreamSubscriber): () => void {
    const channel = this.getOrCreateChannel(buildId);
    channel.subscribers.add(subscriber);
    return () => {
      const existing = this.channels.get(buildId);
      if (existing) {
        existing.subscribers.delete(subscriber);
      }
    };
  }

  async subscribeAsync(
    buildId: string,
    subscriber: StreamSubscriber
  ): Promise<() => Promise<void>> {
    if (isRedisQueueMode()) {
      return getSharedRedisQueueEngine().subscribeToBuildEvents(buildId, subscriber);
    }
    const unsub = this.subscribe(buildId, subscriber);
    return async () => {
      unsub();
    };
  }

  clearBuild(buildId: string): void {
    this.channels.delete(buildId);
  }

  resetForTesting(): void {
    this.channels.clear();
  }
}

declare global {
  var __ORIV_BUILD_EVENT_BUS__: BuildEventBus | undefined;
}

export function getBuildEventBus(): BuildEventBus {
  if (!globalThis.__ORIV_BUILD_EVENT_BUS__) {
    globalThis.__ORIV_BUILD_EVENT_BUS__ = new BuildEventBus();
  }
  return globalThis.__ORIV_BUILD_EVENT_BUS__;
}
