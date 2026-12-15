import { createTerminalExecutionDetailRouteHandlers } from '@/server/terminal/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createTerminalExecutionDetailRouteHandlers();

export const GET = handlers.GET;
