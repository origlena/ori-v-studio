import type {
  PaginatedResponse,
  SystemRole,
  UserActivityEventType,
  UserActivityRecord,
  UserActivitySummary,
  UsersDataStore,
} from './types';
import { sanitizeActivityMetadata } from './validation';

export interface RecordActivityInput {
  eventType: UserActivityEventType;
  actorUid: string;
  targetUid: string;
  actorRole: SystemRole;
  metadata?: Record<string, unknown>;
}

/**
 * Records an immutable server-side audit/activity event with strict sensitive-field scrubbing.
 */
export async function recordUserActivity(
  store: UsersDataStore,
  input: RecordActivityInput
): Promise<UserActivityRecord> {
  const safeMetadata = sanitizeActivityMetadata(input.metadata);
  return store.appendActivity({
    eventType: input.eventType,
    actorUid: input.actorUid,
    targetUid: input.targetUid,
    actorRole: input.actorRole,
    metadata: safeMetadata,
  });
}

export async function listUserActivity(
  store: UsersDataStore,
  input: {
    targetUid: string;
    limit: number;
    cursor?: string;
    eventType?: UserActivityEventType;
  }
): Promise<PaginatedResponse<UserActivityRecord>> {
  const boundedLimit = Math.max(1, Math.min(50, Math.floor(input.limit)));
  return store.listActivity({
    targetUid: input.targetUid,
    limit: boundedLimit,
    cursor: input.cursor,
    eventType: input.eventType,
  });
}

export async function getUserActivitySummary(
  store: UsersDataStore,
  targetUid: string
): Promise<UserActivitySummary> {
  const page = await store.listActivity({
    targetUid,
    limit: 10,
  });
  const latest = page.items[0] ?? null;

  return {
    totalRecordedInWindow: page.items.length,
    lastActivityAt: latest?.createdAt ?? null,
    lastEventType: latest?.eventType ?? null,
    recentEvents: page.items,
  };
}
