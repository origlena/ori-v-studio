import { createProjectDirectoryDetailRouteHandlers } from '@/server/filesystem/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createProjectDirectoryDetailRouteHandlers();

export const GET = handlers.GET;
export const PATCH = handlers.PATCH;
export const DELETE = handlers.DELETE;
