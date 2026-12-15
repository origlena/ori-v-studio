import { createSessionRouteHandlers } from '@/server/auth/session-handler';

const defaultHandlers = createSessionRouteHandlers();

export const GET = defaultHandlers.GET;
export const POST = defaultHandlers.POST;
export const DELETE = defaultHandlers.DELETE;
