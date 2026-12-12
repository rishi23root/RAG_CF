import { env } from "cloudflare:workers";
import express, { Router, type RequestHandler } from "express";
import { SourceError } from "@docchat/connectors";
import {
  CreateSourceRequestSchema,
  CreateSourceResponseSchema,
  DeleteSourceResponseSchema,
  LIMITS,
  PatchSourceRequestSchema,
  SourceIdSchema,
  SourceListResponseSchema,
  SourceSchema,
  SyncSourceResponseSchema,
  type Source,
  type SourceListResponse,
} from "@docchat/shared";
import { z } from "zod";
import { getWorkspaceUsage, listDocuments, listDocumentsBySource } from "../db/repos/documents";
import {
  createSource,
  deleteSource,
  getLiveSource,
  getSource,
  listLiveSources,
  markSourceDeleting,
  parseSourceConfig,
  updateSource,
} from "../db/repos/sources";
import type { SourceRow } from "../db/types";
import { AppError } from "../middleware/error";
import { requireCtx, requireSession } from "../middleware/session";
import { createUrlConnector } from "../lib/ssrf";
import { deleteSourceDocuments, documentLimitMessage, startSync } from "../workflows/sync";

const notFound = () => new AppError("NOT_FOUND", 404, "Source not found.");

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

/** Per user, shared with uploads under its own key prefix (NFR-15: 10 URL imports a minute). */
const rateLimitUrlImport: RequestHandler = async (req, _res, next) => {
  try {
    const outcome = await env.RL_UPLOAD.limit({ key: "url:" + requireCtx(req).userId });
    if (!outcome.success) {
      throw new AppError("RATE_LIMITED", 429, "Too many imports. Wait a minute and try again.");
    }
    next();
  } catch (err) {
    next(err);
  }
};

/** The connector's policy or parse failure, as a 400 with its readable message. Returns the normalized URL. */
function validateUrl(url: string): string {
  try {
    return createUrlConnector().validateConfig({ url }).url;
  } catch (err) {
    if (err instanceof SourceError) throw new AppError(err.code, 400, err.message);
    throw err;
  }
}

/** The name a URL source shows: host and path, without a trailing slash. */
function sourceNameFor(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}${parsed.pathname.replace(/\/$/, "")}`.slice(0, 200);
}

function toSource(row: SourceRow, documentCount: number): Source {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    url: parseSourceConfig(row).url ?? null,
    status: row.status,
    autoSync: row.auto_sync === 1,
    documentCount,
    lastSyncedAt: row.last_synced_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

const listSourcesHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const [sources, documents] = await Promise.all([listLiveSources(ctx), listDocuments(ctx)]);
    const counts = new Map<string, number>();
    for (const document of documents) {
      if (document.state !== "active") continue;
      counts.set(document.source_id, (counts.get(document.source_id) ?? 0) + 1);
    }
    const body: SourceListResponse = SourceListResponseSchema.parse({
      items: sources.map((s) => toSource(s, counts.get(s.id) ?? 0)),
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.json(body);
  } catch (err) {
    next(err);
  }
};

const createSourceHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const body = parseBody(CreateSourceRequestSchema, req.body);
    const url = validateUrl(body.url);

    const usage = await getWorkspaceUsage(ctx);
    if (usage.documents + 1 > LIMITS.maxDocumentsPerWorkspace) {
      throw new AppError("DOCUMENT_LIMIT", 429, documentLimitMessage());
    }

    const source = await createSource(ctx, {
      type: "url",
      name: sourceNameFor(url),
      config_json: JSON.stringify({ url }),
    });
    await updateSource(ctx, source.id, { status: "syncing" });
    try {
      await startSync({ workspaceId: ctx.workspaceId, sourceId: source.id, mode: "sync" });
    } catch (err) {
      // Nothing is running for this source, so the row would only show a stuck import.
      await deleteSource(ctx, source.id);
      throw err;
    }
    const response = CreateSourceResponseSchema.parse({ sourceId: source.id });
    res.status(202).json(response);
  } catch (err) {
    next(err);
  }
};

const syncSourceHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const parsed = SourceIdSchema.safeParse(req.params.id);
    if (!parsed.success) throw notFound();
    const source = await getLiveSource(ctx, parsed.data);
    if (!source) throw notFound();
    if (source.type !== "url") {
      throw new AppError("NOT_SYNCABLE", 400, "This source cannot be synced.");
    }
    await updateSource(ctx, source.id, { status: "syncing" });
    try {
      await startSync({ workspaceId: ctx.workspaceId, sourceId: source.id, mode: "sync" });
    } catch (err) {
      // The import did not start, so the source is not syncing: show its state as it was.
      await updateSource(ctx, source.id, { status: source.status });
      throw err;
    }
    const response = SyncSourceResponseSchema.parse({ sourceId: source.id });
    res.status(202).json(response);
  } catch (err) {
    next(err);
  }
};

const patchSourceHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const parsed = SourceIdSchema.safeParse(req.params.id);
    if (!parsed.success) throw notFound();
    const source = await getLiveSource(ctx, parsed.data);
    if (!source) throw notFound();
    const body = parseBody(PatchSourceRequestSchema, req.body);
    await updateSource(ctx, source.id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.autoSync !== undefined ? { auto_sync: body.autoSync ? 1 : 0 } : {}),
    });
    const documents = await listDocumentsBySource(ctx, source.id);
    const updated = await getLiveSource(ctx, source.id);
    if (!updated) throw notFound();
    const documentCount = documents.filter((d) => d.state === "active").length;
    res.json(SourceSchema.parse(toSource(updated, documentCount)));
  } catch (err) {
    next(err);
  }
};

const deleteSourceHandler: RequestHandler = async (req, res, next) => {
  try {
    const ctx = requireCtx(req);
    const parsed = SourceIdSchema.safeParse(req.params.id);
    if (!parsed.success) throw notFound();
    // Not getLiveSource: a repeat DELETE of a source being deleted answers with the receipts of what is left.
    const source = await getSource(ctx, parsed.data);
    if (!source) throw notFound();
    if (source.type === "upload") {
      throw new AppError("NOT_DELETABLE", 400, "The Uploads source cannot be deleted. Delete its documents instead.");
    }
    if (!(await markSourceDeleting(ctx, source.id))) throw notFound();
    const receiptIds = await deleteSourceDocuments(ctx, source.id);
    // The purge removes the source row once no document references it (the foreign key).
    await startSync({ workspaceId: ctx.workspaceId, sourceId: source.id, mode: "purge" });
    const response = DeleteSourceResponseSchema.parse({ receiptIds });
    res.status(202).json(response);
  } catch (err) {
    next(err);
  }
};

export const sourcesRouter = Router();
sourcesRouter.get("/sources", requireSession, listSourcesHandler);
sourcesRouter.post("/sources", requireSession, rateLimitUrlImport, jsonBody, createSourceHandler);
sourcesRouter.post("/sources/:id/sync", requireSession, rateLimitUrlImport, syncSourceHandler);
sourcesRouter.patch("/sources/:id", requireSession, jsonBody, patchSourceHandler);
sourcesRouter.delete("/sources/:id", requireSession, deleteSourceHandler);
