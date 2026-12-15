import { createAccountActivityRouteHandlers } from '@/server/users/route-handlers';

const handlers = createAccountActivityRouteHandlers();

export const GET = handlers.GET;
