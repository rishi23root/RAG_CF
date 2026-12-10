import { env } from "cloudflare:workers";
import type { RequestHandler } from "express";
import { AppError } from "./error";
import { requireCtx } from "./session";

export const rateLimitAuth: RequestHandler = async (req, _res, next) => {
  try {
    if (req.method === "POST") {
      const ip = req.header("cf-connecting-ip") ?? "unknown";
      let outcome: RateLimitOutcome | null = null;
      if (req.originalUrl.split("?")[0] === "/api/auth/sign-up/email") {
        outcome = await env.RL_SIGNUP.limit({ key: "signup:" + ip });
      } else if (req.originalUrl.split("?")[0] === "/api/auth/sign-in/email") {
        outcome = await env.RL_AUTH.limit({ key: "signin:" + ip });
      } else if (req.originalUrl.split("?")[0] === "/api/auth-ext/turnstile") {
        outcome = await env.RL_AUTH.limit({ key: "turnstile:" + ip });
      }
      if (outcome && !outcome.success) {
        throw new AppError("RATE_LIMITED", 429, "Too many attempts. Wait a minute and try again.");
      }
    }
    next();
  } catch (err) {
    next(err);
  }
};

/** Runs after requireSession: uploads are limited per user (NFR-15). */
export const rateLimitUpload: RequestHandler = async (req, _res, next) => {
  try {
    const outcome = await env.RL_UPLOAD.limit({ key: "upload:" + requireCtx(req).userId });
    if (!outcome.success) {
      throw new AppError("RATE_LIMITED", 429, "Too many uploads. Wait a minute and try again.");
    }
    next();
  } catch (err) {
    next(err);
  }
};
