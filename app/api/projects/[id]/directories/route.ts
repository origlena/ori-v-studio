import { createProjectDirectoriesRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectDirectoriesRouteHandlers();

export const GET = handlers.GET;
export const POST = handlers.POST;
