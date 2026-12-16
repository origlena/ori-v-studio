import { NextRequest, NextResponse } from 'next/server';
import { isSameOriginMutation } from '@/lib/firebase/admin';
import { createBuildRequestSchema } from '@/features/compiler/types/compiler.types';
import {
  enqueueBuildJob,
  getBuildQueueMetrics,
  getCompilerEnvironmentStatus,
} from '@/server/compiler/build-queue';
import {
  resolveBuildCallerStrict,
  verifyProjectOwnershipForBuild,
} from '@/server/compiler/build-auth';
import { redactSensitiveString } from '@/server/observability/logger';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * GET /api/builds
 * Requires authentication (or Demo Mode session).
 * Returns sanitized compiler environment availability scoped to the authenticated caller.
 */
export async function GET(req: NextRequest) {
  const auth = await resolveBuildCallerStrict(req);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error, code: auth.code },
      { status: auth.status, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const [environment, queueMetrics] = await Promise.all([
      getCompilerEnvironmentStatus(auth.caller.uid),
      getBuildQueueMetrics(),
    ]);
    return NextResponse.json({ environment, queueMetrics }, { headers: NO_STORE_HEADERS });
  } catch (err) {
    const safeMsg =
      process.env.NODE_ENV === 'production'
        ? 'Failed to probe compiler environment.'
        : err instanceof Error
        ? redactSensitiveString(err.message)
        : 'Failed to probe compiler environment.';
    return NextResponse.json({ error: safeMsg }, { status: 500, headers: NO_STORE_HEADERS });
  }
}

/**
 * POST /api/builds
 * Validates a firmware build request with Zod, enforces CSRF same-origin, auth, ownership,
 * isolation readiness, idempotency deduplication, and enqueues an asynchronous compile job.
 */
export async function POST(req: NextRequest) {
  if (!isSameOriginMutation(req)) {
    return NextResponse.json(
      { error: 'Forbidden: cross-origin build request rejected.', code: 'CSRF_REJECTED' },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const auth = await resolveBuildCallerStrict(req);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error, code: auth.code },
      { status: auth.status, headers: NO_STORE_HEADERS }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON request body.', code: 'INVALID_JSON' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const parsed = createBuildRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: parsed.error.issues[0]?.message ?? 'Invalid firmware build configuration.',
        code: 'VALIDATION_ERROR',
        issues: parsed.error.issues,
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const ownership = await verifyProjectOwnershipForBuild(auth.caller, parsed.data.projectId);
  if (!ownership.allowed) {
    return NextResponse.json(
      { error: ownership.error, code: 'FORBIDDEN_PROJECT' },
      { status: ownership.status, headers: NO_STORE_HEADERS }
    );
  }

  const result = await enqueueBuildJob(parsed.data, auth.caller.uid);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, code: result.code },
      { status: result.status, headers: NO_STORE_HEADERS }
    );
  }

  return NextResponse.json(
    { build: result.job, deduplicated: Boolean(result.deduplicated) },
    { status: result.deduplicated ? 200 : 202, headers: NO_STORE_HEADERS }
  );
}
