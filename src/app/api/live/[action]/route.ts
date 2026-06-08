/**
 * Companion / external HTTP control for the Live service.
 *
 *   GET (or POST) /api/live/next         — advance the current service
 *   GET           /api/live/back         — step back / reopen
 *   GET           /api/live/start        — cue the first item
 *   GET           /api/live/end          — end the service
 *
 * Optional ?service=svc-0930 targets a specific service; omitted = the auto-
 * selected current one (same logic the show view uses). Open GET, no auth — meant
 * for a trusted local network (Bitfocus Companion). Makes NO external API call.
 */

import { runLiveCommand, type LiveCommand } from '@/lib/live/control';

const VALID: ReadonlySet<string> = new Set(['next', 'back', 'start', 'end']);

async function handle(request: Request, action: string): Promise<Response> {
  if (!VALID.has(action)) {
    return Response.json(
      { ok: false, error: `Unknown action '${action}'. Use next | back | start | end.` },
      { status: 404 },
    );
  }
  const url = new URL(request.url);
  const serviceId = url.searchParams.get('service') ?? undefined;
  try {
    const result = await runLiveCommand(action as LiveCommand, { serviceId });
    return Response.json(result, { status: result.ok ? 200 : 409 });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : 'control failed' },
      { status: 500 },
    );
  }
}

export async function GET(
  request: Request,
  ctx: { params: Promise<{ action: string }> },
): Promise<Response> {
  const { action } = await ctx.params;
  return handle(request, action);
}

export async function POST(
  request: Request,
  ctx: { params: Promise<{ action: string }> },
): Promise<Response> {
  const { action } = await ctx.params;
  return handle(request, action);
}
