import { createWorkspaceRestoreRouteHandlers } from '@/server/workspaces/route-handlers';

const handlers = createWorkspaceRestoreRouteHandlers();

export const POST = handlers.POST;
