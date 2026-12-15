import {
  ACTIVE_LIFECYCLE_STATES,
  TERMINAL_LIFECYCLE_STATES,
  isTerminalLifecycleState,
  legacyStatusToLifecycleState,
  lifecycleStateToLegacyStatus,
  mapBoardForFirestorePersistence,
  restoreBoardFromFirestoreRecord,
  type BuildJobRecord,
  type BuildJobStatus,
  type BuildLifecycleState,
} from '@/features/compiler/types/compiler.types';

export {
  ACTIVE_LIFECYCLE_STATES,
  TERMINAL_LIFECYCLE_STATES,
  isTerminalLifecycleState,
  legacyStatusToLifecycleState,
  lifecycleStateToLegacyStatus,
  mapBoardForFirestorePersistence,
  restoreBoardFromFirestoreRecord,
};

/**
 * Explicit canonical Phase 09 state machine transition table.
 */
const ALLOWED_TRANSITIONS: Record<BuildLifecycleState, ReadonlySet<BuildLifecycleState>> = {
  QUEUED: new Set([
    'PREPARING',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'RESOURCE_LIMIT_EXCEEDED',
  ]),
  PREPARING: new Set([
    'INSTALLING_DEPENDENCIES',
    'COMPILING',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'RESOURCE_LIMIT_EXCEEDED',
  ]),
  INSTALLING_DEPENDENCIES: new Set([
    'COMPILING',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'RESOURCE_LIMIT_EXCEEDED',
  ]),
  COMPILING: new Set([
    'LINKING',
    'PACKAGING',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'RESOURCE_LIMIT_EXCEEDED',
  ]),
  LINKING: new Set([
    'PACKAGING',
    'COMPLETED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'RESOURCE_LIMIT_EXCEEDED',
  ]),
  PACKAGING: new Set([
    'COMPLETED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
    'RESOURCE_LIMIT_EXCEEDED',
  ]),
  COMPLETED: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set(),
  TIMED_OUT: new Set(),
  RESOURCE_LIMIT_EXCEEDED: new Set(),
};

export function canTransitionLifecycleState(
  from: BuildLifecycleState,
  to: BuildLifecycleState
): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].has(to);
}

export function transitionBuildJobState(
  job: BuildJobRecord,
  nextState: BuildLifecycleState
): boolean {
  if (!canTransitionLifecycleState(job.lifecycleState, nextState)) {
    return false;
  }
  job.lifecycleState = nextState;
  job.status = lifecycleStateToLegacyStatus(nextState);
  return true;
}

/**
 * Formats a BuildJobRecord into the strict field allowlist enforced by the
 * deployed Firestore security rules (`firestore.rules` -> `isValidBuild`)
 * without mutating the full-fidelity server record.
 */
export function buildFirestoreCompatiblePayload(job: BuildJobRecord): {
  buildId: string;
  projectId: string;
  userId: string;
  boardId: string;
  fqbn: string;
  processorId: string;
  architecture: BuildJobRecord['architecture'];
  toolchainVersion: string;
  status: BuildJobStatus;
  duration: number;
  errorCount: number;
  warningCount: number;
  diagnostics: BuildJobRecord['diagnostics'];
  artifacts: BuildJobRecord['artifacts'];
  memoryUsage?: BuildJobRecord['memoryUsage'];
  libraries: BuildJobRecord['libraries'];
  failureReason?: string;
} {
  return {
    buildId: job.buildId,
    projectId: job.projectId.slice(0, 128),
    userId: job.userId,
    boardId: mapBoardForFirestorePersistence(job.board),
    fqbn: job.fqbn.slice(0, 120),
    processorId: job.processorId.slice(0, 64),
    architecture: job.architecture,
    toolchainVersion: job.toolchainVersion.slice(0, 160),
    status: lifecycleStateToLegacyStatus(job.lifecycleState),
    duration: Math.max(0, Math.min(600_000, Math.round(job.durationMs))),
    errorCount: job.errorCount,
    warningCount: job.warningCount,
    diagnostics: job.diagnostics.slice(0, 50),
    artifacts: job.artifacts.slice(0, 6),
    ...(job.memoryUsage ? { memoryUsage: job.memoryUsage } : {}),
    libraries: job.libraries.slice(0, 20),
    ...(job.failureReason ? { failureReason: job.failureReason.slice(0, 400) } : {}),
  };
}
