// POST /api/chat/:conversationId/messages. Errors before the stream opens are normal JSON errors;
// after that, the answer streams as Server-Sent Events (ADR-013).
import { env, waitUntil } from "cloudflare:workers";
import express, { Router, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { Ctx } from "../db/types";
import { AskRequestSchema, ScopeSchema, parseChatEvent, type ChatEvent } from "@docchat/shared";
import { parseGateThresholds } from "@docchat/rag";
import { newId } from "../lib/ids";
import { getConversation } from "../db/repos/conversations";
import { AppError } from "../middleware/error";
import { requireCtx, requireSession } from "../middleware/session";
import { answerQuestion, type AnswerDeps, type AnswerInput, ANSWER_TIMING } from "../services/answer";
import { isScopeAvailable } from "./conversations";
import type { AppDeps } from "../lib/deps";

/** The providers and stores for answers; `timing` overrides the first-token and rewrite limits (tests only). */
export type ChatDeps = AppDeps & { timing?: Partial<typeof ANSWER_TIMING> };

const parseJson = express.json({ limit: "16kb" });

// Parses the body for this route only, like the conversations routes.
const jsonBody: RequestHandler = (req, res, next) => {
  const sentBody = req.headers["content-length"] !== "0";
  if (req.is("application/json") === false && sentBody) {
    next(new AppError("VALIDATION", 400, "Request body must be valid JSON."));
    return;
  }
  parseJson(req, res, (err?: unknown) => {
    if (err) {
      next(new AppError("VALIDATION", 400, "Request body must be valid JSON."));
      return;
    }
    next();
  });
};

function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const result = schema.safeParse(body);
  if (result.success) return result.data as z.output<S>;
  const message = result.error.issues
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
  throw new AppError("VALIDATION", 400, message);
}

const chatRateLimit: RequestHandler = async (req, _res, next) => {
  try {
    const outcome = await env.RL_CHAT.limit({ key: "chat:" + requireCtx(req).userId });
    if (!outcome.success) {
      throw new AppError("RATE_LIMITED", 429, "Too many questions. Wait a minute and try again.");
    }
    next();
  } catch (err) {
    next(err);
  }
};

/**
 * Writes one event. The data is checked against the contract first, so a server bug fails loudly.
 * A write after the client has gone is dropped, and the answer still runs to the end so it is saved.
 */
function writeEvent(res: Response, event: ChatEvent): void {
  const checked = parseChatEvent(event.event, JSON.stringify(event.data));
  if (!checked) throw new Error(`chat event ${event.event} does not match its contract`);
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${checked.event}\ndata: ${JSON.stringify(checked.data)}\n\n`);
  } catch {
    // The client went away mid-answer. Nothing to tell it; the answer is still saved.
  }
}

interface Prepared {
  ctx: Ctx;
  conversationId: string;
  question: string;
  documentIds?: string[];
  deps: ChatDeps;
}

/** Everything that can fail with a normal JSON error. Runs before the stream opens. */
async function prepare(req: Request, getDeps: (env: CloudflareEnv) => ChatDeps): Promise<Prepared> {
  const ctx = requireCtx(req);
  const conversationId = req.params.conversationId;
  if (typeof conversationId !== "string") throw new AppError("NOT_FOUND", 404, "Conversation not found.");
  const { question } = parseBody(AskRequestSchema, req.body ?? {});
  const row = await getConversation(ctx, conversationId);
  if (!row) throw new AppError("NOT_FOUND", 404, "Conversation not found.");
  const scope = ScopeSchema.parse(JSON.parse(row.scope_json));
  let documentIds: string[] | undefined;
  if ("documentIds" in scope) {
    if (!(await isScopeAvailable(ctx, scope))) {
      throw new AppError("INVALID_SCOPE", 400, "One or more documents are not available.");
    }
    documentIds = scope.documentIds;
  }
  return { ctx, conversationId, question, documentIds, deps: getDeps(env) };
}

/**
 * Runs the answer and writes its events. It never rejects: an unexpected failure becomes an error event.
 * The answer is saved by the service whether or not the client is still reading.
 */
async function streamAnswer(
  res: Response,
  ctx: Ctx,
  answerDeps: AnswerDeps,
  input: AnswerInput,
  requestId: string,
): Promise<void> {
  try {
    await answerQuestion(ctx, answerDeps, input, (event) => writeEvent(res, event));
  } catch (err) {
    // Only an unexpected failure gets here; the expected LLM failure is an error event inside the service.
    const code = err instanceof AppError ? err.code : "INTERNAL";
    const message = err instanceof AppError ? err.userMessage : "Something went wrong.";
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.write(`event: error\ndata: ${JSON.stringify({ error: { code, message, requestId } })}\n\n`);
      } catch {
        // The client has gone.
      }
    }
  }
}

export function createChatRouter(getDeps: (env: CloudflareEnv) => ChatDeps): Router {
  const router = Router();

  router.post("/chat/:conversationId/messages", requireSession, chatRateLimit, jsonBody, async (req, res, next) => {
    let prepared: Prepared;
    try {
      prepared = await prepare(req, getDeps);
    } catch (err) {
      next(err);
      return;
    }
    const { ctx, conversationId, question, documentIds, deps } = prepared;

    const requestId = typeof res.locals.requestId === "string" ? res.locals.requestId : (req.header("cf-ray") ?? newId());
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const answerDeps: AnswerDeps = {
      providers: deps.providers,
      vectors: deps.vectors,
      thresholds: parseGateThresholds(env),
      timing: deps.timing,
    };
    // The node:http bridge returns the Response once headers flush. Without waitUntil the runtime may cancel the
    // rest of the answer when the client goes away, so the work is handed to waitUntil and never rejects.
    const work = streamAnswer(res, ctx, answerDeps, { conversationId, question, documentIds, requestId }, requestId);
    waitUntil(work.catch(() => undefined));
    await work;
    res.end();
  });

  return router;
}
