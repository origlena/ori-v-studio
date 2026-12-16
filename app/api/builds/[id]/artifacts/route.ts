import { NextRequest, NextResponse } from 'next/server';
import { getBuildJobById } from '@/server/compiler/build-queue';
import {
  buildArtifactManifest,
  getVerifiedArtifactSignedUrl,
  readVerifiedBuildArtifact,
} from '@/server/compiler/artifacts/artifact-manager';
import { resolveBuildCallerStrict } from '@/server/compiler/build-auth';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * GET /api/builds/[id]/artifacts
 * - `?manifest=1`: Returns JSON artifact manifest (file names, sizes, SHA-256 checksums, expiry)
 * - `?file=<name>` (or default primary artifact): Streams verified artifact after mandatory
 *   SHA-256 checksum re-verification and symlink rejection.
 */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await resolveBuildCallerStrict(req, { allowQueryDemoToken: true });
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
      { error: 'Forbidden: you do not own this firmware artifact.', code: 'FORBIDDEN' },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  if (req.nextUrl.searchParams.get('manifest') === '1') {
    return NextResponse.json(
      { manifest: buildArtifactManifest(job) },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  }

  if (job.lifecycleState !== 'COMPLETED' || job.artifacts.length === 0) {
    return NextResponse.json(
      {
        error: 'No validated firmware artifacts are available for this build.',
        code: 'ARTIFACTS_UNAVAILABLE',
      },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  const requestedFile = req.nextUrl.searchParams.get('file');
  const targetMeta = requestedFile
    ? job.artifacts.find((a) => a.fileName === requestedFile)
    : job.artifacts.find((a) => a.isPrimary) ?? job.artifacts[0];

  if (!targetMeta) {
    return NextResponse.json(
      { error: 'Requested artifact file is not associated with this build.', code: 'NOT_FOUND' },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  if (req.nextUrl.searchParams.get('signedUrl') === '1') {
    const ttlRaw = req.nextUrl.searchParams.get('expiresInSec');
    const ttlSec = ttlRaw ? Number.parseInt(ttlRaw, 10) : undefined;
    const signedRes = await getVerifiedArtifactSignedUrl({
      buildId: job.buildId,
      fileName: targetMeta.fileName,
      expectedSha256: targetMeta.sha256,
      expiresInSeconds: Number.isFinite(ttlSec) ? ttlSec : undefined,
    });
    if (!signedRes.ok) {
      const status =
        signedRes.code === 'INTEGRITY_MISMATCH'
          ? 409
          : signedRes.code === 'INVALID_REQUEST' || signedRes.code === 'UNSUPPORTED'
          ? 400
          : 404;
      return NextResponse.json(
        { error: signedRes.error, code: signedRes.code },
        { status, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      {
        signedUrl: signedRes.url,
        fileName: targetMeta.fileName,
        sha256: targetMeta.sha256,
        sizeBytes: targetMeta.sizeBytes,
        contentType: signedRes.contentType,
        expiresInSeconds: signedRes.expiresInSeconds,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  }

  const artifact = await readVerifiedBuildArtifact(
    job.buildId,
    targetMeta.fileName,
    targetMeta.sha256
  );

  if (!artifact.ok) {
    const status =
      artifact.code === 'INTEGRITY_MISMATCH' || artifact.code === 'SYMLINK_REJECTED'
        ? 409
        : artifact.code === 'INVALID_REQUEST'
        ? 400
        : 410;
    return NextResponse.json(
      { error: artifact.error, code: artifact.code },
      { status, headers: NO_STORE_HEADERS }
    );
  }

  return new NextResponse(new Uint8Array(artifact.buffer), {
    status: 200,
    headers: {
      'Content-Type': artifact.contentType,
      'Content-Length': String(artifact.sizeBytes),
      'Content-Disposition': `attachment; filename="${artifact.fileName}"`,
      'X-Artifact-SHA256': artifact.sha256,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    },
  });
}
