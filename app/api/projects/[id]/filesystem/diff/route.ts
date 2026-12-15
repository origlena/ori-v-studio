import { createProjectFilesystemDiffRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectFilesystemDiffRouteHandlers();

export const POST = handlers.POST;
