import { createWorkspaceLayoutRouteHandlers } from '@/server/workspaces/route-handlers';

const handlers = createWorkspaceLayoutRouteHandlers();

export const GET = handlers.GET;
export const PATCH = handlers.PATCH;
