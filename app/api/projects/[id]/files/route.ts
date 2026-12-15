import { createProjectFilesRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectFilesRouteHandlers();

export const GET = handlers.GET;
export const POST = handlers.POST;
