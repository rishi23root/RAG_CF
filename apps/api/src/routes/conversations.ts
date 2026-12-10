import express, { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import {
  ConversationDetailResponseSchema,
  ConversationListResponseSchema,
  CreateConversationSchema,
  ScopeSchema,
  UpdateConversationSchema,
  type Conversation,
  type ConversationDetailResponse,
  type Message,
  type Scope,
} from "@docchat/shared";
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  listMessages,
  updateConversation,
} from "../db/repos/conversations";
import { listDocuments } from "../db/repos/documents";
import type { Ctx, ConversationRow, MessageRow } from "../db/types";
import { AppError } from "../middleware/error";
import { requireCtx, requireSession } from "../middleware/session";

const parseJson = express.json({ limit: "16kb" });

// Parses the body for these routes only. A router-wide parser would consume streams other routers read.
const jsonBody: RequestHandler = (req, res, next) => {
  // express.json skips other content types, so a body sent as text/plain would be ignored silently.
  // req.is() returns null when there is no body; a Content-Length of 0 is no body either.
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

const scopeUnavailable = () =>
  new AppError("INVALID_SCOPE", 400, "One or more documents are not available.");

const notFound = () => new AppError("NOT_FOUND", 404, "Conversation not found.");

function idParam(req: Request): string {
  const id = req.params.id;
  if (typeof id !== "string") throw notFound();
  return id;
}

/** Duplicate ids add nothing to a scope, so they are removed before storing. */
function normalizeScope(scope: Scope): Scope {
  if ("all" in scope) return scope;
  return { documentIds: [...new Set(scope.documentIds)] };
}

/**
 * True when every document in the scope is the caller's and active. Callers that use a stored scope
 * (chat, T-16) call this on every use (FR-31), because a document may be deleted after the scope was saved.
 * A foreign id and a nonexistent id both give false, so the caller cannot tell them apart.
 */
export async function isScopeAvailable(ctx: Ctx, scope: Scope): Promise<boolean> {
  if ("all" in scope) return true;
  const active = new Set(
    (await listDocuments(ctx)).filter((doc) => doc.state === "active").map((doc) => doc.id),
  );
  return scope.documentIds.every((id) => active.has(id));
}

function toConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    title: row.title,
    scope: ScopeSchema.parse(JSON.parse(row.scope_json)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMessage(row: MessageRow): Message {
  const parsed: unknown = row.citations_json ? JSON.parse(row.citations_json) : [];
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    status: row.status,
    citations: Array.isArray(parsed) ? parsed : [],
    feedback: row.feedback,
    createdAt: row.created_at,
  };
}

export const conversationsRouter = Router();

conversationsRouter.get("/conversations", requireSession, async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const rows = await listConversations(ctx);
    res.json(ConversationListResponseSchema.parse({ items: rows.map(toConversation) }));
  } catch (err) {
    next(err);
  }
});

conversationsRouter.post("/conversations", requireSession, jsonBody, async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const body = parseBody(CreateConversationSchema, req.body ?? {});
    const scope = normalizeScope(body.scope);
    if (!(await isScopeAvailable(ctx, scope))) throw scopeUnavailable();
    const row = await createConversation(ctx, { scope_json: JSON.stringify(scope) });
    res.status(201).json(toConversation(row));
  } catch (err) {
    next(err);
  }
});

conversationsRouter.get("/conversations/:id", requireSession, async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const row = await getConversation(ctx, idParam(req));
    if (!row) throw notFound();
    const messages = await listMessages(ctx, row.id);
    const body: ConversationDetailResponse = {
      conversation: toConversation(row),
      messages: messages.map(toMessage),
    };
    res.json(ConversationDetailResponseSchema.parse(body));
  } catch (err) {
    next(err);
  }
});

conversationsRouter.patch("/conversations/:id", requireSession, jsonBody, async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const body = parseBody(UpdateConversationSchema, req.body ?? {});
    const row = await getConversation(ctx, idParam(req));
    if (!row) throw notFound();

    const patch: { title?: string; scope_json?: string } = {};
    if (body.title !== undefined) patch.title = body.title;
    if (body.scope !== undefined) {
      const scope = normalizeScope(body.scope);
      if (!(await isScopeAvailable(ctx, scope))) throw scopeUnavailable();
      patch.scope_json = JSON.stringify(scope);
    }
    await updateConversation(ctx, row.id, patch);

    const updated = await getConversation(ctx, row.id);
    if (!updated) throw notFound();
    res.json(toConversation(updated));
  } catch (err) {
    next(err);
  }
});

conversationsRouter.delete("/conversations/:id", requireSession, async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const deleted = await deleteConversation(ctx, idParam(req));
    if (!deleted) throw notFound();
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});
