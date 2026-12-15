import { createTerminalExecutionsRouteHandlers } from '@/server/terminal/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handlers = createTerminalExecutionsRouteHandlers();

export const POST = handlers.POST;
