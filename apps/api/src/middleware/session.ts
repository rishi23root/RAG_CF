import type { RequestHandler, Request } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { getAuth } from "../routes/auth";
import { getOrCreateWorkspaceForUser } from "../db/repos/workspaces";
import type { Ctx } from "../db/types";
import { AppError } from "./error";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      ctx?: Ctx;
      session?: { user: { id: string; email: string; isDemo: boolean } };
    }
  }
}

const unauthenticated = () => new AppError("UNAUTHENTICATED", 401, "Sign in to continue.");

export const requireSession: RequestHandler = async (req, res, next) => {
  try {
    const { headers, response: session } = await getAuth().api.getSession({
      headers: fromNodeHeaders(req.headers),
      returnHeaders: true,
    });
    // A refreshed session carries a new cookie (sliding expiry); pass it to the browser.
    for (const cookie of headers.getSetCookie()) res.append("Set-Cookie", cookie);
    if (!session) throw unauthenticated();
    req.session = { user: { id: session.user.id, email: session.user.email, isDemo: session.user.is_demo === true } };
    const ws = await getOrCreateWorkspaceForUser(session.user.id);
    req.ctx = { userId: session.user.id, workspaceId: ws.id };
    next();
  } catch (err) {
    next(err);
  }
};

export function requireCtx(req: Request): Ctx {
  if (!req.ctx) throw unauthenticated();
  return req.ctx;
}
