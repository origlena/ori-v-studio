import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/server/auth/auth-guard';
import { getBuildQueueMetrics } from '@/server/compiler/build-queue';
import { getProcessInstanceId } from '@/server/observability/logger';
import { formatPrometheusMetrics, metricsCollector } from '@/server/observability/metrics';
import { getFirebaseAdminDb } from '@/lib/firebase/admin';
import { FIRESTORE_COLLECTIONS } from '@/lib/firebase/collections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function authorizeMetricsCaller(req: NextRequest): Promise<boolean> {
  const configuredToken = process.env.ORIV_METRICS_TOKEN?.trim();
  const authHeader = req.headers.get('authorization') || '';
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (configuredToken && bearerMatch && constantTimeTokenMatch(bearerMatch[1].trim(), configuredToken)) {
    return true;
  }

  const auth = await authenticateRequest(req, { rateLimit: { enabled: true } });
  if (!auth.ok) return false;

  const db = getFirebaseAdminDb();
  if (!db) return false;
  try {
    const snap = await db.collection(FIRESTORE_COLLECTIONS.USERS).doc(auth.user.uid).get();
    const role = String(snap.data()?.systemRole ?? '').toUpperCase();
    return role === 'SUPER_ADMIN' || role === 'ADMIN';
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  const authorized = await authorizeMetricsCaller(req);
  if (!authorized) {
    return NextResponse.json(
      { error: 'Unauthorized: metrics endpoint requires ORIV_METRICS_TOKEN or ADMIN session.', code: 'UNAUTHORIZED' },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const snapshot = metricsCollector.getSnapshot();
  const queueMetrics = await getBuildQueueMetrics();

  if (req.nextUrl.searchParams.get('format') === 'prometheus') {
    const body = formatPrometheusMetrics({
      snapshot,
      queueDepth: queueMetrics.queuedTotal,
      activeBuilds: queueMetrics.activeTotal,
      dlqDepth: queueMetrics.dlqTotal,
    });
    return new NextResponse(body, {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      },
    });
  }

  return NextResponse.json(
    {
      instanceId: getProcessInstanceId(),
      metrics: snapshot,
      queue: queueMetrics,
    },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
