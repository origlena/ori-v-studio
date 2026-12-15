import { createAccountDeletionRouteHandlers } from '@/server/users/route-handlers';

const handlers = createAccountDeletionRouteHandlers();

export const GET = handlers.GET;
export const POST = handlers.POST;
