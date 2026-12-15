import { createTerminalHistoryRouteHandlers } from '@/server/terminal/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createTerminalHistoryRouteHandlers();

export const GET = handlers.GET;
