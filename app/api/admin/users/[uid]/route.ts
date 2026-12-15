import { createAdminUserDetailRouteHandlers } from '@/server/users/route-handlers';

const handlers = createAdminUserDetailRouteHandlers();

export const GET = handlers.GET;
export const PATCH = handlers.PATCH;
