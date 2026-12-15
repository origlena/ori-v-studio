import { createWorkspacesCollectionRouteHandlers } from '@/server/workspaces/route-handlers';

const handlers = createWorkspacesCollectionRouteHandlers();

export const GET = handlers.GET;
export const POST = handlers.POST;
