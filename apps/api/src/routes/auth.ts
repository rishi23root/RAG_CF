import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { toNodeHandler } from "better-auth/node";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { MeResponseSchema, type MeResponse } from "@docchat/shared";
import { authDatabase, clearSignInAttempts, recordSignInAttempt } from "../db/auth-db";
import { getOrCreateWorkspaceForUser, getWorkspace } from "../db/repos/workspaces";
import { newId } from "../lib/ids";
import { AppError } from "../middleware/error";
import { requireCtx, requireSession } from "../middleware/session";
import { consumeTurnstilePass } from "../middleware/turnstile";

const FAILURE_LIMIT = 3;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const EmailBodySchema = z.object({ email: z.string().email() }).passthrough();

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function failureKey(body: unknown): Promise<string | null> {
  const parsed = EmailBodySchema.safeParse(body);
  if (!parsed.success) return null;
  return "signin-failures:" + (await sha256Hex(parsed.data.email.trim().toLowerCase()));
}

function turnstileRequired(): APIError {
  return new APIError("FORBIDDEN", {
    code: "TURNSTILE_REQUIRED",
    message: "Complete the human check to continue.",
  });
}

function createAuth() {
  return betterAuth({
    database: authDatabase(),
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.APP_URL,
    basePath: "/api/auth",
    trustedOrigins: [new URL(env.APP_URL).origin],
    emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128, autoSignIn: true },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    advanced: { useSecureCookies: true, database: { generateId: () => newId() } },
    user: {
      additionalFields: { is_demo: { type: "boolean", defaultValue: false, input: false } },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await getOrCreateWorkspaceForUser(user.id);
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/sign-up/email") {
          if (!(await consumeTurnstilePass(ctx.headers))) throw turnstileRequired();
        } else if (ctx.path === "/sign-in/email") {
          const key = await failureKey(ctx.body);
          if (!key) return;
          const attempts = await recordSignInAttempt(key, FAILURE_WINDOW_MS);
          if (attempts > FAILURE_LIMIT && !(await consumeTurnstilePass(ctx.headers))) {
            throw turnstileRequired();
          }
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-in/email") return;
        const key = await failureKey(ctx.body);
        if (!key) return;
        const returned: unknown = ctx.context.returned;
        if (!(returned instanceof APIError)) await clearSignInAttempts(key);
      }),
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

let auth: Auth | undefined;
export function getAuth(): Auth {
  auth ??= createAuth();
  return auth;
}

let nodeHandler: ReturnType<typeof toNodeHandler> | undefined;
const authHandler: RequestHandler = (req, res, next) => {
  nodeHandler ??= toNodeHandler(getAuth());
  Promise.resolve(nodeHandler(req, res)).catch(next);
};

export const authRouter = Router();
// No express.json() before this: Better Auth reads the raw body itself.
authRouter.all("/auth/*splat", authHandler);

export const meRouter = Router();
meRouter.get("/me", requireSession, async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const session = req.session;
    const workspace = await getWorkspace(ctx);
    if (!session || !workspace) throw new AppError("UNAUTHENTICATED", 401, "Sign in to continue.");
    const body: MeResponse = MeResponseSchema.parse({
      user: { id: session.user.id, email: session.user.email, isDemo: session.user.isDemo },
      workspace: { id: workspace.id, name: workspace.name },
    });
    res.json(body);
  } catch (err) {
    next(err);
  }
});
