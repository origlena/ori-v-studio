import { NextResponse } from 'next/server';
import { getProcessInstanceId } from '@/server/observability/logger';
import { metricsCollector } from '@/server/observability/metrics';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const snapshot = metricsCollector.getSnapshot();
  return NextResponse.json(
    {
      status: 'ok',
      service: 'oriv-studio-app',
      instanceId: getProcessInstanceId(),
      uptimeSeconds: snapshot.uptimeSeconds,
      timestamp: new Date().toISOString(),
    },
    {
      status: 200,
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    }
  );
}
