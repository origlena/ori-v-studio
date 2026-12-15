import { createProjectFilesystemCopyRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectFilesystemCopyRouteHandlers();

export const POST = handlers.POST;
