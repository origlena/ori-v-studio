import { createWorkspaceDetailRouteHandlers } from '@/server/workspaces/route-handlers';

const handlers = createWorkspaceDetailRouteHandlers();

export const GET = handlers.GET;
export const PATCH = handlers.PATCH;
export const DELETE = handlers.DELETE;
