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
    }
  }
}

const unauthenticated = () => new AppError("UNAUTHENTICATED", 401, "Sign in to continue.");

export const requireSession: RequestHandler = async (req, _res, next) => {
  try {
    const session = await getAuth().api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) throw unauthenticated();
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
