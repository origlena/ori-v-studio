/**
 * Phase 07 Workstream A — Single-Instance Deployment Guardrail.
 *
 * Enforces the strict architectural boundary for `EditorBufferManager`
 * (`defaultEditorBufferManager`), which holds active text buffers and undo/redo
 * stacks in process-local Node.js memory.
 *
 * Multi-instance horizontal scaling, clustered worker processes, and unpinned
 * serverless autoscaling are explicitly unsupported until Phase 08+ migrates
 * buffers to either a shared atomic buffer store or a dedicated editor worker.
 */

export type EditorDeploymentMode =
  | 'single-instance'
  | 'multi-instance'
  | 'serverless'
  | 'unsupported';

export interface EditorDeploymentReadinessReport {
  ready: boolean;
  topologySupported: boolean;
  mode: EditorDeploymentMode;
  processLocalBufferActive: true;
  configuredReplicas: number | null;
  detectedMultiInstanceSignals: string[];
  detectedServerlessSignals: string[];
  errors: string[];
  warnings: string[];
  migrationPaths: readonly ['shared-buffer-store', 'dedicated-editor-worker'];
  checkedAt: string;
}

export class UnsupportedEditorTopologyError extends Error {
  readonly code = 'EDITOR_TOPOLOGY_UNSUPPORTED';
  readonly status = 503 as const;
  readonly report: EditorDeploymentReadinessReport;

  constructor(report: EditorDeploymentReadinessReport) {
    super(
      report.errors[0] ??
        'Editor backend deployment topology is incompatible with process-local EditorBufferManager.'
    );
    this.name = 'UnsupportedEditorTopologyError';
    this.report = report;
  }
}

const REPLICA_COUNT_ENV_KEYS = [
  'ORIV_SERVER_REPLICAS',
  'REPLICA_COUNT',
  'WEB_CONCURRENCY',
  'MIN_INSTANCES',
  'MAX_INSTANCES',
  'CLOUD_RUN_MIN_INSTANCES',
  'CLOUD_RUN_MAX_INSTANCES',
] as const;

const SERVERLESS_MARKER_KEYS = [
  'K_SERVICE',
  'CLOUD_RUN_JOB',
  'VERCEL',
  'AWS_LAMBDA_FUNCTION_NAME',
  'FUNCTIONS_TARGET',
  'FUNCTION_NAME',
] as const;

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function evaluateEditorDeploymentReadiness(
  env: Record<string, string | undefined> = process.env,
  options?: {
    requireFirebaseAdmin?: boolean;
    nowIso?: string;
  }
): EditorDeploymentReadinessReport {
  const checkedAt = options?.nowIso ?? new Date().toISOString();
  const errors: string[] = [];
  const warnings: string[] = [];
  const detectedMultiInstanceSignals: string[] = [];
  const detectedServerlessSignals: string[] = [];

  const rawMode = env.ORIV_EDITOR_DEPLOYMENT_MODE?.trim().toLowerCase() ?? '';
  let mode: EditorDeploymentMode = 'single-instance';

  if (rawMode === '' || rawMode === 'single-instance') {
    mode = 'single-instance';
    if (rawMode === '') {
      warnings.push(
        'ORIV_EDITOR_DEPLOYMENT_MODE is unset; assuming single-instance Node runtime. Set ORIV_EDITOR_DEPLOYMENT_MODE=single-instance explicitly in production environments.'
      );
    }
  } else if (rawMode === 'multi-instance' || rawMode === 'clustered' || rawMode === 'horizontal-autoscale') {
    mode = 'multi-instance';
    detectedMultiInstanceSignals.push(`ORIV_EDITOR_DEPLOYMENT_MODE=${rawMode}`);
    errors.push(
      `Unsupported deployment mode "${rawMode}": EditorBufferManager uses process-local memory and must NOT run in multi-instance mode.`
    );
  } else if (rawMode === 'serverless') {
    mode = 'serverless';
    detectedServerlessSignals.push('ORIV_EDITOR_DEPLOYMENT_MODE=serverless');
    errors.push(
      'Unsupported deployment mode "serverless": EditorBufferManager uses process-local memory and cannot share buffers across serverless invocations.'
    );
  } else {
    mode = 'unsupported';
    errors.push(
      `Unrecognized ORIV_EDITOR_DEPLOYMENT_MODE "${rawMode}". Only "single-instance" is supported in Phase 07.`
    );
  }

  let maxConfiguredReplicas: number | null = null;
  for (const key of REPLICA_COUNT_ENV_KEYS) {
    const val = parsePositiveInt(env[key]);
    if (val !== null) {
      maxConfiguredReplicas =
        maxConfiguredReplicas === null ? val : Math.max(maxConfiguredReplicas, val);
      if (val > 1) {
        detectedMultiInstanceSignals.push(`${key}=${val}`);
        errors.push(
          `Horizontal scaling signal ${key}=${val} violates the single-instance editor contract (max allowed replicas = 1).`
        );
      }
    }
  }

  const nodeAppInstance = env.NODE_APP_INSTANCE?.trim();
  if (nodeAppInstance && nodeAppInstance !== '0') {
    detectedMultiInstanceSignals.push(`NODE_APP_INSTANCE=${nodeAppInstance}`);
    errors.push(
      `Clustered process instance NODE_APP_INSTANCE=${nodeAppInstance} detected. Process-local EditorBufferManager cannot run across multiple Node workers.`
    );
  }

  if (env.ORIV_CLUSTER_MODE?.trim().toLowerCase() === 'true') {
    detectedMultiInstanceSignals.push('ORIV_CLUSTER_MODE=true');
    errors.push(
      'ORIV_CLUSTER_MODE=true is incompatible with process-local EditorBufferManager.'
    );
  }

  const maxInstancesPinnedToOne =
    parsePositiveInt(env.MAX_INSTANCES) === 1 ||
    parsePositiveInt(env.CLOUD_RUN_MAX_INSTANCES) === 1 ||
    parsePositiveInt(env.ORIV_SERVER_REPLICAS) === 1;

  for (const marker of SERVERLESS_MARKER_KEYS) {
    const markerVal = env[marker]?.trim();
    if (!markerVal || markerVal === '0' || markerVal.toLowerCase() === 'false') {
      continue;
    }
    detectedServerlessSignals.push(`${marker}=${markerVal}`);
    if (rawMode !== 'single-instance' || !maxInstancesPinnedToOne) {
      errors.push(
        `Managed serverless/autoscaling runtime signal (${marker}) detected without strict single-instance pinning (requires ORIV_EDITOR_DEPLOYMENT_MODE=single-instance and MAX_INSTANCES=1).`
      );
    } else {
      warnings.push(
        `Managed runtime (${marker}) is explicitly pinned to single-instance mode (max instances = 1). Dirty buffers still depend on single-process lifetime; rely on bounded checkpoints for crash recovery.`
      );
    }
  }

  if (options?.requireFirebaseAdmin) {
    const missingAdminVars = [
      'FIREBASE_ADMIN_PROJECT_ID',
      'FIREBASE_ADMIN_CLIENT_EMAIL',
      'FIREBASE_ADMIN_PRIVATE_KEY',
      'FIREBASE_ADMIN_STORAGE_BUCKET',
    ].filter((k) => !env[k]?.trim());
    if (missingAdminVars.length > 0) {
      errors.push(
        `Missing required Firebase Admin configuration for durable VFS/session/checkpoint persistence: ${missingAdminVars.join(', ')}.`
      );
    }
  }

  const topologySupported =
    mode === 'single-instance' &&
    detectedMultiInstanceSignals.length === 0 &&
    errors.filter((e) => !e.includes('Firebase Admin')).length === 0;

  return {
    ready: errors.length === 0,
    topologySupported,
    mode,
    processLocalBufferActive: true,
    configuredReplicas: maxConfiguredReplicas,
    detectedMultiInstanceSignals,
    detectedServerlessSignals,
    errors,
    warnings,
    migrationPaths: ['shared-buffer-store', 'dedicated-editor-worker'],
    checkedAt,
  };
}

export function assertEditorSingleInstanceTopology(
  env: Record<string, string | undefined> = process.env,
  options?: { requireFirebaseAdmin?: boolean }
): EditorDeploymentReadinessReport {
  const report = evaluateEditorDeploymentReadiness(env, options);
  if (!report.ready) {
    throw new UnsupportedEditorTopologyError(report);
  }
  return report;
}
