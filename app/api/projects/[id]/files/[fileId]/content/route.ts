import { createProjectFileContentRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectFileContentRouteHandlers();

export const GET = handlers.GET;
export const PUT = handlers.PUT;
