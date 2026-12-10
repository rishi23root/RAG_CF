import type { ErrorRequestHandler } from "express";
import { newId } from "../lib/ids";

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
  const requestId = req.header("cf-ray") ?? newId();
  if (err instanceof AppError) {
    res.status(err.httpStatus).json({ error: { ...err.extra, code: err.code, message: err.userMessage, requestId } });
    return;
  }
  res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong.", requestId } });
};
