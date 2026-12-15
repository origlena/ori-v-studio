import { createAdminBootstrapRouteHandlers } from '@/server/users/route-handlers';

const handlers = createAdminBootstrapRouteHandlers();

export const POST = handlers.POST;
