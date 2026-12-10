import { env } from "cloudflare:workers";
import type { RequestHandler } from "express";
import { AppError } from "./error";

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function hostOf(value: string): string | null {
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

export const originCheck: RequestHandler = (req, _res, next) => {
  if (!UNSAFE.has(req.method)) {
    next();
    return;
  }
  const origin = req.header("origin");
  const refuse = () => new AppError("BAD_ORIGIN", 403, "Request refused.");
  if (origin) {
    const originHost = hostOf(origin);
    const allowed = [req.header("host"), hostOf(env.APP_URL)];
    if (originHost === null || !allowed.includes(originHost)) {
      next(refuse());
      return;
    }
  } else if (req.header("sec-fetch-site") === "cross-site") {
    next(refuse());
    return;
  }
  next();
};
