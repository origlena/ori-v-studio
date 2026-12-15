import { NextRequest, NextResponse } from 'next/server';
import { getBuildJobById } from '@/server/compiler/build-queue';
import { resolveBuildCallerStrict } from '@/server/compiler/build-auth';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await resolveBuildCallerStrict(req);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error, code: auth.code },
      { status: auth.status, headers: NO_STORE_HEADERS }
    );
  }

  const { id } = await context.params;
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(id)) {
    return NextResponse.json(
      { error: 'Invalid build ID.', code: 'INVALID_BUILD_ID' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const job = await getBuildJobById(id);
  if (!job) {
    return NextResponse.json(
      { error: 'Build job not found.', code: 'NOT_FOUND' },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  if (job.userId !== auth.caller.uid) {
    return NextResponse.json(
      { error: 'Forbidden: you do not own this build job.', code: 'FORBIDDEN' },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  return NextResponse.json({ build: job }, { headers: NO_STORE_HEADERS });
}
