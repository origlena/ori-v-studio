import { NextRequest, NextResponse } from 'next/server';
import { listUserBuildHistory } from '@/server/compiler/build-queue';
import {
  resolveBuildCallerStrict,
  verifyProjectOwnershipForBuild,
} from '@/server/compiler/build-auth';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

export async function GET(req: NextRequest) {
  const auth = await resolveBuildCallerStrict(req);
  if (!auth.ok) {
    return NextResponse.json(
      { error: auth.error, code: auth.code },
      { status: auth.status, headers: NO_STORE_HEADERS }
    );
  }

  const projectId = req.nextUrl.searchParams.get('projectId') ?? undefined;
  const limitRaw = req.nextUrl.searchParams.get('limit');
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) || 25 : 25;

  if (projectId) {
    if (!/^[a-zA-Z0-9_-]{2,128}$/.test(projectId)) {
      return NextResponse.json(
        { error: 'Invalid projectId query parameter.', code: 'INVALID_PROJECT_ID' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const ownership = await verifyProjectOwnershipForBuild(auth.caller, projectId);
    if (!ownership.allowed) {
      return NextResponse.json(
        { error: ownership.error, code: 'FORBIDDEN_PROJECT' },
        { status: ownership.status, headers: NO_STORE_HEADERS }
      );
    }
  }

  const builds = await listUserBuildHistory(auth.caller.uid, projectId, limit);
  return NextResponse.json({ builds }, { headers: NO_STORE_HEADERS });
}
