import { validateFirebaseAdminReadiness } from '@/lib/firebase/admin';
import { CloudObjectArtifactStorage } from '@/server/compiler/artifacts/storage-adapter';
import { RedisQueueBackendAdapter } from '@/server/compiler/queue/queue-adapter';
import { evaluateEditorDeploymentReadiness } from '@/server/editor/deployment-guardrail.service';

export interface DeploymentValidationReport {
  valid: boolean;
  role: 'app' | 'worker';
  topology: 'single-instance' | 'multi-instance';
  checks: {
    queue: { ok: boolean; backend: string; reason: string };
    storage: { ok: boolean; mode: string; reason: string };
    compilerIsolation: { ok: boolean; mode: string; reason: string };
    security: { ok: boolean; issues: string[]; warnings: string[] };
    firebase: {
      adminConfigured: boolean;
      projectId: string | null;
      deploymentOnHold: boolean;
    };
  };
  errors: string[];
  warnings: string[];
  checkedAt: string;
}

export function validateProductionDeploymentConfig(
  env: Record<string, string | undefined> = process.env,
  options: { role?: 'app' | 'worker'; strictProduction?: boolean } = {}
): DeploymentValidationReport {
  const role = options.role ?? 'app';
  const strictProd =
    options.strictProduction ??
    (env.NODE_ENV === 'production' || env.ORIV_STRICT_CONFIG_VALIDATION === '1');
  const topologyRaw = env.ORIV_DEPLOYMENT_TOPOLOGY?.trim().toLowerCase();
  const topology: 'single-instance' | 'multi-instance' =
    topologyRaw === 'multi-instance' ? 'multi-instance' : 'single-instance';

  const errors: string[] = [];
  const warnings: string[] = [];
  const securityIssues: string[] = [];
  const securityWarnings: string[] = [];

  // 1. Queue backend validation
  const queueMode = env.ORIV_QUEUE_BACKEND?.trim().toLowerCase() || 'in-memory';
  const redisAdapter = new RedisQueueBackendAdapter(env);
  const redisSpec = redisAdapter.getConnectionSpec();
  let queueOk = true;
  let queueReason = 'Single-instance in-memory queue configured.';

  if (queueMode === 'redis' || queueMode === 'bullmq') {
    if (!redisSpec.configured) {
      queueOk = false;
      queueReason =
        'ORIV_QUEUE_BACKEND=redis requires a valid ORIV_REDIS_URL or REDIS_URL (redis:// or rediss://).';
      errors.push(queueReason);
    } else {
      queueReason = `Redis queue configured (${redisSpec.sanitizedEndpoint}, tls=${redisSpec.tlsEnabled}).`;
      if (strictProd && !redisSpec.tlsEnabled) {
        warnings.push(
          'ORIV_REDIS_URL uses plaintext redis:// instead of rediss:// TLS; enable TLS for managed production Redis.'
        );
      }
    }
  } else if (topology === 'multi-instance' || role === 'worker') {
    queueOk = false;
    queueReason =
      'Multi-instance / dedicated worker topology requires ORIV_QUEUE_BACKEND=redis and ORIV_REDIS_URL.';
    errors.push(queueReason);
  } else if (strictProd) {
    warnings.push(
      'ORIV_QUEUE_BACKEND is in-memory; queued builds will not survive restarts or scale across instances.'
    );
  }

  // 2. Artifact storage validation
  const storageMode = env.ORIV_ARTIFACT_STORAGE_MODE?.trim().toLowerCase() || 'local-temp';
  let storageOk = true;
  let storageReason = 'Local temporary artifact storage active (development/single-instance only).';

  if (storageMode === 'cloud') {
    const cloudStorage = new CloudObjectArtifactStorage(env);
    const bucket = env.ORIV_ARTIFACT_BUCKET?.trim();
    const provider = env.ORIV_ARTIFACT_CLOUD_PROVIDER?.trim().toLowerCase() || 's3';
    const hasS3Creds = Boolean(
      (env.ORIV_ARTIFACT_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim()) &&
        (env.ORIV_ARTIFACT_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim())
    );
    const hasGcsCreds = Boolean(
      env.ORIV_ARTIFACT_GCS_CLIENT_EMAIL?.trim() && env.ORIV_ARTIFACT_GCS_PRIVATE_KEY?.trim()
    );

    if (!bucket || (provider === 's3' && !hasS3Creds) || (provider === 'gcs' && !hasGcsCreds)) {
      storageOk = false;
      storageReason = `Cloud artifact storage (${provider}) is missing ORIV_ARTIFACT_BUCKET or provider credentials.`;
      errors.push(storageReason);
    } else if (!/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/.test(bucket)) {
      storageOk = false;
      storageReason = `ORIV_ARTIFACT_BUCKET "${bucket}" fails strict bucket naming validation.`;
      errors.push(storageReason);
    } else {
      const endpoint = env.ORIV_ARTIFACT_ENDPOINT?.trim();
      if (
        strictProd &&
        endpoint &&
        endpoint.startsWith('http://') &&
        env.ORIV_ALLOW_INSECURE_STORAGE_ENDPOINT !== '1'
      ) {
        storageOk = false;
        storageReason =
          'ORIV_ARTIFACT_ENDPOINT must use https:// TLS in strict production (set ORIV_ALLOW_INSECURE_STORAGE_ENDPOINT=1 only for local staging).';
        errors.push(storageReason);
      } else {
        storageReason = `Cloud ${provider} artifact storage configured for private bucket "${bucket}".`;
      }
      void cloudStorage;
    }
  } else if (topology === 'multi-instance' || role === 'worker') {
    storageOk = false;
    storageReason =
      'Multi-instance / dedicated worker topology requires ORIV_ARTIFACT_STORAGE_MODE=cloud and ORIV_ARTIFACT_BUCKET.';
    errors.push(storageReason);
  } else if (strictProd) {
    warnings.push(
      'ORIV_ARTIFACT_STORAGE_MODE is local-temp; artifacts are ephemeral and not shared across instances.'
    );
  }

  // 3. Compiler isolation validation
  const isoMode = env.ORIV_COMPILER_ISOLATION_MODE?.trim().toLowerCase() || 'disabled';
  let isoOk = true;
  let isoReason = `Compiler isolation mode=${isoMode}`;

  if (isoMode === 'disabled') {
    isoOk = !strictProd;
    isoReason =
      'Compiler isolation is disabled (fail-closed 503). Set ORIV_COMPILER_ISOLATION_MODE=distributed-worker (app) or container (worker).';
    if (strictProd) {
      errors.push(isoReason);
    } else {
      warnings.push(isoReason);
    }
  } else if (role === 'worker' && isoMode === 'distributed-worker') {
    isoOk = false;
    isoReason =
      'Worker process cannot use ORIV_COMPILER_ISOLATION_MODE=distributed-worker; use local-isolated or container.';
    errors.push(isoReason);
  } else if (role === 'worker' && isoMode === 'local-isolated') {
    if (env.ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED?.trim() !== '1') {
      isoOk = false;
      isoReason =
        'Worker local-isolated mode requires ORIV_COMPILER_LOCAL_ISOLATION_VERIFIED=1 and a real bwrap/nsjail namespace check.';
      errors.push(isoReason);
    }
    if (env.ORIV_COMPILER_HOST_FALLBACK === 'true') {
      securityIssues.push('Unrestricted host compiler fallback is strictly forbidden.');
    }
  } else if (role === 'worker' && isoMode === 'container') {
    const image = env.ORIV_COMPILER_WORKER_IMAGE?.trim();
    const digest = env.ORIV_COMPILER_WORKER_DIGEST?.trim();
    if (!image) {
      isoOk = false;
      isoReason = 'Worker container mode requires ORIV_COMPILER_WORKER_IMAGE.';
      errors.push(isoReason);
    } else {
      const hasPinnedDigest = Boolean(digest && /^sha256:[a-f0-9]{64}$/i.test(digest)) || image.includes('@sha256:');
      const usesFloatingLatest = /:latest(?:@|$)/i.test(image) || (!image.includes(':') && !image.includes('@'));
      if (strictProd && usesFloatingLatest && !image.includes('@sha256:')) {
        isoOk = false;
        isoReason = `ORIV_COMPILER_WORKER_IMAGE "${image}" uses a floating tag; production requires an immutable sha-* tag and pinned digest.`;
        errors.push(isoReason);
      } else if (strictProd && !hasPinnedDigest) {
        isoOk = false;
        isoReason =
          'Strict production worker container mode requires ORIV_COMPILER_WORKER_DIGEST=sha256:... (or @sha256: digest in ORIV_COMPILER_WORKER_IMAGE).';
        errors.push(isoReason);
      } else if (!hasPinnedDigest) {
        warnings.push(
          'ORIV_COMPILER_WORKER_DIGEST is not set; pin worker image by sha256 digest in production.'
        );
      }
    }
    if (env.ORIV_COMPILER_HOST_FALLBACK === 'true') {
      securityIssues.push('Unrestricted host compiler fallback is strictly forbidden.');
    }
  } else if (role === 'app' && isoMode === 'distributed-worker' && queueMode !== 'redis') {
    isoOk = false;
    isoReason = 'ORIV_COMPILER_ISOLATION_MODE=distributed-worker requires ORIV_QUEUE_BACKEND=redis.';
    errors.push(isoReason);
  }

  // 4. Security & operational checks
  if (strictProd && env.AUTH_RATE_LIMIT_FAIL_CLOSED?.trim().toLowerCase() !== 'true') {
    securityWarnings.push('AUTH_RATE_LIMIT_FAIL_CLOSED is not set to "true" for production.');
  }
  if (strictProd && env.ORIV_METRICS_TOKEN !== undefined && env.ORIV_METRICS_TOKEN.trim().length < 24) {
    securityIssues.push('ORIV_METRICS_TOKEN must be at least 24 characters when configured.');
  }
  if (env.ORIV_ALLOW_TEST_PROVIDERS === '1' && env.NODE_ENV === 'production') {
    securityIssues.push('ORIV_ALLOW_TEST_PROVIDERS=1 must NEVER be enabled in production.');
  }

  // Honor Phase 07 editor topology guardrail honestly
  const editorReadiness = evaluateEditorDeploymentReadiness(env);
  if (!editorReadiness.topologySupported) {
    warnings.push(
      `Phase 07 EditorBufferManager note: ${editorReadiness.errors[0] ?? 'Requires sticky sessions or dedicated single-instance editor routing.'}`
    );
  }

  for (const issue of securityIssues) errors.push(issue);
  for (const warn of securityWarnings) warnings.push(warn);

  const firebaseReadiness = validateFirebaseAdminReadiness(env as NodeJS.ProcessEnv);

  return {
    valid: errors.length === 0,
    role,
    topology,
    checks: {
      queue: { ok: queueOk, backend: queueMode, reason: queueReason },
      storage: { ok: storageOk, mode: storageMode, reason: storageReason },
      compilerIsolation: { ok: isoOk, mode: isoMode, reason: isoReason },
      security: {
        ok: securityIssues.length === 0,
        issues: securityIssues,
        warnings: securityWarnings,
      },
      firebase: {
        adminConfigured: firebaseReadiness.hasServiceAccount,
        projectId: firebaseReadiness.projectId,
        deploymentOnHold: true,
      },
    },
    errors,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}
