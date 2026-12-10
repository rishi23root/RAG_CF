import type { Express } from "express";
import { httpServerHandler } from "cloudflare:node";

/** Internal port for the in-Worker node:http server. Never exposed; requests arrive through fetch. */
const INTERNAL_PORT = 8080;

export type FetchHandler = (
  request: Request,
  env: CloudflareEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

/**
 * Runs an Express app inside the Worker through the Workers node:http bridge.
 * Express keeps its own routing, middleware and streaming (res.write for SSE).
 */
export function toFetchHandler(app: Express): FetchHandler {
  app.listen(INTERNAL_PORT);
  const handler = httpServerHandler({ port: INTERNAL_PORT });
  return async (request, env, ctx) => {
    if (!handler.fetch) throw new Error("node:http bridge has no fetch handler");
    return handler.fetch(request as Parameters<typeof handler.fetch>[0], env, ctx);
  };
}
