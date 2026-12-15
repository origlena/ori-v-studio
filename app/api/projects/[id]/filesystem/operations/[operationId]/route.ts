import { createProjectFilesystemOperationRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectFilesystemOperationRouteHandlers();

export const GET = handlers.GET;
