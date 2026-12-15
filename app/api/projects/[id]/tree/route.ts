import { createProjectTreeRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectTreeRouteHandlers();

export const GET = handlers.GET;
