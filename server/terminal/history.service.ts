import crypto from 'node:crypto';
import type { ProjectsDataStore } from '@/server/projects/types';
import {
  TERMINAL_LIMITS,
  type TerminalActor,
  type TerminalExecutionHistoryEntry,
  type TerminalExecutionRecord,
  type TerminalExecutionStatus,
} from './types';
import type { TerminalHistoryReadStore } from './terminal.service';

const SECRET_SCRUB_PATTERNS: readonly { regex: RegExp; replacement: string }[] = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    regex: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: 'Bearer [REDACTED_TOKEN]',
  },
  {
    regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    regex: /\b(?:FIREBASE|GEMINI|GOOGLE|AWS|STRIPE|OAUTH|DATABASE|SERVICE_ACCOUNT|API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*=([^\s\r\n]+)/gi,
    replacement: '[REDACTED_ENV_VALUE]',
  },
];

export function sanitizeTerminalOutputPreview(
  rawText: string,
  maxBytes: number = TERMINAL_LIMITS.MAX_HISTORY_OUTPUT_PREVIEW_BYTES
): string {
  if (!rawText) return '';
  let scrubbed = rawText.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  for (const rule of SECRET_SCRUB_PATTERNS) {
    scrubbed = scrubbed.replace(rule.regex, rule.replacement);
  }
  const buf = Buffer.from(scrubbed, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return scrubbed;
  }
  let sliced = buf.subarray(0, maxBytes).toString('utf8');
  while (sliced.endsWith('\uFFFD') && sliced.length > 0) {
    sliced = sliced.slice(0, -1);
  }
  return `${sliced}\n...[preview truncated]`;
}

export interface TerminalHistoryServiceOptions {
  maxEntriesPerUser?: number;
  maxTotalUsers?: number;
  maxOutputPreviewBytes?: number;
  projectsStore?: ProjectsDataStore | null;
}

export class TerminalHistoryService implements TerminalHistoryReadStore {
  private readonly maxEntriesPerUser: number;
  private readonly maxTotalUsers: number;
  private readonly maxOutputPreviewBytes: number;
  private readonly defaultProjectsStore?: ProjectsDataStore | null;
  private readonly historyByUser = new Map<string, TerminalExecutionHistoryEntry[]>();

  constructor(options: TerminalHistoryServiceOptions = {}) {
    this.maxEntriesPerUser = Math.max(
      1,
      options.maxEntriesPerUser ?? TERMINAL_LIMITS.MAX_IN_MEMORY_HISTORY_PER_USER
    );
    this.maxTotalUsers = Math.max(10, options.maxTotalUsers ?? 500);
    this.maxOutputPreviewBytes = Math.max(
      128,
      options.maxOutputPreviewBytes ?? TERMINAL_LIMITS.MAX_HISTORY_OUTPUT_PREVIEW_BYTES
    );
    this.defaultProjectsStore = options.projectsStore;
  }

  async recordCompletedExecution(
    record: TerminalExecutionRecord,
    actor: TerminalActor,
    outputPreview: string,
    projectsStoreOverride?: ProjectsDataStore | null
  ): Promise<void> {
    const sanitizedPreview = sanitizeTerminalOutputPreview(
      outputPreview,
      this.maxOutputPreviewBytes
    );

    const entry: TerminalExecutionHistoryEntry = {
      executionId: record.executionId,
      projectId: record.projectId,
      workspaceId: record.workspaceId,
      userId: record.userId,
      commandId: record.command.commandId,
      displayCommand: record.command.displayCommand,
      cwd: record.cwd,
      status: record.status,
      exitCode: record.exitCode,
      failureCode: record.failureCode,
      durationMs: record.durationMs,
      outputBytes: record.outputBytes,
      outputTruncated: record.outputTruncated,
      outputPreview: sanitizedPreview,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
    };

    const existingList = this.historyByUser.get(record.userId) ?? [];
    const deduped = existingList.filter((item) => item.executionId !== entry.executionId);
    const updated = [entry, ...deduped].slice(0, this.maxEntriesPerUser);

    if (!this.historyByUser.has(record.userId) && this.historyByUser.size >= this.maxTotalUsers) {
      const oldestUser = this.historyByUser.keys().next().value as string | undefined;
      if (oldestUser) {
        this.historyByUser.delete(oldestUser);
      }
    }
    this.historyByUser.set(record.userId, updated);

    // Record compact sanitized summary into existing projectActivity collection (zero new Firestore collections)
    const store =
      projectsStoreOverride !== undefined ? projectsStoreOverride : this.defaultProjectsStore;
    if (store) {
      const projectDoc = await store.getProjectById(record.projectId).catch(() => null);
      if (projectDoc) {
        await store
          .recordProjectActivity({
            activityId: `act_term_${crypto.randomBytes(8).toString('hex')}`,
            projectId: record.projectId,
            ownerUid: projectDoc.ownerUid,
            actorUid: actor.uid,
            actorRole: actor.systemRole,
            eventType: 'TERMINAL_EXECUTION_FINISHED',
            metadata: {
              executionId: record.executionId,
              commandId: record.command.commandId,
              status: record.status,
              exitCode: record.exitCode,
              durationMs: record.durationMs,
              outputBytes: record.outputBytes,
              outputTruncated: record.outputTruncated,
              isolationLevel: record.isolation.isolationLevel,
            },
            createdAt: record.completedAt ?? new Date().toISOString(),
          })
          .catch(() => undefined);
      }
    }
  }

  listHistory(
    actor: TerminalActor,
    query: {
      projectId?: string;
      status?: TerminalExecutionStatus;
      limit?: number;
      cursor?: string;
    }
  ): TerminalExecutionHistoryEntry[] {
    const entries = this.historyByUser.get(actor.uid) ?? [];
    const limit = Math.min(
      Math.max(query.limit ?? TERMINAL_LIMITS.DEFAULT_HISTORY_LIMIT, 1),
      TERMINAL_LIMITS.MAX_HISTORY_QUERY_LIMIT
    );

    const filtered = entries.filter((entry) => {
      if (entry.userId !== actor.uid) return false;
      if (query.projectId && entry.projectId !== query.projectId) return false;
      if (query.status && entry.status !== query.status) return false;
      return true;
    });

    let startIndex = 0;
    if (query.cursor) {
      const idx = filtered.findIndex((item) => item.executionId === query.cursor);
      if (idx >= 0) startIndex = idx + 1;
    }

    return filtered
      .slice(startIndex, startIndex + limit)
      .map((item) => ({ ...item }));
  }

  getEntryCountForUser(userId: string): number {
    return this.historyByUser.get(userId)?.length ?? 0;
  }

  clear(): void {
    this.historyByUser.clear();
  }
}

export const defaultTerminalHistoryService = new TerminalHistoryService();
