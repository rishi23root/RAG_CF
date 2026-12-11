import type { ErrorRequestHandler } from "express";
import { newId } from "../lib/ids";
import { log } from "../lib/log";

export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number,
    readonly userMessage: string,
    readonly extra?: { documentId: string },
  ) {
    super(code);
    this.name = "AppError";
  }
}

export const errorMiddleware: ErrorRequestHandler = (err: unknown, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  // requestLog sets the id and the X-Request-Id header; the body carries the same id.
  const requestId = typeof res.locals.requestId === "string" ? res.locals.requestId : (req.header("cf-ray") ?? newId());
  if (err instanceof AppError) {
    res.status(err.httpStatus).json({ error: { ...err.extra, code: err.code, message: err.userMessage, requestId } });
    return;
  }
  // The error itself is not logged: its message may carry content.
  log("http.error", { requestId, errorCode: "INTERNAL" });
  res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong.", requestId } });
};
