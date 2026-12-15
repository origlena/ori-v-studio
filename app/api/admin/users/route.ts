import { createAdminUsersRouteHandlers } from '@/server/users/route-handlers';

const handlers = createAdminUsersRouteHandlers();

export const GET = handlers.GET;
