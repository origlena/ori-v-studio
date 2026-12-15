import { NextRequest, NextResponse } from 'next/server';
import { CURATED_ARDUINO_LIBRARIES } from '@/features/compiler/types/compiler.types';
import { resolveBuildCallerStrict } from '@/server/compiler/build-auth';
import { getCompilerEnvironmentStatus } from '@/server/compiler/build-queue';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * GET /api/builds/targets
 * Authenticated target discovery endpoint returning supported board profiles,
 * MCU/clock/flash options, real toolchain availability, isolation status,
 * curated library catalog, and targeted ESP32 provisioning policy.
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
    const environment = await getCompilerEnvironmentStatus(auth.caller.uid);
    return NextResponse.json(
      {
        targets: environment.boards,
        isolation: environment.isolation,
        esp32Provisioning: environment.esp32Provisioning,
        arduinoCliInstalled: environment.arduinoCliInstalled,
        arduinoCliVersion: environment.arduinoCliVersion,
        installedLibraries: environment.installedLibraries,
        curatedLibraries: CURATED_ARDUINO_LIBRARIES,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to load compiler targets.' },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
