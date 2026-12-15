import { createTerminalExecutionStreamRouteHandlers } from '@/server/terminal/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createTerminalExecutionStreamRouteHandlers();

export const GET = handlers.GET;
