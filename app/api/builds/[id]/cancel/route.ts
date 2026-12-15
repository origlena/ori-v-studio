import { NextRequest, NextResponse } from 'next/server';
import { isSameOriginMutation } from '@/lib/firebase/admin';
import { cancelBuildJob } from '@/server/compiler/build-queue';
import { resolveBuildCallerStrict } from '@/server/compiler/build-auth';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  if (!isSameOriginMutation(req)) {
    return NextResponse.json(
      { error: 'Forbidden: cross-origin build cancellation rejected.', code: 'CSRF_REJECTED' },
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

  const { id } = await context.params;
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(id)) {
    return NextResponse.json(
      { error: 'Invalid build ID.', code: 'INVALID_BUILD_ID' },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const result = await cancelBuildJob(id, auth.caller.uid);
  if (!result.ok) {
    return NextResponse.json(
      { error: result.error },
      { status: result.status, headers: NO_STORE_HEADERS }
    );
  }

  return NextResponse.json({ build: result.job }, { headers: NO_STORE_HEADERS });
}
