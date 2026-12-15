import { createProjectFilesystemMoveRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectFilesystemMoveRouteHandlers();

export const POST = handlers.POST;
