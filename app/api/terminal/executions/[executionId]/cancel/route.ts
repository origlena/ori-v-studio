import { createTerminalExecutionCancelRouteHandlers } from '@/server/terminal/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createTerminalExecutionCancelRouteHandlers();

export const POST = handlers.POST;
