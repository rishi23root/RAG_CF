import type { RequestHandler } from "express";
import { newId } from "../lib/ids";
import { log, workspaceHash } from "../lib/log";

// cf-ray is set by Cloudflare, but any client can send the header. Only a short plain token is kept as the id.
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/;
// The method is client-controlled and unbounded: only a standard upper-case token is logged as-is.
const METHOD_TOKEN = /^[A-Z]{1,16}$/;

/** Gives every request an id (also set on the response and in error bodies) and logs one `http.request` line when it ends. */
export const requestLog: RequestHandler = (req, res, next) => {
  const cfRay = req.header("cf-ray");
  const requestId = cfRay !== undefined && SAFE_REQUEST_ID.test(cfRay) ? cfRay : newId();
  res.locals.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);

  const startedAt = Date.now();
  let logged = false;
  const writeLine = (): void => {
    if (logged) return;
    logged = true;
    try {
      // The route pattern, never the raw URL: a path can hold ids and, in principle, anything else.
      const route = req.route ? `${req.baseUrl}${req.route.path}` : "unmatched";
      log("http.request", {
        requestId,
        method: METHOD_TOKEN.test(req.method) ? req.method : "OTHER",
        route,
        workspaceHash: req.ctx ? workspaceHash(req.ctx.workspaceId) : undefined,
        httpStatus: res.statusCode,
        durationMs: Date.now() - startedAt,
      });
    } catch {
      // Logging must never throw from a response event. Nothing else is done here.
    }
  };
  res.once("finish", writeLine);
  res.once("close", writeLine);
  next();
};
