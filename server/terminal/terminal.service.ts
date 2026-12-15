import type { VfsContext } from '@/server/filesystem/types';
import { createProductionVfsAdapters } from '@/server/filesystem/firestore-adapter';
import { authorizeProjectVfsAccess } from '@/server/filesystem/permissions.service';
import type { ProjectsDataStore } from '@/server/projects/types';
import { createProductionProjectsStore } from '@/server/projects/firestore-adapter';
import {
  TERMINAL_LIMITS,
  type TerminalActor,
  type TerminalExecutionHistoryEntry,
  type TerminalExecutionRecord,
  type TerminalExecutionStatus,
  type TerminalIsolationCapabilities,
} from './types';
import {
  type ExecutionHistorySink,
  type ExecutionQueueCoordinator,
  type ExecutionResourceMonitor,
  TerminalExecutionError,
  TerminalExecutionManager,
} from './execution/execution-manager';
import {
  defaultTerminalExecutionRegistry,
  type TerminalExecutionRegistry,
} from './execution/execution-registry';
import {
  defaultTerminalProcessManager,
  type TerminalProcessManager,
} from './execution/process-manager';
import {
  defaultTerminalQueueManager,
} from './execution/queue-manager';
import {
  resolveDefaultIsolationProvider,
  type TerminalIsolationProvider,
} from './execution/isolation-provider';
import {
  defaultTerminalResourceMonitor,
} from './process/resource-monitor';
import {
  defaultTerminalOutputStreamService,
  type TerminalOutputStreamService,
} from './output-stream.service';
import {
  defaultTerminalStreamSessionManager,
  type TerminalStreamSessionManager,
} from './session-manager';
import { defaultTerminalHistoryService } from './history.service';

export interface TerminalHistoryReadStore {
  recordCompletedExecution(
    record: TerminalExecutionRecord,
    actor: TerminalActor,
    outputPreview: string,
    projectsStoreOverride?: ProjectsDataStore | null
  ): Promise<void>;
  listHistory(
    actor: TerminalActor,
    query: {
      projectId?: string;
      status?: TerminalExecutionStatus;
      limit?: number;
      cursor?: string;
    }
  ): TerminalExecutionHistoryEntry[];
}

export interface TerminalServiceDependencies {
  projectsStore?: ProjectsDataStore | null;
  vfsContext?: VfsContext | null;
  isolationProvider?: TerminalIsolationProvider;
  registry?: TerminalExecutionRegistry;
  processManager?: TerminalProcessManager;
  queueCoordinator?: ExecutionQueueCoordinator;
  resourceMonitor?: ExecutionResourceMonitor;
  outputStream?: TerminalOutputStreamService;
  sessionManager?: TerminalStreamSessionManager;
  historyStore?: TerminalHistoryReadStore;
  baseTempDir?: string;
  killGraceMs?: number;
  nowMs?: () => number;
}

export function createTerminalExecutionManager(
  deps: TerminalServiceDependencies
): TerminalExecutionManager | null {
  const projectsStore =
    deps.projectsStore !== undefined
      ? deps.projectsStore
      : createProductionProjectsStore();
  const vfsContext =
    deps.vfsContext !== undefined ? deps.vfsContext : createProductionVfsAdapters();

  if (!projectsStore || !vfsContext) {
    return null;
  }

  const rawHistoryStore = deps.historyStore ?? defaultTerminalHistoryService;
  const historySink: ExecutionHistorySink = {
    recordCompletedExecution: (record, actor, outputPreview) =>
      rawHistoryStore.recordCompletedExecution(record, actor, outputPreview, projectsStore),
  };

  return new TerminalExecutionManager({
    projectsStore,
    vfsStore: vfsContext.vfsStore,
    storage: vfsContext.storage,
    isolationProvider: deps.isolationProvider ?? resolveDefaultIsolationProvider(),
    registry: deps.registry ?? defaultTerminalExecutionRegistry,
    processManager: deps.processManager ?? defaultTerminalProcessManager,
    queueCoordinator: deps.queueCoordinator ?? defaultTerminalQueueManager,
    resourceMonitor: deps.resourceMonitor ?? defaultTerminalResourceMonitor,
    streamSink: deps.outputStream ?? defaultTerminalOutputStreamService,
    historySink,
    baseTempDir: deps.baseTempDir,
    killGraceMs: deps.killGraceMs,
    nowMs: deps.nowMs,
  });
}

export function toSanitizedHistoryEntry(
  record: TerminalExecutionRecord,
  outputPreview = ''
): TerminalExecutionHistoryEntry {
  return {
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
    outputPreview: outputPreview.slice(0, TERMINAL_LIMITS.MAX_HISTORY_OUTPUT_PREVIEW_BYTES),
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
  };
}

export async function listAuthorizedTerminalHistory(input: {
  actor: TerminalActor;
  projectsStore: ProjectsDataStore;
  query: {
    projectId?: string;
    status?: TerminalExecutionStatus;
    limit?: number;
  };
  registry?: TerminalExecutionRegistry;
  historyStore?: TerminalHistoryReadStore;
  isolationProvider?: TerminalIsolationProvider;
}): Promise<{
  capabilities: TerminalIsolationCapabilities;
  items: TerminalExecutionHistoryEntry[];
  limit: number;
}> {
  if (input.query.projectId) {
    const access = await authorizeProjectVfsAccess(
      input.projectsStore,
      input.actor,
      input.query.projectId,
      'READ'
    );
    if (!access.ok) {
      throw new TerminalExecutionError(
        access.status,
        access.status === 403 ? 'TERMINAL_EXECUTION_FORBIDDEN' : access.code,
        access.error
      );
    }
  }

  const limit = Math.min(
    Math.max(input.query.limit ?? TERMINAL_LIMITS.DEFAULT_HISTORY_LIMIT, 1),
    TERMINAL_LIMITS.MAX_HISTORY_QUERY_LIMIT
  );

  const provider = input.isolationProvider ?? resolveDefaultIsolationProvider();
  const capabilities = await provider.probeCapabilities();

  const historyStore = input.historyStore ?? defaultTerminalHistoryService;
  const historyItems = historyStore.listHistory(input.actor, {
    projectId: input.query.projectId,
    status: input.query.status,
    limit,
  });

  if (historyItems.length > 0) {
    return { capabilities, items: historyItems, limit };
  }

  const registry = input.registry ?? defaultTerminalExecutionRegistry;
  const records = registry
    .listForUser(input.actor.uid, {
      projectId: input.query.projectId,
      status: input.query.status,
    })
    .slice(0, limit);

  return {
    capabilities,
    items: records.map((r) => toSanitizedHistoryEntry(r)),
    limit,
  };
}

export function getDefaultTerminalInfrastructure() {
  return {
    registry: defaultTerminalExecutionRegistry,
    processManager: defaultTerminalProcessManager,
    queueManager: defaultTerminalQueueManager,
    resourceMonitor: defaultTerminalResourceMonitor,
    outputStream: defaultTerminalOutputStreamService,
    sessionManager: defaultTerminalStreamSessionManager,
  };
}
