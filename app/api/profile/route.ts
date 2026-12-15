import { createProfileRouteHandlers } from '@/server/users/route-handlers';

const handlers = createProfileRouteHandlers();

export const GET = handlers.GET;
export const PATCH = handlers.PATCH;
